// Runs the built Action (dist/main.js and dist/post.js) as the runner does:
// a Node process with INPUT_* env vars, the runner's files for outputs, state
// and the job summary, and the event payload. The run API and GitHub are the
// fakes of fakes.ts.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startFakeApi,
  startFakeGitHub,
  type FakeApiOptions,
  type FakeGitHub,
  type FakeApi,
} from "./fakes.ts";

const ROOT = new URL("..", import.meta.url).pathname;

const review = {
  verdict: "request_changes",
  checks: [{ name: "tests", result: "fail" }],
  issues: [
    { file: "src/a.ts", line: 3, severity: "high", note: "Null check is missing." },
    { file: "README.md", line: 1, severity: "low", note: "Typo." },
  ],
};

const pullRequestEvent = {
  action: "synchronize",
  number: 7,
  pull_request: { number: 7, head: { sha: "a".repeat(40) } },
  repository: { full_name: "modestduck/fixture" },
};

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function setup(
  apiOptions: FakeApiOptions = {},
  githubOptions: { files?: string[] } = {},
): Promise<{ github: FakeGitHub; api: FakeApi }> {
  const github = await startFakeGitHub(githubOptions);
  const api = await startFakeApi(github, apiOptions);
  cleanup.push(
    () => github.close(),
    () => api.close(),
  );
  return { github, api };
}

interface Result {
  code: number | null;
  stdout: string;
  outputs: Record<string, string>;
  state: Record<string, string>;
  summary: string;
}

/** Reads a runner file of name<<DELIMITER lines (GITHUB_OUTPUT, GITHUB_STATE). */
function parseFile(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(/^([^<]+)<<(.+)$/);
    if (!match) continue;
    const value: string[] = [];
    for (i++; i < lines.length && lines[i] !== match[2]; i++) value.push(lines[i]!);
    result[match[1]!] = value.join("\n");
  }
  return result;
}

function action(
  script: "main" | "post",
  ctx: { github: FakeGitHub; api: FakeApi },
  inputs: Record<string, string>,
  extra: {
    env?: Record<string, string | undefined>;
    event?: unknown;
    state?: Record<string, string>;
  } = {},
): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), "ai-action-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const files = {
    GITHUB_OUTPUT: join(dir, "output"),
    GITHUB_STATE: join(dir, "state"),
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    GITHUB_EVENT_PATH: join(dir, "event.json"),
  };
  for (const file of Object.values(files)) writeFileSync(file, "");
  writeFileSync(files.GITHUB_EVENT_PATH, JSON.stringify(extra.event ?? pullRequestEvent));
  const all: Record<string, string> = {
    agent: "pr-reviewer",
    input: '{"repo": "modestduck/fixture", "pr": 7}',
    wait: "true",
    comments: "none",
    "fail-if": "",
    "api-url": `${ctx.api.url}/api`,
    audience: "ai.modestduck.com",
    "github-token": ctx.github.jobToken,
    "poll-interval": "0.01",
    ...inputs,
  };
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    ...files,
    GITHUB_RUN_ID: "4242",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_JOB: "review",
    GITHUB_ACTION: "review",
    GITHUB_REPOSITORY: "modestduck/fixture",
    GITHUB_API_URL: ctx.github.url,
    ...ctx.github.idTokenEnv,
  };
  for (const [name, value] of Object.entries(all)) env[`INPUT_${name.toUpperCase()}`] = value;
  for (const [name, value] of Object.entries(extra.state ?? {})) env[`STATE_${name}`] = value;
  for (const [name, value] of Object.entries(extra.env ?? {})) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "dist", `${script}.js`)], { env });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code,
        stdout,
        outputs: parseFile(readFileSync(files.GITHUB_OUTPUT, "utf8")),
        state: parseFile(readFileSync(files.GITHUB_STATE, "utf8")),
        summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
      }),
    );
  });
}

