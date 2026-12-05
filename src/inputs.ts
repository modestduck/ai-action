export class InputError extends Error {}
export interface Inputs {
  agent: string; input: Record<string, unknown>; wait: boolean; comments: "summary" | "inline" | "none";
  failIf: ((output: unknown) => boolean) | undefined; apiUrl: string; audience: string;
  githubToken: string; pollMs: number; idempotencyKey: string;
}
export function readInputs(_env: Record<string, string | undefined>): Inputs {
  throw new InputError("not built yet");
}
