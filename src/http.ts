// One JSON request with fetch. Redirects are refused, so a token is only ever
// sent to the URL that the Action built.

export interface Answer {
  status: number;
  body: unknown;
}

export class NetworkError extends Error {}

export async function requestJson(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: unknown },
): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: {
        accept: "application/json",
        "user-agent": "modestduck-ai-action/1",
        ...(init.body !== undefined && { "content-type": "application/json" }),
        ...init.headers,
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new NetworkError(`${init.method} ${new URL(url).origin}: ${(error as Error).message}`);
  }
  const text = await response.text();
  let body: unknown = undefined;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  return { status: response.status, body };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
