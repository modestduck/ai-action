import { describe, expect, it } from "vitest";
import { InputError, readInputs } from "./inputs.ts";

function env(inputs: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_JOB: "review",
    GITHUB_ACTION: "__modestduck_ai-action",
    GITHUB_TOKEN_UNUSED: "",
  };
  for (const [name, value] of Object.entries(inputs)) {
    result[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] = value;
  }
  return result;
}

// The defaults of action.yml, which the runner always passes.
const defaults = {
  wait: "true",
  comments: "none",
  "fail-if": "",
  "api-url": "https://ai.modestduck.com/api",
  audience: "ai.modestduck.com",
  "github-token": "job-token",
  "poll-interval": "5",
};

describe("readInputs", () => {
  it("reads the inputs with the defaults", () => {
    const inputs = readInputs(env({ ...defaults, agent: "pr-reviewer", input: '{"pr": 1}' }));
    expect(inputs).toMatchObject({
      agent: "pr-reviewer",
      input: { pr: 1 },
      wait: true,
      comments: "none",
      failIf: undefined,
      apiUrl: "https://ai.modestduck.com/api",
      audience: "ai.modestduck.com",
      githubToken: "job-token",
      pollMs: 5000,
    });
  });

  it("trims a final slash of the api URL", () => {
    const inputs = readInputs(
      env({ ...defaults, agent: "a", input: "{}", "api-url": "https://ai.example.com/api/" }),
    );
    expect(inputs.apiUrl).toBe("https://ai.example.com/api");
  });

  it("allows http only to this machine", () => {
    for (const url of [
      "http://127.0.0.1:8080/api",
      "http://localhost:3000",
      "http://[::1]:1/api",
    ]) {
      expect(readInputs(env({ ...defaults, agent: "a", input: "{}", "api-url": url })).apiUrl).toBe(
        url,
      );
    }
    for (const url of [
      "http://ai.modestduck.com/api",
      "ftp://x",
      "not a url",
      "https://u:p@x.com",
    ]) {
      expect(
        () => readInputs(env({ ...defaults, agent: "a", input: "{}", "api-url": url })),
        url,
      ).toThrow(InputError);
    }
  });

  it("compiles fail-if before the run starts", () => {
    const inputs = readInputs(
      env({
        ...defaults,
        agent: "a",
        input: "{}",
        "fail-if": "output.verdict == 'request_changes'",
      }),
    );
    expect(inputs.failIf?.({ verdict: "request_changes" })).toBe(true);
    expect(() =>
      readInputs(env({ ...defaults, agent: "a", input: "{}", "fail-if": "output.verdict = 1" })),
    ).toThrow(/fail-if/);
  });

  it("refuses bad values", () => {
    const bad: Record<string, string>[] = [
      { agent: "", input: "{}" },
      { agent: "a" },
      { agent: "a", input: "" },
      { agent: "a", input: "{" },
      { agent: "a", input: "[1]" },
      { agent: "a", input: '"x"' },
      { agent: "a", input: "null" },
      { agent: "a", input: "{}", wait: "yes" },
      { agent: "a", input: "{}", comments: "all" },
      { agent: "a", input: "{}", "poll-interval": "0" },
      { agent: "a", input: "{}", "poll-interval": "x" },
      { agent: "a", input: "{}", audience: "" },
    ];
    for (const values of bad) {
      expect(() => readInputs(env({ ...defaults, ...values })), JSON.stringify(values)).toThrow(
        InputError,
      );
    }
  });

  it("refuses comments and fail-if when it does not wait", () => {
    expect(() =>
      readInputs(env({ ...defaults, agent: "a", input: "{}", wait: "false", comments: "summary" })),
    ).toThrow(/wait/);
    expect(() =>
      readInputs(
        env({ ...defaults, agent: "a", input: "{}", wait: "false", "fail-if": "output.x == 1" }),
      ),
    ).toThrow(/wait/);
  });

  it("needs a job token only for comments", () => {
    expect(() =>
      readInputs(
        env({ ...defaults, agent: "a", input: "{}", comments: "summary", "github-token": "" }),
      ),
    ).toThrow(/github-token/);
    expect(() =>
      readInputs(env({ ...defaults, agent: "a", input: "{}", "github-token": "" })),
    ).not.toThrow();
  });

  it("builds the Idempotency-Key from the run ID, the attempt and the step", () => {
    const a = readInputs(env({ ...defaults, agent: "a", input: '{"pr": 1}' }));
    const same = readInputs(env({ ...defaults, agent: "a", input: '{ "pr": 1 }' }));
    const other = readInputs(env({ ...defaults, agent: "a", input: '{"pr": 2}' }));
    expect(a.idempotencyKey).toMatch(/^gh-123-2-[0-9a-f]{32}$/);
    expect(same.idempotencyKey).toBe(a.idempotencyKey);
    expect(other.idempotencyKey).not.toBe(a.idempotencyKey);
    const retried = readInputs({
      ...env({ ...defaults, agent: "a", input: '{"pr": 1}' }),
      GITHUB_RUN_ATTEMPT: "3",
    });
    expect(retried.idempotencyKey).toMatch(/^gh-123-3-/);
  });

  it("needs the run ID and attempt of the workflow", () => {
    const values = env({ ...defaults, agent: "a", input: "{}" });
    delete values.GITHUB_RUN_ID;
    expect(() => readInputs(values)).toThrow(/GITHUB_RUN_ID/);
  });
});
