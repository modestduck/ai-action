import { describe, expect, it } from "vitest";
import { compile, ExpressionError } from "./expression.ts";

const review = {
  verdict: "request_changes",
  checks: [
    { name: "tests", result: "fail" },
    { name: "typecheck", result: "pass" },
  ],
  issues: [{ file: "src/a.ts", line: 3, severity: "high", note: "x" }],
  score: 7,
  draft: false,
  reviewer: null,
};

function evaluate(text: string, output: unknown = review): boolean {
  return compile(text)(output);
}

describe("fail-if expressions", () => {
  it("compares a field with a string", () => {
    expect(evaluate("output.verdict == 'request_changes'")).toBe(true);
    expect(evaluate('output.verdict == "approve"')).toBe(false);
    expect(evaluate("output.verdict != 'approve'")).toBe(true);
  });

  it("reads list items, nested fields and lengths", () => {
    expect(evaluate("output.checks[0].result == 'fail'")).toBe(true);
    expect(evaluate("output.issues.length > 0")).toBe(true);
    expect(evaluate("output.issues.length >= 2")).toBe(false);
    expect(evaluate("output.verdict.length == 15")).toBe(true);
  });

  it("compares numbers, booleans and null", () => {
    expect(evaluate("output.score < 8")).toBe(true);
    expect(evaluate("output.score <= 6.5")).toBe(false);
    expect(evaluate("output.score > -1")).toBe(true);
    expect(evaluate("output.draft == false")).toBe(true);
    expect(evaluate("output.reviewer == null")).toBe(true);
  });

  it("joins with &&, || and ! and keeps the precedence", () => {
    expect(evaluate("output.score > 5 && output.verdict == 'approve'")).toBe(false);
    expect(evaluate("output.score > 5 || output.verdict == 'approve'")).toBe(true);
    expect(evaluate("!(output.verdict == 'approve')")).toBe(true);
    expect(evaluate("!output.draft")).toBe(true);
    expect(evaluate("output.draft || output.score == 7 && output.issues.length == 1")).toBe(true);
    expect(evaluate("(output.draft || output.score == 7) && output.issues.length == 2")).toBe(
      false,
    );
  });

  it("allows a boolean field alone", () => {
    expect(evaluate("output.lockfileChanged", { lockfileChanged: true })).toBe(true);
  });

  it("does not convert types: a string is never equal to a number", () => {
    expect(evaluate("output.score == '7'")).toBe(false);
  });

  it("refuses syntax errors when it compiles", () => {
    for (const text of [
      "",
      "output.verdict = 'x'",
      "output.verdict == 'x",
      "output.verdict ==",
      "(output.draft",
      "output.checks[x]",
      "verdict == 'x'",
      "input.repo == 'x'",
      "output.verdict == 'x' extra",
      "output..verdict",
      "output.issues.map(x)",
      "process.exit(1)",
    ]) {
      expect(() => compile(text), text).toThrow(ExpressionError);
    }
  });

  it("fails closed on a field that is missing", () => {
    expect(() => evaluate("output.missing == 'x'")).toThrow(/output\.missing does not exist/);
    expect(() => evaluate("output.issues[5].file == 'x'")).toThrow(/does not exist/);
    expect(() => evaluate("output.verdict.nope == 1")).toThrow(/does not exist/);
  });

  it("fails closed when the result or an operand is not what the operator needs", () => {
    expect(() => evaluate("output.verdict")).toThrow(/true or false/);
    expect(() => evaluate("output.score && output.draft")).toThrow(/true or false/);
    expect(() => evaluate("!output.score")).toThrow(/true or false/);
    expect(() => evaluate("output.score < 'x'")).toThrow(/two numbers or two strings/);
    expect(() => evaluate("output.checks == 'x'")).toThrow(/list or an object/);
  });

  it("does not read properties from the prototype", () => {
    expect(() => evaluate("output.constructor == null")).toThrow(/does not exist/);
    expect(() => evaluate("output.__proto__ == null")).toThrow(/does not exist/);
    expect(() => evaluate("output.verdict.toString == null")).toThrow(/does not exist/);
  });
});
