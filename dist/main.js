// The main step: start the run, wait for it, give the typed output, post
// comments, and apply fail-if.
import { ApiError, ENDED, runApi } from "./api.js";
import { ExpressionError } from "./expression.js";
import { gitHub, GitHubError, pullRequestOf } from "./github.js";
import { NetworkError, sleep } from "./http.js";
import { readInputs } from "./inputs.js";
import { oidcTokens } from "./oidc.js";
import { eventLine, oneLine } from "./progress.js";
import { inlineComments, renderSummary } from "./render.js";
import { appendSummary, error, info, saveState, setOutput, warning } from "./runner.js";
/** How long polling goes on while the api cannot be reached or answers 5xx. */
const UNREACHABLE_MS = 5 * 60_000;
/** The most event pages that one read takes (500 events each). */
const EVENT_PAGES = 10;
/**
 * Waits for the run to end. Each round reads the run's new events and prints
 * one line for each status and turn event (T082), then reads the run. An api
 * without GET /runs/:id/events (an older one) gives the old lines: one line
 * for each status that a read of the run sees.
 */
async function wait(api, run, inputs) {
    let last = "";
    let failingSince;
    let since = 0;
    let events = true;
    const readEvents = async () => {
        if (!events)
            return;
        try {
            for (let page = 0; page < EVENT_PAGES; page++) {
                const got = await api.events(run.id, since);
                for (const event of got.events) {
                    if (event.seq <= since)
                        continue;
                    const line = eventLine(run.id, event);
                    if (line !== undefined)
                        info(line);
                    since = event.seq;
                }
                since = Math.max(since, got.next);
                if (got.events.length < 500)
                    break;
            }
        }
        catch (caught) {
            // The events only show progress: a failed read never fails the step.
            // A refusal (not 429 or 5xx) means this api has no events.
            if (caught instanceof ApiError && !api.transient(caught.status)) {
                events = false;
                warning(`No live progress for this run: ${caught.message}`);
            }
        }
    };
    for (;;) {
        await readEvents();
        let current;
        try {
            current = await api.get(run.id);
            failingSince = undefined;
        }
        catch (caught) {
            const retry = caught instanceof NetworkError ||
                (caught instanceof ApiError && api.transient(caught.status));
            if (!retry)
                throw caught;
            failingSince ??= Date.now();
            if (Date.now() - failingSince > UNREACHABLE_MS)
                throw caught;
            warning(`Cannot read the run, trying again: ${caught.message}`);
        }
        if (current) {
            // The last read of the events gives the final status line.
            if (ENDED.has(current.status))
                await readEvents();
            if (!events && current.status !== last)
                info(`Run ${current.id}: ${current.status}`);
            last = current.status;
            if (ENDED.has(current.status))
                return current;
        }
        await sleep(inputs.pollMs);
    }
}
async function comment(env, inputs, run, body) {
    const pr = pullRequestOf(env);
    if (!pr) {
        warning(`comments: ${inputs.comments} needs a pull request event; no comment was posted.`);
        return;
    }
    const github = gitHub(env, inputs.githubToken);
    if (inputs.comments === "summary") {
        await github.comment(pr, body);
        info(`Posted the summary on PR #${pr.number}.`);
        return;
    }
    const comments = inlineComments(run.output);
    try {
        await github.review(pr, body, comments);
    }
    catch (caught) {
        if (!(caught instanceof GitHubError) || caught.status !== 422 || comments.length === 0)
            throw caught;
        // A line outside the PR's diff makes GitHub refuse the whole review.
        warning("GitHub refused an inline comment (a line outside the diff); the issues are in the review body.");
        await github.review(pr, body, []);
    }
    info(`Posted a review with ${comments.length} inline comments on PR #${pr.number}.`);
}
export async function main(env) {
    const inputs = readInputs(env);
    const api = runApi(inputs.apiUrl, oidcTokens(env, inputs.audience), {
        retryMs: Math.min(inputs.pollMs, 1000),
    });
    const started = await api.start(inputs.agent, inputs.input, inputs.idempotencyKey);
    setOutput(env, "run-id", started.id);
    setOutput(env, "run-url", started.url);
    info(`Started ${inputs.agent}: run ${started.id} (${started.url})`);
    if (!inputs.wait)
        return true;
    // The post step cancels the run if the job is cancelled before it ends.
    saveState(env, "run_id", started.id);
    const run = ENDED.has(started.status) ? started : await wait(api, started, inputs);
    saveState(env, "ended", "true");
    if (run.status === "needs_input") {
        // The agent asks a question (T083). A workflow step cannot answer it: the
        // step fails and says where to answer.
        const question = run.output?.question;
        error(`The run needs input: the agent asks a question. Answer it in the app (${run.url}).` +
            (typeof question === "string" ? ` Question: ${oneLine(question, 500)}` : ""));
        return false;
    }
    if (run.status !== "succeeded") {
        error(`The run ${run.status}: ${run.error?.code ?? "no error code"} (${run.url})`);
        return false;
    }
    setOutput(env, "result", JSON.stringify(run.output));
    const body = renderSummary({ agent: inputs.agent, run, output: run.output });
    appendSummary(env, body);
    let ok = true;
    if (inputs.comments !== "none") {
        try {
            await comment(env, inputs, run, body);
        }
        catch (caught) {
            error(`Could not post the comments (the job needs pull-requests: write): ${caught.message}`);
            ok = false;
        }
    }
    if (inputs.failIf) {
        try {
            if (inputs.failIf(run.output)) {
                error(`fail-if is true for this output: ${env["INPUT_FAIL-IF"]?.trim()}`);
                ok = false;
            }
        }
        catch (caught) {
            if (!(caught instanceof ExpressionError))
                throw caught;
            error(`fail-if: ${caught.message}`);
            ok = false;
        }
    }
    return ok;
}
main(process.env).then((ok) => {
    if (!ok)
        process.exitCode = 1;
}, (caught) => {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exitCode = 1;
});
