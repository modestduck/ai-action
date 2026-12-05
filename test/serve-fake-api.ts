// A fake run API for the self-test job of ci.yml, which runs this Action with
// `uses: ./` and a real OIDC token of GitHub. The fake checks only the claims
// that it can read (audience and repository), not the signature: it proves
// that the Action asks for the token and sends it, not that the token is valid.
// Usage: node test/serve-fake-api.ts <port>

import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8787);
const output = { verdict: "approve", checks: [{ name: "tests", result: "pass" }], issues: [] };
const runs = new Map<string, { polls: number; key: string }>();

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
      runs.set(id, { polls: 0, key });
      return send(201, view(id, "queued"));
    }
    const match = req.url?.match(/^\/api\/runs\/([^/]+)$/);
    const run = match ? runs.get(match[1]!) : undefined;
    if (req.method === "GET" && match && run) {
      run.polls += 1;
      return send(200, view(match[1]!, run.polls < 2 ? "running" : "succeeded"));
    }
    send(404, { error: { code: "run_not_found", message: "x" } });
  });
}).listen(port, "127.0.0.1", () => process.stdout.write(`fake api on ${port}\n`));
