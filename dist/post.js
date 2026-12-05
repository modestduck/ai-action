// The post step. action.yml runs it only when the job was cancelled
// (post-if: cancelled()). If the main step started a run and did not see it
// end, it cancels the run, so a superseded review stops spending model time.
// It never fails the job.
import { ApiError, checkRunId, runApi } from "./api.js";
import { apiUrl } from "./inputs.js";
import { oidcTokens } from "./oidc.js";
import { info, input, state, warning } from "./runner.js";
export async function post(env) {
    const id = state(env, "run_id");
    if (!id || state(env, "ended") === "true")
        return;
    checkRunId(id);
    const api = runApi(apiUrl(input(env, "api-url") || "https://ai.modestduck.com/api"), oidcTokens(env, input(env, "audience") || "ai.modestduck.com"), {
        retryMs: 1000,
    });
    try {
        const run = await api.cancel(id);
        info(`Run ${run.id}: ${run.status}`);
    }
    catch (caught) {
        if (caught instanceof ApiError && caught.code === "run_not_cancellable") {
            info(`Run ${id} had already ended (run_not_cancellable).`);
            return;
        }
        throw caught;
    }
}
post(process.env).catch((caught) => {
    warning(`Could not cancel the run: ${caught instanceof Error ? caught.message : String(caught)}`);
});
