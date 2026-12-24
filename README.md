# modestduck/ai-action

> **Decommissioned 2026-12-21.** Replaced by the Agent platform v2 plan (workshop AGP doc #238). This repo is archived and read-only.

This GitHub Action starts an agent run on [ai.modestduck.com](https://ai.modestduck.com) from a workflow. It waits for the run and gives the agent's typed output to the next steps.

The Action holds no secret. It proves the job's identity with the job's GitHub OIDC token. The run API matches the token to a service account by its trust rule: the repository owner, the repository, and the file path of `workflow_ref`. The policies of that service account decide which agents the job can run.

## Use

```yaml
on: pull_request

permissions:
  contents: read
  id-token: write # the OIDC token
  pull-requests: write # only for comments

concurrency:
  group: review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: modestduck/ai-action@v1
        id: review
        with:
          agent: pr-reviewer
          input: '{"repo": "${{ github.repository }}", "pr": ${{ github.event.number }}}'
          comments: summary
          fail-if: output.verdict == 'request_changes'
      - run: echo "$RESULT" | jq .issues
        env:
          RESULT: ${{ steps.review.outputs.result }}
```

Pass outputs to a script through `env`, as above. Do not put `${{ steps.review.outputs.result }}` directly in a `run` script: the output is agent text, and the shell would run it.

A PR from a fork gets no OIDC token, so the Action cannot run there.

## Inputs

| Input           | Default                         | What it does                                                                                                                    |
| --------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `agent`         | (required)                      | The agent to run: `pr-reviewer` (the latest version) or `pr-reviewer@12` (a pinned version)                                     |
| `input`         | (required)                      | The agent's input, as a JSON object                                                                                             |
| `wait`          | `true`                          | `true` waits for the run and gives `result`. `false` starts the run and gives only `run-id` and `run-url`                       |
| `comments`      | `none`                          | `summary` posts the output as one PR comment. `inline` posts a review with one comment on each issue line. `none` posts nothing |
| `fail-if`       | (empty)                         | An expression over the output. If it is true, the step fails. See [fail-if](#fail-if)                                           |
| `api-url`       | `https://ai.modestduck.com/api` | The run API. It must use https (http only to localhost)                                                                         |
| `audience`      | `ai.modestduck.com`             | The audience of the OIDC token. It must match the trust rule                                                                    |
| `github-token`  | `${{ github.token }}`           | The token that posts the comments                                                                                               |
| `poll-interval` | `5`                             | The seconds between two reads of the run                                                                                        |

`comments` and `fail-if` need the output, so they need `wait: true`.

## Outputs

| Output    | What it holds                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `result`  | The run's typed output, as JSON. The run API checked it against the agent's output schema. Set only when the run succeeded |
| `run-id`  | The ID of the run                                                                                                          |
| `run-url` | The URL of the run in the run API                                                                                          |

## What the step does

1. It reads and checks the inputs. A bad input or a bad `fail-if` stops the step before it calls the network.
2. It gets the job's OIDC token for the audience, and masks it in the log.
3. It starts the run with `POST /runs`. The `Idempotency-Key` header holds the workflow run ID, the attempt, and a hash of the job, the step, the agent and the input. If the request fails with a network error, 429 or 5xx, the step tries again up to 3 times with the same key, so it never starts two runs. A re-run of the job (a new attempt) starts a new run.
4. It reads the run every `poll-interval` seconds until the run ends. Before each read, it reads the run's new events (`GET /runs/:id/events`) and logs one line for each status and each turn (see [Progress in the log](#progress-in-the-log)). If the api answers 401, it gets a new token and tries again once. If the api cannot be reached for 5 minutes, the step fails.
5. If the run failed or was cancelled, the step fails with the run's error code. If the agent ended the run with a question (`needs_input`), the step fails and shows the question and the run's link: answer it in the app.
6. If the run succeeded, the step sets `result`, writes the output to the job summary, posts the comments, and then applies `fail-if`.

If the job is cancelled while the run goes on (for example, a new push cancels the old review through `concurrency`), the post step calls `POST /runs/:id/cancel`. A run started with `wait: false` is not cancelled.

## Progress in the log

While it waits, the step logs the run's progress, one line for each event:

```text
Run 0b6f3c1e-…: queued
Run 0b6f3c1e-…: running
Run 0b6f3c1e-…: turn 1 [read, bash]: Reading the diff and running the tests.
Run 0b6f3c1e-…: turn 2 [submit_result]: The change is safe: approve.
Run 0b6f3c1e-…: succeeded
```

A turn line has the turn number, the tools that the agent used in it, and the start of the agent's text (200 characters at most). The api scans this text for secrets before it keeps it; if it finds one, the line says `excerpt not kept`. The step puts the text on one line after `Run …: turn`, so it can never be read as a workflow command.

A failed read of the events does not fail the step. If the api has no events (an api from before this version), the step writes a warning and logs each status that it sees, as before.

## Comments

The comments use the job's token, so the job needs `pull-requests: write`. The event must have a PR: `pull_request`, `pull_request_target`, or an `issue_comment` on a PR. For other events, the step writes a warning and posts nothing.

- `summary` shows `verdict`, `summary`, `checks` and `issues` when the output has them, and the other fields as JSON.
- `inline` posts a review (event `COMMENT`, never an approval) on the PR's head commit. Each item of `issues` that has a `file` and a `line` becomes a comment on that line. If GitHub refuses a line (a line outside the diff), the step posts the review again with all issues in its body.

The output comes from an agent that read untrusted PR text. The comments escape all agent text: no mentions, links, images or HTML.

If the comments cannot be posted, the step fails.

## fail-if

`fail-if` is a small expression language over the output. It has no function calls and does not convert types.

| Part                                   | Example                                                             |
| -------------------------------------- | ------------------------------------------------------------------- |
| A field, a list item, a length         | `output.verdict`, `output.checks[0].result`, `output.issues.length` |
| Text, numbers, `true`, `false`, `null` | `'approve'`, `"approve"`, `3`, `-1.5`                               |
| Compare                                | `==`, `!=`, `<`, `<=`, `>`, `>=`                                    |
| Join                                   | `&&`, `\|\|`, `!`, `( )`                                            |

Examples:

```yaml
fail-if: output.verdict == 'request_changes'
fail-if: output.lockfileChanged && output.checks.length == 0
```

The step also fails in these conditions:

- The expression names a field that the output does not have.
- The result is not `true` or `false`.
- `<`, `<=`, `>` or `>=` gets values that are not two numbers or two strings.

## Develop

Use Node 24 and pnpm.

```sh
pnpm install
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

The runner runs `dist/`, with no install step, so commit `dist/` with each change to `src/`. `pnpm test` builds `dist/` first, then runs the tests. The tests run the built Action against small fakes of the run API and of GitHub (`test/fakes.ts`). CI fails if `dist/` is not the build of `src/`.

CI also scans the whole git history for secrets with `scripts/gitleaks.sh` and `.gitleaks.toml`. If gitleaks is on your PATH, you can run the script on your computer.

The Action has no runtime dependencies. It calls only the run API, the runner's OIDC token endpoint, and the GitHub API.

## Versions

`v1` points to the latest release of version 1. Pin a full commit SHA if you want a fixed version.

| Release  | Change                                                  |
| -------- | ------------------------------------------------------- |
| `v1.2.0` | Ends when the run asks a question (`needs_input`)       |
| `v1.1.0` | Logs one line for each status and turn event of the run |
| `v1.0.0` | The first release                                       |
