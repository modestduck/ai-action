export class ExpressionError extends Error {}
export function compile(_text: string): (output: unknown) => boolean {
  throw new ExpressionError("not built yet");
}
