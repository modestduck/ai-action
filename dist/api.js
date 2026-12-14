// The client of the run API (POST /runs, GET /runs/:id, GET /runs/:id/events,
// POST /runs/:id/cancel).
// Every request sends the job's OIDC token; a 401 gets one new token and one
// more try. URLs are built from api-url, never taken from an answer.
import { NetworkError, requestJson, sleep } from "./http.js";
/** The final statuses. needs_input: the agent ended the run with a question (T083). */
export const ENDED = new Set(["succeeded", "failed", "cancelled", "needs_input"]);
function eventsOf(body, since) {
    const page = body;
    if (!page || !Array.isArray(page.events))
        throw new ApiError(0, "bad_answer", "The api gave no events.");
    const events = [];
    for (const item of page.events) {
        const event = item;
        if (!event ||
            typeof event.seq !== "number" ||
            typeof event.type !== "string" ||
            typeof event.data !== "object" ||
            event.data === null)
            continue;
        events.push({ seq: event.seq, type: event.type, data: event.data });
    }
    const next = typeof page.next === "number" ? page.next : (events.at(-1)?.seq ?? since);
    return { events, next: Math.max(next, since) };
}
export class ApiError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
/** A run ID is used in a URL path: only plain IDs. */
export function checkRunId(id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new ApiError(0, "bad_run_id", `The api gave a run ID that is not a plain ID: ${JSON.stringify(id)}`);
    }
    return id;
}
function apiError(answer) {
    const error = answer.body
        ?.error;
    const code = typeof error?.code === "string" ? error.code : `http_${answer.status}`;
    const message = typeof error?.message === "string" ? error.message : `HTTP ${answer.status}`;
    return new ApiError(answer.status, code, `${code}: ${message}`);
}
function transient(status) {
    return status === 429 || status >= 500;
}
function runOf(body) {
    const run = body;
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
export function runApi(base, tokens, options) {
    async function call(method, path, init = {}) {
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
        async start(agent, input, idempotencyKey) {
            for (let attempt = 0;; attempt++) {
                let answer;
                try {
                    answer = await call("POST", "/runs", {
                        body: { agent, input },
                        headers: { "idempotency-key": idempotencyKey },
                    });
                }
                catch (error) {
                    if (!(error instanceof NetworkError) || attempt >= 3)
                        throw error;
                }
                if (answer && (answer.status === 200 || answer.status === 201))
                    return runOf(answer.body);
                if (answer && (!transient(answer.status) || attempt >= 3))
                    throw apiError(answer);
                await sleep(options.retryMs * 2 ** attempt);
            }
        },
        /** GET /runs/:id. Throws ApiError for an answer and NetworkError when the api cannot be reached. */
        async get(id) {
            const answer = await call("GET", `/runs/${checkRunId(id)}`);
            if (answer.status !== 200)
                throw apiError(answer);
            return runOf(answer.body);
        },
        /** GET /runs/:id/events?since=<seq>: the events after seq `since`, oldest first. */
        async events(id, since) {
            const seq = Math.max(0, Math.trunc(since));
            const answer = await call("GET", `/runs/${checkRunId(id)}/events?since=${seq}`);
            if (answer.status !== 200)
                throw apiError(answer);
            return eventsOf(answer.body, seq);
        },
        /** POST /runs/:id/cancel. */
        async cancel(id) {
            const answer = await call("POST", `/runs/${checkRunId(id)}/cancel`);
            if (answer.status !== 200)
                throw apiError(answer);
            return runOf(answer.body);
        },
        transient,
    };
}
