// The client of the run API (POST /runs, GET /runs/:id, GET /runs/:id/events,
// POST /runs/:id/cancel).
// Every request sends the job's OIDC token; a 401 gets one new token and one
// more try. URLs are built from api-url, never taken from an answer.

import { NetworkError, requestJson, sleep, type Answer } from "./http.ts";
import type { Tokens } from "./oidc.ts";

export interface Run {
  id: string;
  url: string;
  status: string;
  output: unknown;
  error: { code: string } | null;
}

/** The final statuses. needs_input: the agent ended the run with a question (T083). */
export const ENDED = new Set(["succeeded", "failed", "cancelled", "needs_input"]);

/** One event of a run (GET /runs/:id/events). */
export interface RunEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

/** The JSON answer of GET /runs/:id/events?since=<seq>. */
export interface RunEventPage {
  events: RunEvent[];
  next: number;
}

function eventsOf(body: unknown, since: number): RunEventPage {
  const page = body as { events?: unknown; next?: unknown } | undefined;
  if (!page || !Array.isArray(page.events))
    throw new ApiError(0, "bad_answer", "The api gave no events.");
  const events: RunEvent[] = [];
  for (const item of page.events as unknown[]) {
    const event = item as Partial<RunEvent> | null;
    if (
      !event ||
      typeof event.seq !== "number" ||
      typeof event.type !== "string" ||
      typeof event.data !== "object" ||
      event.data === null
    )
      continue;
    events.push({ seq: event.seq, type: event.type, data: event.data });
  }
  const next = typeof page.next === "number" ? page.next : (events.at(-1)?.seq ?? since);
  return { events, next: Math.max(next, since) };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A run ID is used in a URL path: only plain IDs. */
export function checkRunId(id: unknown): string {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new ApiError(
      0,
      "bad_run_id",
      `The api gave a run ID that is not a plain ID: ${JSON.stringify(id)}`,
    );
  }
  return id;
}

function apiError(answer: Answer): ApiError {
  const error = (answer.body as { error?: { code?: unknown; message?: unknown } } | undefined)
    ?.error;
  const code = typeof error?.code === "string" ? error.code : `http_${answer.status}`;
  const message = typeof error?.message === "string" ? error.message : `HTTP ${answer.status}`;
  return new ApiError(answer.status, code, `${code}: ${message}`);
}

function transient(status: number): boolean {
  return status === 429 || status >= 500;
}

function runOf(body: unknown): Run {
  const run = body as Partial<Run> | undefined;
  if (!run || typeof run.status !== "string")
    throw new ApiError(0, "bad_answer", "The api gave no run.");
  return {
    id: checkRunId(run.id),
    url: typeof run.url === "string" ? run.url : "",
    status: run.status,
    output: run.output ?? null,
    error: run.error ?? null,
  };
}

export function runApi(base: string, tokens: Tokens, options: { retryMs: number }) {
  async function call(
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {},
  ) {
    let token = await tokens.get();
    let answer = await requestJson(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
      body: init.body,
    });
    if (answer.status === 401) {
      token = await tokens.refresh();
      answer = await requestJson(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
        body: init.body,
      });
    }
    return answer;
  }

  return {
    /** POST /runs. Retries network errors, 429 and 5xx 3 times: the Idempotency-Key makes it safe. */
    async start(
      agent: string,
      input: Record<string, unknown>,
      idempotencyKey: string,
    ): Promise<Run> {
      for (let attempt = 0; ; attempt++) {
        let answer: Answer | undefined;
        try {
          answer = await call("POST", "/runs", {
            body: { agent, input },
            headers: { "idempotency-key": idempotencyKey },
          });
        } catch (error) {
          if (!(error instanceof NetworkError) || attempt >= 3) throw error;
        }
        if (answer && (answer.status === 200 || answer.status === 201)) return runOf(answer.body);
        if (answer && (!transient(answer.status) || attempt >= 3)) throw apiError(answer);
        await sleep(options.retryMs * 2 ** attempt);
      }
    },

    /** GET /runs/:id. Throws ApiError for an answer and NetworkError when the api cannot be reached. */
    async get(id: string): Promise<Run> {
      const answer = await call("GET", `/runs/${checkRunId(id)}`);
      if (answer.status !== 200) throw apiError(answer);
      return runOf(answer.body);
    },

    /** GET /runs/:id/events?since=<seq>: the events after seq `since`, oldest first. */
    async events(id: string, since: number): Promise<RunEventPage> {
      const seq = Math.max(0, Math.trunc(since));
      const answer = await call("GET", `/runs/${checkRunId(id)}/events?since=${seq}`);
      if (answer.status !== 200) throw apiError(answer);
      return eventsOf(answer.body, seq);
    },

    /** POST /runs/:id/cancel. */
    async cancel(id: string): Promise<Run> {
      const answer = await call("POST", `/runs/${checkRunId(id)}/cancel`);
      if (answer.status !== 200) throw apiError(answer);
      return runOf(answer.body);
    },

    transient,
  };
}
