// Small fakes of the run API and of GitHub (the ID token endpoint of the
// runner, PR comments and reviews) for the tests of the built Action. The real
// api and the full GitHub mock live in modestduck/ai (@ai/testkit); this repo
// is public and does not depend on them.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

interface Server {
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

type Handler = (request: Recorded) => { status: number; body?: unknown };

async function serve(handler: Handler): Promise<Server> {
  const requests: Recorded[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown = text;
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        // Keep the text.
      }
      const recorded = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      let answer: { status: number; body?: unknown };
      try {
        answer = handler(recorded);
      } catch (error) {
        answer = {
          status: 500,
          body: { error: { code: "internal_error", message: String(error) } },
        };
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** The claims of a token that FakeGitHub minted, or undefined. */
export function claimsOf(token: string): Record<string, unknown> | undefined {
  const [, payload] = token.split(".");
  if (!payload) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

export interface FakeGitHub extends Server {
  /** The env that the runner gives a job with id-token: write. */
  idTokenEnv: { ACTIONS_ID_TOKEN_REQUEST_URL: string; ACTIONS_ID_TOKEN_REQUEST_TOKEN: string };
  jobToken: string;
  /** Tokens minted so far. */
  minted: Set<string>;
  comments: { repo: string; number: number; body: string }[];
  reviews: { repo: string; number: number; body: unknown }[];
}

/** PR files that a review comment may name (others get 422, as on GitHub). */
export async function startFakeGitHub(options: { files?: string[] } = {}): Promise<FakeGitHub> {
  const requestToken = randomBytes(20).toString("hex");
  const jobToken = `ghs_${randomBytes(18).toString("hex")}`;
  const minted = new Set<string>();
  const comments: FakeGitHub["comments"] = [];
  const reviews: FakeGitHub["reviews"] = [];
  const files = new Set(options.files ?? []);
  let count = 0;
  const server = await serve((request) => {
    const url = new URL(request.path, "http://x");
    if (url.pathname === "/_actions/id-token") {
      if (request.headers.authorization !== `Bearer ${requestToken}`) return { status: 401 };
      const audience = url.searchParams.get("audience") ?? "https://github.com/modestduck";
      count += 1;
      const token = [
        base64url({ alg: "RS256", typ: "JWT" }),
        base64url({ aud: audience, repository: "modestduck/fixture", n: count }),
        randomBytes(16).toString("base64url"),
      ].join(".");
      minted.add(token);
      return { status: 200, body: { count, value: token } };
    }
    if (request.headers.authorization !== `token ${jobToken}`) {
      return { status: 401, body: { message: "Bad credentials" } };
    }
    const comment = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/);
    if (comment && request.method === "POST") {
      const body = (request.body as { body?: unknown }).body;
      if (typeof body !== "string") return { status: 422 };
      comments.push({ repo: comment[1]!, number: Number(comment[2]), body });
      return { status: 201, body: { id: comments.length, body } };
    }
    const review = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/);
    if (review && request.method === "POST") {
      const body = request.body as { comments?: { path: string }[] };
      for (const c of body.comments ?? []) {
        if (!files.has(c.path)) {
          return {
            status: 422,
            body: { message: "Unprocessable Entity", errors: ["Path could not be resolved"] },
          };
        }
      }
      reviews.push({ repo: review[1]!, number: Number(review[2]), body });
      return { status: 200, body: { id: reviews.length } };
    }
    return { status: 404, body: { message: "Not Found" } };
  });
  return {
    ...server,
    idTokenEnv: {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url}/_actions/id-token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
    },
    jobToken,
    minted,
    comments,
    reviews,
  };
}

export interface FakeApiOptions {
  /** Answers to POST /runs before the normal answer, for example [503]. */
  startFailures?: number[];
  /** An error that POST /runs always gives, for example 403 agent_not_allowed. */
  startError?: { status: number; code: string };
  /** The statuses that GET /runs/:id gives, in order; the last one stays. */
  statuses?: string[];
  output?: unknown;
  error?: { code: string } | null;
  /** The first GET gets 401, as when the first token expired. */
  expireFirstToken?: boolean;
  /** The turn events that the run reports, one at each read while it runs (T082). */
  turns?: Record<string, unknown>[];
  /** "missing": GET /runs/:id/events answers 404, as an api from before T080. */
  events?: "missing";
}

interface FakeRun {
  id: string;
  status: string;
  key: string | undefined;
  body: unknown;
  events: { seq: number; time: string; type: string; data: Record<string, unknown> }[];
}

export interface FakeApi extends Server {
  runs: Map<string, FakeRun>;
}

export async function startFakeApi(
  github: FakeGitHub,
  options: FakeApiOptions = {},
): Promise<FakeApi> {
  const runs: FakeApi["runs"] = new Map();
  const startFailures = [...(options.startFailures ?? [])];
  const statuses = [...(options.statuses ?? ["queued", "running", "succeeded"])];
  const turns = [...(options.turns ?? [])];
  let expired = false;
  const emit = (run: FakeRun, type: string, data: Record<string, unknown>) =>
    run.events.push({ seq: run.events.length + 1, time: new Date().toISOString(), type, data });
  /** Sets the status, with its status event, as the api's trigger does. */
  const setStatus = (run: FakeRun, status: string) => {
    if (run.status === status) return;
    run.status = status;
    emit(run, "status", {
      status,
      ...(status === "failed" && {
        error_code: (options.error ?? { code: "output_invalid" }).code,
      }),
    });
  };
  const view = (run: { id: string; status: string }) => ({
    id: run.id,
    url: `https://ai.example.test/api/runs/${run.id}`,
    agent: "pr-reviewer",
    version: 1,
    identity: "serviceAccount:fixture-ci",
    status: run.status,
    input: {},
    output:
      run.status === "succeeded" || run.status === "needs_input" ? (options.output ?? {}) : null,
    error: run.status === "failed" ? (options.error ?? { code: "output_invalid" }) : null,
  });
  const server = await serve((request) => {
    const bearer = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const claims = claimsOf(bearer);
    if (!github.minted.has(bearer) || claims?.aud !== "ai.modestduck.com") {
      return {
        status: 401,
        body: { error: { code: "identity_unauthenticated", message: "bad token" } },
      };
    }
    if (request.method === "POST" && request.path === "/api/runs") {
      const failure = startFailures.shift();
      if (failure !== undefined)
        return { status: failure, body: { error: { code: "internal_error", message: "x" } } };
      if (options.startError) {
        return {
          status: options.startError.status,
          body: {
            error: { code: options.startError.code, message: "The policy does not allow it." },
          },
        };
      }
      const key = request.headers["idempotency-key"] as string | undefined;
      const existing = [...runs.values()].find((r) => key !== undefined && r.key === key);
      if (existing) return { status: 200, body: view(existing) };
      const id = `run_${runs.size + 1}`;
      const run: FakeRun = { id, status: "", key, body: request.body, events: [] };
      setStatus(run, "queued");
      runs.set(id, run);
      return { status: 201, body: view(run) };
    }
    const get = request.path.match(/^\/api\/runs\/([^/]+)$/);
    if (get && request.method === "GET") {
      const run = runs.get(get[1]!);
      if (!run) return { status: 404, body: { error: { code: "run_not_found", message: "x" } } };
      if (options.expireFirstToken && !expired) {
        expired = true;
        return {
          status: 401,
          body: { error: { code: "identity_unauthenticated", message: "expired" } },
        };
      }
      if (run.status !== "cancelled") {
        // While the run runs, each read reports one turn first; then the
        // statuses go on.
        if (run.status === "running" && turns.length > 0) emit(run, "turn", turns.shift()!);
        else setStatus(run, statuses.length > 1 ? statuses.shift()! : statuses[0]!);
      }
      return { status: 200, body: view(run) };
    }
    const events = request.path.match(/^\/api\/runs\/([^/?]+)\/events\?since=(\d+)$/);
    if (events && request.method === "GET") {
      if (options.events === "missing")
        return { status: 404, body: { error: { code: "not_found", message: "No such route." } } };
      const run = runs.get(events[1]!);
      if (!run) return { status: 404, body: { error: { code: "run_not_found", message: "x" } } };
      const since = Number(events[2]);
      const after = run.events.filter((e) => e.seq > since);
      return { status: 200, body: { events: after, next: after.at(-1)?.seq ?? since } };
    }
    const cancel = request.path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
    if (cancel && request.method === "POST") {
      const run = runs.get(cancel[1]!);
      if (!run) return { status: 404, body: { error: { code: "run_not_found", message: "x" } } };
      if (["succeeded", "failed", "cancelled"].includes(run.status)) {
        return { status: 409, body: { error: { code: "run_not_cancellable", message: "x" } } };
      }
      setStatus(run, "cancelled");
      return { status: 200, body: view(run) };
    }
    return { status: 404, body: { error: { code: "not_found", message: "x" } } };
  });
  return { ...server, runs };
}
