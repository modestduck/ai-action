// The log lines of a run's progress (T082): one line for each status event
// and each turn event of GET /runs/:id/events while the Action waits.
//
// A turn's excerpt is the model's text. It goes into a public job log, so it
// is made safe first: one line, no control characters, and it never starts a
// line (the runner reads a line that starts with "::" as a command).

import type { RunEvent } from "./api.ts";

/** The longest excerpt in a log line. The api keeps at most 500 characters. */
export const EXCERPT_MAX = 200;

/** One line of text: no control characters, spaces collapsed, at most `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}\u2026`;
}

const word = (value: unknown): string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : "?";

/** The log line of an event, or undefined for a type that the log does not show. */
export function eventLine(runId: string, event: RunEvent): string | undefined {
  const d = event.data;
  if (event.type === "status") {
    const code = d.error_code === undefined ? "" : ` (${word(d.error_code)})`;
    return `Run ${runId}: ${word(d.status)}${code}`;
  }
  if (event.type === "turn") {
    const turn = typeof d.turn === "number" && Number.isInteger(d.turn) ? d.turn : "?";
    const tools = Array.isArray(d.tools) ? d.tools.map(word) : [];
    let line = `Run ${runId}: turn ${turn}`;
    line += tools.length > 0 ? ` [${tools.join(", ")}]` : " [no tools]";
    if (typeof d.excerpt === "string") {
      const excerpt = oneLine(d.excerpt, EXCERPT_MAX);
      if (excerpt !== "") line += `: ${excerpt}`;
    } else if (d.excerpt_dropped !== undefined) {
      line += ` (excerpt not kept: ${word(d.excerpt_dropped)})`;
    }
    return line;
  }
  return undefined;
}
