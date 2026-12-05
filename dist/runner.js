// The parts of the GitHub Actions runner protocol that the Action needs:
// inputs, outputs, state for the post step, log commands, the job summary.
// Written here so the Action has no dependency.
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
/** An input as the runner passes it: INPUT_<NAME>, spaces as _, trimmed. */
export function input(env, name) {
    return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
/** A command value: %, CR and LF are escaped, as the runner reads them. */
function escapeData(text) {
    return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
export function info(message) {
    process.stdout.write(`${message}\n`);
}
export function warning(message) {
    process.stdout.write(`::warning::${escapeData(message)}\n`);
}
export function error(message) {
    process.stdout.write(`::error::${escapeData(message)}\n`);
}
/** Hides the value in every later log line. */
export function mask(value) {
    process.stdout.write(`::add-mask::${escapeData(value)}\n`);
}
/** Writes name<<DELIMITER, the value, DELIMITER: safe for any value. */
function appendValue(env, file, name, value) {
    const path = env[file];
    if (!path)
        throw new Error(`${file} is not set: run this in a workflow.`);
    let delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`;
    while (value.includes(delimiter))
        delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`;
    appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}
export function setOutput(env, name, value) {
    appendValue(env, "GITHUB_OUTPUT", name, value);
}
/** State for the post step, which reads it as STATE_<name>. */
export function saveState(env, name, value) {
    appendValue(env, "GITHUB_STATE", name, value);
}
export function state(env, name) {
    return env[`STATE_${name}`] ?? "";
}
export function appendSummary(env, markdown) {
    const path = env.GITHUB_STEP_SUMMARY;
    if (path)
        appendFileSync(path, `${markdown}\n`);
}
