import type { ModelOutput, ReviewerName } from "../schema.js";

export interface ReviewContext {
  prompt: string;
  /** Empty scratch directory the CLI runs in and may write its output file to. */
  workDir: string;
  timeoutMs: number;
}

export interface ReviewOutcome {
  output: ModelOutput;
  model: string | null;
}

export interface Reviewer {
  name: ReviewerName;
  /** True when the schema is enforced by the CLI itself rather than by the prompt. */
  enforcesSchema: boolean;
  review(ctx: ReviewContext): Promise<ReviewOutcome>;
  /** Setup check for the status tool. Never returns secret values. */
  status(): Promise<{ ok: boolean; detail: string }>;
}

export class ReviewerError extends Error {
  constructor(
    message: string,
    readonly kind: "error" | "timeout" = "error",
  ) {
    super(message);
    this.name = "ReviewerError";
  }
}

/** Last few lines of CLI stderr, for error messages. Callers redact before returning. */
export function tail(text: string, lines = 8, maxChars = 1_500): string {
  const t = text.trim().split("\n").slice(-lines).join("\n");
  return t.length > maxChars ? t.slice(-maxChars) : t;
}
