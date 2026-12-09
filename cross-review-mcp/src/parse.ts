import { ModelOutputSchema, type ModelOutput } from "./schema.js";

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

/** Pulls one JSON object out of model text that may be wrapped in prose or Markdown fences. */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];

  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());

  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {
      // try the next candidate
    }
  }
  throw new ParseError("Reviewer did not return a JSON object");
}

export function parseModelOutput(text: string): ModelOutput {
  const raw = extractJsonObject(text);
  const res = ModelOutputSchema.safeParse(raw);
  if (!res.success) {
    const issues = res.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new ParseError(`Reviewer output did not match the schema: ${issues}`);
  }
  return res.data;
}
