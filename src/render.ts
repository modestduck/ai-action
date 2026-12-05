// Turns a run's typed output into Markdown for a PR comment, a review and the
// job summary. The output is written by an agent that read untrusted PR text,
// so every text from it is escaped: no mentions, links, images or HTML.

/** GitHub refuses a comment body above 65536 characters. */
export const MAX_BODY = 60_000;

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

interface Issue {
  file?: unknown;
  line?: unknown;
  severity?: unknown;
  note?: unknown;
}

/** Escapes Markdown and HTML, and breaks @mentions with a zero-width space. */
export function escapeText(value: unknown): string {
  return String(value)
    .replace(/[\\`*_[\]!|~#]/g, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@​")
    .replace(/\r?\n/g, " ");
}

/** Inline code: backticks go, and the text stays on one line. */
function code(value: unknown): string {
  return `\`${String(value).replace(/`/g, "").replace(/\r?\n/g, " ")}\``;
}

/** A fenced block that no run of backticks in the text can close. */
function fenced(text: string, language: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function issueLine(issue: Issue): string {
  const where =
    typeof issue.file === "string" && issue.file !== ""
      ? ` ${code(typeof issue.line === "number" ? `${issue.file}:${issue.line}` : issue.file)}`
      : "";
  const severity = issue.severity === undefined ? "" : ` **${escapeText(issue.severity)}**`;
  return `-${severity}${where} ${escapeText(issue.note ?? "")}`.replace(/\s+$/, "");
}

/** The body of the summary comment, the review and the job summary. */
export function renderSummary(args: {
  agent: string;
  run: { id: string; url: string };
  output: unknown;
}): string {
  const lines = [
    `<!-- modestduck/ai-action agent=${args.agent.replace(/[^\w.@-]/g, "")} -->`,
    `### ${escapeText(args.agent)}`,
    "",
    `Run ${code(args.run.id)} on ai.modestduck.com.`,
    "",
  ];
  const rest: Record<string, unknown> = isObject(args.output) ? { ...args.output } : {};
  if (isObject(args.output)) {
    if (typeof rest.verdict === "string") {
      lines.push(`**Verdict:** ${escapeText(rest.verdict)}`, "");
      delete rest.verdict;
    }
    if (typeof rest.summary === "string") {
      lines.push(escapeText(rest.summary), "");
      delete rest.summary;
    }
    if (Array.isArray(rest.checks) && rest.checks.every(isObject)) {
      lines.push("| Check | Result |", "| --- | --- |");
      for (const check of rest.checks) {
        lines.push(`| ${escapeText(check.name ?? "")} | ${escapeText(check.result ?? "")} |`);
      }
      lines.push("");
      delete rest.checks;
    }
    if (Array.isArray(rest.issues) && rest.issues.every(isObject)) {
      if (rest.issues.length === 0) lines.push("No issues.");
      for (const issue of rest.issues) lines.push(issueLine(issue));
      lines.push("");
      delete rest.issues;
    }
  }
  const shown = isObject(args.output) ? rest : args.output;
  if (!isObject(shown) || Object.keys(shown).length > 0) {
    lines.push(fenced(JSON.stringify(shown, null, 2), "json"), "");
  }
  return cut(lines.join("\n"));
}

function cut(body: string): string {
  if (body.length <= MAX_BODY) return body;
  const note =
    "\n\n_The output was cut: it is too long for a comment. The full output is in the step output `result`._\n";
  const kept = body.slice(0, MAX_BODY - note.length - 200);
  // Close a code fence that the cut left open.
  const fences = kept.match(/^`{3,}/gm) ?? [];
  const close = fences.length % 2 === 1 ? `\n${fences[fences.length - 1]}` : "";
  return `${kept}${close}${note}`;
}

/** One review comment for each issue that names a file and a line. */
export function inlineComments(output: unknown): InlineComment[] {
  if (!isObject(output) || !Array.isArray(output.issues)) return [];
  const comments: InlineComment[] = [];
  for (const issue of output.issues) {
    if (!isObject(issue)) continue;
    const { file, line } = issue;
    if (typeof file !== "string" || file === "") continue;
    if (typeof line !== "number" || !Number.isInteger(line) || line < 1) continue;
    const severity = issue.severity === undefined ? "" : `**${escapeText(issue.severity)}** `;
    comments.push({
      path: file,
      line,
      side: "RIGHT",
      body: `${severity}${escapeText(issue.note ?? "")}`,
    });
  }
  return comments;
}
