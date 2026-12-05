// Reads and checks the Action's inputs before anything calls the network.

import { createHash } from "node:crypto";
import { compile, ExpressionError } from "./expression.ts";
import { input, type Env } from "./runner.ts";

export class InputError extends Error {}

export type Comments = "summary" | "inline" | "none";

export interface Inputs {
  agent: string;
  input: Record<string, unknown>;
  wait: boolean;
  comments: Comments;
  failIf: ((output: unknown) => boolean) | undefined;
  apiUrl: string;
  audience: string;
  githubToken: string;
  pollMs: number;
  idempotencyKey: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The api base URL: https, or http to this machine only (for tests). */
export function apiUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InputError(`api-url is not a URL: ${text}`);
  }
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!allowed) throw new InputError("api-url must use https (http only to localhost).");
  if (url.username || url.password || url.search || url.hash) {
    throw new InputError("api-url must not have a user, a query or a fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

/** Sorted keys, so the same JSON written another way gives the same key. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * gh-<run ID>-<attempt>-<hash>. The hash covers the job, the step, the agent
 * and the input, so two steps of one workflow run never share a key, and a
 * retry of the same request gets the same run. A re-run (a new attempt) starts
 * a new run.
 */
function idempotencyKey(env: Env, agent: string, body: Record<string, unknown>): string {
  const runId = env.GITHUB_RUN_ID;
  const attempt = env.GITHUB_RUN_ATTEMPT;
  if (!runId || !/^\d+$/.test(runId))
    throw new InputError("GITHUB_RUN_ID is not set: run this in a workflow.");
  if (!attempt || !/^\d+$/.test(attempt)) {
    throw new InputError("GITHUB_RUN_ATTEMPT is not set: run this in a workflow.");
  }
  const hash = createHash("sha256")
    .update(canonical([env.GITHUB_JOB ?? "", env.GITHUB_ACTION ?? "", agent, body]))
    .digest("hex")
    .slice(0, 32);
  return `gh-${runId}-${attempt}-${hash}`;
}

export function readInputs(env: Env): Inputs {
  const agent = input(env, "agent");
  if (!agent) throw new InputError("agent is required.");

  const text = input(env, "input");
  if (!text) throw new InputError("input is required: a JSON object.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new InputError(`input is not JSON: ${(error as Error).message}`);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new InputError("input must be a JSON object.");
  }

  const waitText = input(env, "wait") || "true";
  if (waitText !== "true" && waitText !== "false")
    throw new InputError("wait must be true or false.");
  const wait = waitText === "true";

  const comments = (input(env, "comments") || "none") as Comments;
  if (!["summary", "inline", "none"].includes(comments)) {
    throw new InputError("comments must be summary, inline or none.");
  }

  const failIfText = input(env, "fail-if");
  let failIf: Inputs["failIf"];
  if (failIfText) {
    try {
      failIf = compile(failIfText);
    } catch (error) {
      if (error instanceof ExpressionError) throw new InputError(`fail-if: ${error.message}`);
      throw error;
    }
  }
  if (!wait && (comments !== "none" || failIf)) {
    throw new InputError("comments and fail-if need the output: set wait to true.");
  }

  const audience = input(env, "audience");
  if (!audience) throw new InputError("audience must not be empty.");

  const githubToken = input(env, "github-token");
  if (comments !== "none" && !githubToken) throw new InputError("comments need github-token.");

  const pollText = input(env, "poll-interval") || "5";
  const poll = Number(pollText);
  if (!Number.isFinite(poll) || poll <= 0)
    throw new InputError("poll-interval must be a number of seconds above 0.");

  const typed = body as Record<string, unknown>;
  return {
    agent,
    input: typed,
    wait,
    comments,
    failIf,
    apiUrl: apiUrl(input(env, "api-url") || "https://ai.modestduck.com/api"),
    audience,
    githubToken,
    pollMs: Math.round(poll * 1000),
    idempotencyKey: idempotencyKey(env, agent, typed),
  };
}
