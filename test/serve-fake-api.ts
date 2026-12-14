// A fake run API for the self-test job of ci.yml, which runs this Action with
// `uses: ./` and a real OIDC token of GitHub. The fake checks only the claims
// that it can read (audience and repository), not the signature: it proves
// that the Action asks for the token and sends it, not that the token is valid.
// The run reports two turns (GET /api/runs/:id/events), so the job log shows
// the Action's turn lines (T082).
// Usage: node test/serve-fake-api.ts <port>

import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8787);
const output = { verdict: "approve", checks: [{ name: "tests", result: "pass" }], issues: [] };
type Event = { seq: number; time: string; type: string; data: Record<string, unknown> };
const runs = new Map<string, { polls: number; key: string; events: Event[] }>();
const turns = [
  { turn: 1, tools: ["read", "bash"], excerpt: "Reading the diff and running the tests." },
  { turn: 2, tools: ["submit_result"], excerpt: "The change is safe: approve." },
];
/** The status at each read of the run: queued, running (two turns), succeeded. */
const steps = ["running", "turn", "turn", "succeeded"];

function emit(run: { events: Event[] }, type: string, data: Record<string, unknown>) {
  run.events.push({ seq: run.events.length + 1, time: new Date().toISOString(), type, data });
}

function claims(header: string | undefined): Record<string, unknown> | undefined {
  const payload = header?.replace(/^Bearer /, "").split(".")[1];
  if (!payload) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

createServer((req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const token = claims(req.headers.authorization);
  if (token?.aud !== "ai.modestduck.com" || token.repository !== process.env.GITHUB_REPOSITORY) {
    send(401, {
      error: { code: "identity_unauthenticated", message: "not this repo's OIDC token" },
    });
    return;
  }
  const view = (id: string, status: string) => ({
    id,
    url: `http://127.0.0.1:${port}/api/runs/${id}`,
    status,
    output: status === "succeeded" ? output : null,
    error: null,
  });
  req.resume();
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/api/runs") {
      const key = String(req.headers["idempotency-key"] ?? "");
      const found = [...runs.entries()].find(([, run]) => run.key === key);
      if (found) return send(200, view(found[0], "queued"));
      const id = `run_${runs.size + 1}`;
      const run = { polls: 0, key, events: [] as Event[] };
      emit(run, "status", { status: "queued" });
      runs.set(id, run);
      return send(201, view(id, "queued"));
    }
    const events = req.url?.match(/^\/api\/runs\/([^/?]+)\/events\?since=(\d+)$/);
    const eventsRun = events ? runs.get(events[1]!) : undefined;
    if (req.method === "GET" && events && eventsRun) {
      const after = eventsRun.events.filter((e) => e.seq > Number(events[2]));
      return send(200, { events: after, next: after.at(-1)?.seq ?? Number(events[2]) });
    }
    const match = req.url?.match(/^\/api\/runs\/([^/]+)$/);
    const run = match ? runs.get(match[1]!) : undefined;
    if (req.method === "GET" && match && run) {
      const step = steps[Math.min(run.polls, steps.length - 1)]!;
      run.polls += 1;
      if (step === "turn") {
        const turn = turns[run.events.filter((e) => e.type === "turn").length];
        if (turn) emit(run, "turn", turn);
      } else if (run.events.at(-1)?.data.status !== step) {
        emit(run, "status", { status: step });
      }
      return send(200, view(match[1]!, step === "succeeded" ? "succeeded" : "running"));
    }
    send(404, { error: { code: "run_not_found", message: "x" } });
  });
}).listen(port, "127.0.0.1", () => process.stdout.write(`fake api on ${port}\n`));