describe("the Action", () => {
  it("starts a run with the OIDC token, waits and gives the typed output", async () => {
    const ctx = await setup({ output: review });
    const result = await action("main", ctx, {});
    expect(result.stdout).not.toMatch(/::error/);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.outputs.result!)).toEqual(review);
    expect(result.outputs["run-id"]).toBe("run_1");
    expect(result.outputs["run-url"]).toBe("https://ai.example.test/api/runs/run_1");

    const start = ctx.api.requests.find((r) => r.method === "POST")!;
    expect(start.path).toBe("/api/runs");
    expect(start.body).toEqual({
      agent: "pr-reviewer",
      input: { repo: "modestduck/fixture", pr: 7 },
    });
    expect(start.headers["idempotency-key"]).toMatch(/^gh-4242-1-[0-9a-f]{32}$/);
    expect(start.headers["content-type"]).toBe("application/json");
    // It polls its own api URL, not the URL in the answer, and reads the
    // run's events before each read of the run, and once more at the end.
    expect(ctx.api.requests.filter((r) => r.method === "GET").map((r) => r.path)).toEqual([
      "/api/runs/run_1/events?since=0",
      "/api/runs/run_1",
      "/api/runs/run_1/events?since=1",
      "/api/runs/run_1",
      "/api/runs/run_1/events?since=1",
      "/api/runs/run_1",
      "/api/runs/run_1/events?since=2",
    ]);
    expect(result.stdout).toContain("queued");
    expect(result.stdout).toContain("running");
    expect(result.stdout).toContain("succeeded");
    // The token is masked in the log and never printed.
    const token = [...ctx.github.minted][0]!;
    expect(result.stdout).toContain(`::add-mask::${token}`);
    expect(result.stdout.split(token).length).toBe(2);
    // The job summary shows the output. No comment without `comments`.
    expect(result.summary).toContain("request\\_changes");
    expect(ctx.github.comments).toEqual([]);
    expect(ctx.github.reviews).toEqual([]);
    // State for the post step: the run ended, so a cancel does nothing.
    expect(result.state).toMatchObject({ run_id: "run_1", ended: "true" });
  });

  it("prints one line for each status and turn event while it waits (T082)", async () => {
    const ctx = await setup({
      output: review,
      turns: [
        { turn: 1, tools: ["read", "bash"], excerpt: "Reading the diff of PR 7." },
        { turn: 2, tools: [], excerpt_dropped: "secret_detected" },
        { turn: 3, tools: ["submit_result"] },
      ],
    });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n").filter((line) => line.startsWith("Run run_1:"));
    expect(lines).toEqual([
      "Run run_1: queued",
      "Run run_1: running",
      "Run run_1: turn 1 [read, bash]: Reading the diff of PR 7.",
      "Run run_1: turn 2 [no tools] (excerpt not kept: secret_detected)",
      "Run run_1: turn 3 [submit_result]",
      "Run run_1: succeeded",
    ]);
  });

  it("keeps a turn's excerpt on one line that can never be a runner command", async () => {
    const ctx = await setup({
      output: review,
      turns: [
        {
          turn: 1,
          tools: ["read"],
          excerpt: `First line\n::set-output name=x::y\r\n::add-mask::abc ${"z".repeat(400)}`,
        },
      ],
    });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.filter((line) => line.startsWith("::set-output"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("::add-mask::abc"))).toEqual([]);
    const turn = lines.find((line) => line.startsWith("Run run_1: turn 1"))!;
    expect(turn).toContain("First line ::set-output name=x::y ::add-mask::abc zzz");
    expect(turn.endsWith("…")).toBe(true);
    expect([...turn.slice(turn.indexOf(": First") + 2)].length).toBe(200);
  });

  it("prints the failed status with its error code", async () => {
    const ctx = await setup({
      statuses: ["running", "failed"],
      error: { code: "run_timeout" },
    });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Run run_1: failed (run_timeout)");
  });

  it("fails the step and shows the question when the run ends in needs_input (T083)", async () => {
    const ctx = await setup({
      statuses: ["running", "needs_input"],
      output: {
        status: "needs_input",
        question: "Light or dark theme first?\n::set-output name=x::y",
      },
    });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Run run_1: needs_input");
    expect(result.stdout).toMatch(
      /::error::The run needs input: .*Answer it in the app .*Question: Light or dark theme first\? ::set-output name=x::y/,
    );
    expect(result.outputs.result).toBeUndefined();
  });

  it("falls back to the status lines when the api has no events", async () => {
    const ctx = await setup({ output: review, events: "missing" });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/::warning::No live progress for this run: not_found/);
    const lines = result.stdout.split("\n").filter((line) => line.startsWith("Run run_1:"));
    expect(lines).toEqual(["Run run_1: queued", "Run run_1: running", "Run run_1: succeeded"]);
    // It stops asking for events after the first refusal.
    expect(ctx.api.requests.filter((r) => r.path.includes("/events"))).toHaveLength(1);
  });

  it("posts a summary comment on the PR with the job token", async () => {
    const ctx = await setup({ output: review });
    const result = await action("main", ctx, { comments: "summary" });
    expect(result.code).toBe(0);
    expect(ctx.github.comments).toHaveLength(1);
    expect(ctx.github.comments[0]).toMatchObject({ repo: "modestduck/fixture", number: 7 });
    expect(ctx.github.comments[0]!.body).toContain("Null check is missing.");
  });

  it("posts an inline review on the PR's head commit", async () => {
    const ctx = await setup({ output: review }, { files: ["src/a.ts", "README.md"] });
    const result = await action("main", ctx, { comments: "inline" });
    expect(result.code).toBe(0);
    expect(ctx.github.reviews).toHaveLength(1);
    expect(ctx.github.reviews[0]!.body).toMatchObject({
      event: "COMMENT",
      commit_id: "a".repeat(40),
      comments: [
        { path: "src/a.ts", line: 3, side: "RIGHT" },
        { path: "README.md", line: 1, side: "RIGHT" },
      ],
    });
  });

  it("puts all issues in the review body when GitHub refuses a line", async () => {
    const ctx = await setup({ output: review }, { files: ["src/a.ts"] });
    const result = await action("main", ctx, { comments: "inline" });
    expect(result.code).toBe(0);
    expect(ctx.github.reviews).toHaveLength(1);
    const body = ctx.github.reviews[0]!.body as { body: string; comments?: unknown[] };
    expect(body.comments ?? []).toEqual([]);
    expect(body.body).toContain("Typo.");
    expect(result.stdout).toMatch(/::warning::.*inline/);
  });

  it("comments on the PR of an issue_comment event", async () => {
    const ctx = await setup({ output: review });
    const result = await action(
      "main",
      ctx,
      { comments: "summary" },
      {
        event: { issue: { number: 9, pull_request: { url: "x" } } },
      },
    );
    expect(result.code).toBe(0);
    expect(ctx.github.comments[0]).toMatchObject({ number: 9 });
  });

  it("warns and skips comments when the event has no PR", async () => {
    const ctx = await setup({ output: review });
    const result = await action(
      "main",
      ctx,
      { comments: "summary" },
      { event: { ref: "refs/heads/main" } },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/::warning::.*pull request/);
    expect(ctx.github.comments).toEqual([]);
  });

  it("fails the step when fail-if is true, after it posts the comment", async () => {
    const ctx = await setup({ output: review });
    const result = await action("main", ctx, {
      comments: "summary",
      "fail-if": "output.verdict == 'request_changes'",
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error::.*fail-if/);
    expect(ctx.github.comments).toHaveLength(1);
    expect(result.outputs.result).toBeDefined();
  });

  it("passes when fail-if is false", async () => {
    const ctx = await setup({ output: { ...review, verdict: "approve" } });
    const result = await action("main", ctx, { "fail-if": "output.verdict == 'request_changes'" });
    expect(result.code).toBe(0);
  });

  it("fails closed when fail-if names a field that the output does not have", async () => {
    const ctx = await setup({ output: { reply: "x" } });
    const result = await action("main", ctx, { "fail-if": "output.verdict == 'request_changes'" });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error::.*output\.verdict does not exist/);
  });

  it("refuses a bad fail-if before it starts a run", async () => {
    const ctx = await setup();
    const result = await action("main", ctx, { "fail-if": "output.verdict = 'x'" });
    expect(result.code).toBe(1);
    expect(ctx.api.requests).toEqual([]);
    expect(ctx.github.requests).toEqual([]);
  });

  it("fails the step with the error code when the run fails", async () => {
    const ctx = await setup({ statuses: ["running", "failed"], error: { code: "run_timeout" } });
    const result = await action("main", ctx, { comments: "summary" });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error::.*run_timeout/);
    expect(result.outputs["run-id"]).toBe("run_1");
    expect(result.outputs.result).toBeUndefined();
    expect(ctx.github.comments).toEqual([]);
    expect(result.state.ended).toBe("true");
  });

  it("fails the step when the api refuses the run", async () => {
    const ctx = await setup({ startError: { status: 403, code: "agent_not_allowed" } });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error::.*agent_not_allowed.*The policy does not allow it/);
    expect(ctx.api.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("retries the start on 5xx with the same Idempotency-Key", async () => {
    const ctx = await setup({ startFailures: [503, 502], output: review });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(0);
    const starts = ctx.api.requests.filter((r) => r.method === "POST");
    expect(starts).toHaveLength(3);
    expect(new Set(starts.map((r) => r.headers["idempotency-key"])).size).toBe(1);
    expect(ctx.api.runs.size).toBe(1);
  });

  it("gets a new OIDC token when the api answers 401 while it polls", async () => {
    const ctx = await setup({ expireFirstToken: true, output: review });
    const result = await action("main", ctx, {});
    expect(result.code).toBe(0);
    expect(ctx.github.minted.size).toBeGreaterThan(1);
  });

  it("with wait: false, starts the run and returns at once", async () => {
    const ctx = await setup();
    const result = await action("main", ctx, { wait: "false" });
    expect(result.code).toBe(0);
    expect(result.outputs["run-id"]).toBe("run_1");
    expect(result.outputs.result).toBeUndefined();
    expect(ctx.api.requests.filter((r) => r.method === "GET")).toEqual([]);
    // The post step must not cancel a run that the workflow did not wait for.
    expect(result.state.run_id).toBeUndefined();
  });

  it("explains a missing id-token permission and calls nothing", async () => {
    const ctx = await setup();
    const result = await action(
      "main",
      ctx,
      {},
      {
        env: { ACTIONS_ID_TOKEN_REQUEST_URL: undefined, ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined },
      },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/::error::.*id-token: write/);
    expect(ctx.api.requests).toEqual([]);
  });

  it("refuses an http api URL that is not on this machine", async () => {
    const ctx = await setup();
    const result = await action("main", ctx, { "api-url": "http://ai.modestduck.com/api" });
    expect(result.code).toBe(1);
    expect(ctx.github.requests).toEqual([]);
  });
});

