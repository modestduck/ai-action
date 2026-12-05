// The job's GitHub OIDC token, from the runner's ID token endpoint (the same
// request as getIDToken of @actions/core). It needs `id-token: write`.

import { requestJson } from "./http.ts";
import { mask, type Env } from "./runner.ts";

export class OidcError extends Error {}

export interface Tokens {
  /** A token that is at most maxAgeMs old. */
  get(): Promise<string>;
  /** A new token, for example after a 401. */
  refresh(): Promise<string>;
}

/** GitHub's tokens live a few minutes; get a new one well before that. */
const MAX_AGE_MS = 4 * 60_000;

export function oidcTokens(env: Env, audience: string): Tokens {
  let current: { token: string; at: number } | undefined;

  async function fetchToken(): Promise<string> {
    const base = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    if (!base || !bearer) {
      throw new OidcError(
        "The job has no OIDC token. Give the job `permissions: id-token: write` (a PR from a fork gets none).",
      );
    }
    const url = new URL(base);
    url.searchParams.set("audience", audience);
    const answer = await requestJson(url.href, {
      method: "GET",
      headers: { authorization: `Bearer ${bearer}` },
    });
    const value = (answer.body as { value?: unknown } | undefined)?.value;
    if (answer.status !== 200 || typeof value !== "string" || value === "") {
      throw new OidcError(`The runner gave no OIDC token (HTTP ${answer.status}).`);
    }
    mask(value);
    current = { token: value, at: Date.now() };
    return value;
  }

  return {
    async get() {
      if (current && Date.now() - current.at < MAX_AGE_MS) return current.token;
      return fetchToken();
    },
    refresh: fetchToken,
  };
}
