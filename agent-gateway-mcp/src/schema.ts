import { z } from "zod";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const VERDICTS = ["approve", "comment", "request_changes"] as const;
export const REVIEWERS = ["codex", "gemini", "local"] as const;
export type ReviewerName = (typeof REVIEWERS)[number];

/**
 * What each reviewer model must return. Kept to the subset of JSON Schema that
 * OpenAI structured outputs accept (every property required, no extra keys,
 * optional values expressed as null), so Codex can enforce it with --output-schema.
 * Antigravity also receives the schema in its prompt. Both outputs are validated with Zod.
 */
export const MODEL_OUTPUT_JSON_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "ReviewModelOutput",
  type: "object",
  additionalProperties: false,
  required: ["summary", "verdict", "findings"],
  properties: {
    summary: { type: "string", description: "Two to four sentences on overall quality and the main risks." },
    verdict: { type: "string", enum: [...VERDICTS] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "line", "title", "message", "suggestion"],
        properties: {
          severity: { type: "string", enum: [...SEVERITIES] },
          file: { type: "string", description: "Absolute path exactly as given in the input, or \"\" if not file-specific." },
          line: { type: ["integer", "null"], description: "1-based line number, or null if not line-specific." },
          title: { type: "string", description: "One-line summary of the issue." },
          message: { type: "string", description: "The concrete trigger (who does what, in which state) and what happens to the user or the data." },
          suggestion: { type: ["string", "null"], description: "Concrete fix, or null." },
        },
      },
    },
  },
} as const;

export const FindingSchema = z.object({
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().nullable(),
  title: z.string(),
  message: z.string(),
  suggestion: z.string().nullable(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ModelOutputSchema = z.object({
  summary: z.string(),
  verdict: z.enum(VERDICTS),
  findings: z.array(FindingSchema),
});
export type ModelOutput = z.infer<typeof ModelOutputSchema>;

/** Normalized per-reviewer result returned to Claude. Same shape for every reviewer. */
export const ReviewerResultSchema = z.object({
  reviewer: z.enum(REVIEWERS),
  status: z.enum(["ok", "error", "timeout", "skipped"]),
  durationMs: z.number(),
  model: z.string().nullable(),
  summary: z.string().nullable(),
  verdict: z.enum(VERDICTS).nullable(),
  findings: z.array(FindingSchema),
  error: z.string().nullable(),
});
export type ReviewerResult = z.infer<typeof ReviewerResultSchema>;

export const ComparisonSchema = z.object({
  agreed: z.array(
    z.object({
      file: z.string(),
      line: z.number().int().nullable(),
      codex: FindingSchema,
      gemini: FindingSchema,
    }),
  ),
  codexOnly: z.array(FindingSchema),
  geminiOnly: z.array(FindingSchema),
  verdicts: z.object({
    codex: z.enum(VERDICTS).nullable(),
    gemini: z.enum(VERDICTS).nullable(),
    agree: z.boolean().nullable(),
  }),
});
export type Comparison = z.infer<typeof ComparisonSchema>;

export const CrossReviewOutputShape = {
  results: z.array(ReviewerResultSchema),
  comparison: ComparisonSchema.nullable(),
  files: z.array(z.string()),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
  /** Present when the diff came from diffRef: the checkout and the commits it was taken between. */
  diffRef: z.object({ repo: z.string(), base: z.string(), head: z.string().nullable(), files: z.number() }).optional(),
};
export const CrossReviewOutputSchema = z.object(CrossReviewOutputShape);
export type CrossReviewOutput = z.infer<typeof CrossReviewOutputSchema>;