describe("the post step", () => {
  it("cancels the run when the job was cancelled before the run ended", async () => {
    const ctx = await setup({ statuses: ["running"] });
    const started = await action("main", ctx, { wait: "false" });
    expect(started.code).toBe(0);
    const result = await action("post", ctx, {}, { state: { run_id: "run_1" } });
    expect(result.code).toBe(0);
    expect(ctx.api.runs.get("run_1")!.status).toBe("cancelled");
    const cancel = ctx.api.requests.find((r) => r.path === "/api/runs/run_1/cancel")!;
    expect(cancel.method).toBe("POST");
    expect(result.stdout).toContain("cancelled");
  });

  it("does nothing when the run ended or no run started", async () => {
    const ctx = await setup();
    const states: Record<string, string>[] = [{ run_id: "run_1", ended: "true" }, {}];
    for (const state of states) {
      const result = await action("post", ctx, {}, { state });
      expect(result.code).toBe(0);
    }
    expect(ctx.api.requests).toEqual([]);
    expect(ctx.github.requests).toEqual([]);
  });

  it("does not fail the job when the run already ended", async () => {
    const ctx = await setup({ statuses: ["succeeded"] });
    await action("main", ctx, { wait: "false" });
    ctx.api.runs.get("run_1")!.status = "succeeded";
    const result = await action("post", ctx, {}, { state: { run_id: "run_1" } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("run_not_cancellable");
  });

  it("refuses a run ID that is not a plain ID", async () => {
    const ctx = await setup();
    const result = await action("post", ctx, {}, { state: { run_id: "../agents" } });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/::warning::/);
    expect(ctx.api.requests).toEqual([]);
  });
});
