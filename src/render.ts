export const MAX_BODY = 60_000;
export interface InlineComment { path: string; line: number; side: "RIGHT"; body: string }
export function renderSummary(_args: { agent: string; run: { id: string; url: string }; output: unknown }): string {
  throw new Error("not built yet");
}
export function inlineComments(_output: unknown): InlineComment[] {
  throw new Error("not built yet");
}
