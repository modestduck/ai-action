import { describe, expect, it } from "vitest";
import { inlineComments, renderSummary, MAX_BODY } from "./render.ts";

const run = { id: "run_123", url: "https://ai.modestduck.com/api/runs/run_123" };

const review = {
  verdict: "request_changes",
  checks: [
    { name: "tests", result: "fail" },
    { name: "playwright", result: "skipped" },
  ],
  issues: [
    { file: "src/a.ts", line: 3, severity: "high", note: "Null check is missing." },
    { file: "src/b.ts", line: 10, severity: "low", note: "Name is unclear." },
  ],
};

describe("renderSummary", () => {
  it("shows the verdict, the checks and the issues of a review", () => {
    const body = renderSummary({ agent: "pr-reviewer", run, output: review });
    expect(body).toContain("<!-- modestduck/ai-action agent=pr-reviewer -->");
    expect(body).toContain("pr-reviewer");
    expect(body).toContain("run_123");
    expect(body).toMatch(/Verdict.*request\\_changes/);
    expect(body).toMatch(/\| tests \| fail \|/);
    expect(body).toMatch(/\| playwright \| skipped \|/);
    expect(body).toContain("`src/a.ts:3`");
    expect(body).toContain("Null check is missing.");
    expect(body).toContain("**high**");
  });

  it("shows a summary text and puts other fields in a JSON block", () => {
    const body = renderSummary({
      agent: "pr-analyzer",
      run,
      output: { summary: "Adds a page.", lockfileChanged: true },
    });
    expect(body).toContain("Adds a page.");
    expect(body).toContain('"lockfileChanged": true');
    expect(body).toContain("```json");
  });

  it("puts an output with no known field in a JSON block", () => {
    const body = renderSummary({ agent: "x", run, output: { reply: "hi" } });
    expect(body).toContain('"reply": "hi"');
  });

  it("does not let agent text mention people, add links, images or HTML", () => {
    const body = renderSummary({
      agent: "pr-analyzer",
      run,
      output: {
        summary:
          "Ping @miguel and @modestduck/admins ![x](https://evil.example/p.png) <img src=x> [a](https://evil.example)",
      },
    });
    expect(body).not.toMatch(/(^|[^\w`])@miguel/);
    expect(body).not.toMatch(/(^|[^\w`])@modestduck\/admins/);
    expect(body).not.toContain("![x](");
    expect(body).not.toContain("<img");
    expect(body).not.toContain("[a](");
  });

  it("keeps a code fence closed when the JSON holds backticks", () => {
    const body = renderSummary({ agent: "x", run, output: { reply: "```\n@all" } });
    const fence = body.match(/^(`{3,})json$/m)?.[1];
    expect(fence).toBeDefined();
    expect(fence!.length).toBeGreaterThan(3);
    expect(body).toContain(`\n${fence}\n`);
  });

  it("removes backticks from a file name in inline code", () => {
    const body = renderSummary({
      agent: "pr-reviewer",
      run,
      output: { issues: [{ file: "a`b.ts", line: 1, severity: "low", note: "n" }] },
    });
    expect(body).toContain("`ab.ts:1`");
  });

  it("cuts a long body below the GitHub limit", () => {
    const body = renderSummary({ agent: "x", run, output: { reply: "a".repeat(200_000) } });
    expect(body.length).toBeLessThanOrEqual(MAX_BODY);
    expect(body).toContain("cut");
  });
});

describe("inlineComments", () => {
  it("makes one comment per issue with a file and a line", () => {
    expect(inlineComments(review)).toEqual([
      { path: "src/a.ts", line: 3, side: "RIGHT", body: expect.stringContaining("Null check") },
      { path: "src/b.ts", line: 10, side: "RIGHT", body: expect.stringContaining("**low**") },
    ]);
  });

  it("skips issues with no file or no whole line number", () => {
    expect(
      inlineComments({
        issues: [
          { note: "general" },
          { file: "a.ts", line: 0, note: "x" },
          { file: "a.ts", line: 1.5, note: "x" },
          { file: "", line: 2, note: "x" },
        ],
      }),
    ).toEqual([]);
    expect(inlineComments({ verdict: "approve" })).toEqual([]);
    expect(inlineComments(null)).toEqual([]);
  });
});
