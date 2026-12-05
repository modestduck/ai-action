// PR comments and reviews with the job's token (github-token, by default
// github.token). The job needs `pull-requests: write`.

import { readFileSync } from "node:fs";
import { requestJson } from "./http.ts";
import type { InlineComment } from "./render.ts";
import type { Env } from "./runner.ts";

export interface PullRequest {
  number: number;
  headSha: string | undefined;
}

/** The PR of the event: pull_request* events, or an issue_comment on a PR. */
export function pullRequestOf(env: Env): PullRequest | undefined {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return undefined;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  const pull = event.pull_request as { number?: unknown; head?: { sha?: unknown } } | undefined;
  if (pull && Number.isInteger(pull.number)) {
    const sha = pull.head?.sha;
    return { number: pull.number as number, headSha: typeof sha === "string" ? sha : undefined };
  }
  const issue = event.issue as { number?: unknown; pull_request?: unknown } | undefined;
  if (issue?.pull_request && Number.isInteger(issue.number)) {
    return { number: issue.number as number, headSha: undefined };
  }
  return undefined;
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function gitHub(env: Env, token: string) {
  const base = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new GitHubError(0, "GITHUB_REPOSITORY is not set.");

  async function post(path: string, body: unknown): Promise<void> {
    const answer = await requestJson(`${base}/repos/${repo}${path}`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `token ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      body,
    });
    if (answer.status < 200 || answer.status >= 300) {
      const message = (answer.body as { message?: unknown } | undefined)?.message;
      throw new GitHubError(
        answer.status,
        `GitHub answered ${answer.status}${typeof message === "string" ? `: ${message}` : ""}`,
      );
    }
  }

  return {
    comment: (pr: PullRequest, body: string) => post(`/issues/${pr.number}/comments`, { body }),
    review: (pr: PullRequest, body: string, comments: InlineComment[]) =>
      post(`/pulls/${pr.number}/reviews`, {
        event: "COMMENT",
        body,
        ...(pr.headSha !== undefined && { commit_id: pr.headSha }),
        ...(comments.length > 0 && { comments }),
      }),
  };
}
