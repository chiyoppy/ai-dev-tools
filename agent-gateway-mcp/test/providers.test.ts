import { beforeEach, describe, expect, it, vi } from "vitest";

// Stand-ins for the three vendor SDKs: they record what the gateway sends and reply like the API.
const calls = vi.hoisted(() => ({ ctor: [] as unknown[], body: [] as any[], options: [] as any[], reply: undefined as any }));

vi.mock("openai", () => ({
  default: class {
    constructor(opts: unknown) { calls.ctor.push(opts); }
    responses = { create: async (body: unknown, options: unknown) => { calls.body.push(body); calls.options.push(options); return calls.reply; } };
  },
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    constructor(opts: unknown) { calls.ctor.push(opts); }
    beta = { messages: { stream: (body: unknown, options: unknown) => {
      calls.body.push(body); calls.options.push(options);
      return { finalMessage: async () => calls.reply };
    } } };
  },
}));
vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    constructor(opts: unknown) { calls.ctor.push(opts); }
    models = { generateContent: async (body: unknown) => { calls.body.push(body); return calls.reply; } };
  },
}));

const { anthropicProvider, geminiProvider, openaiProvider } = await import("../src/adapters/providers.js");
const { reviewSchema } = await import("../src/adapters/api.js");

const signal = new AbortController().signal;
const base = { prompt: "Review this.", signal, timeoutMs: 5_000 };

beforeEach(() => {
  calls.ctor.length = 0;
  calls.body.length = 0;
  calls.options.length = 0;
});

describe("OpenAI provider", () => {
  it("sends a strict JSON schema and the reasoning effort to the Responses API", async () => {
    calls.reply = { status: "completed", output_text: "{}" };
    const text = await openaiProvider("k").complete({ ...base, model: "gpt-6.3-astra", effort: "high", schema: reviewSchema() });
    expect(text).toBe("{}");
    expect(calls.ctor[0]).toMatchObject({ apiKey: "k" });
    expect(calls.body[0]).toMatchObject({
      model: "gpt-6.3-astra", input: "Review this.", store: false, reasoning: { effort: "high" },
      text: { format: { type: "json_schema", name: "review", strict: true } },
    });
    expect(calls.options[0]).toEqual({ signal, timeout: 5_000 });
  });

  it("leaves effort and format out when not asked, and reports a cut-off reply", async () => {
    calls.reply = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "" };
    await expect(openaiProvider("k").complete({ ...base, model: "m" })).rejects.toThrow("max_output_tokens");
    expect(calls.body[0]).not.toHaveProperty("reasoning");
    expect(calls.body[0]).not.toHaveProperty("text");
  });
});

describe("Gemini provider", () => {
  it("maps effort to a thinking level and asks for JSON that follows the schema", async () => {
    calls.reply = { text: "{}", candidates: [{ finishReason: "STOP" }] };
    await geminiProvider("g").complete({ ...base, model: "gemini-4-neon", effort: "max", schema: reviewSchema() });
    expect(calls.ctor[0]).toEqual({ apiKey: "g", vertexai: false });
    expect(calls.body[0]).toMatchObject({
      model: "gemini-4-neon", contents: "Review this.",
      config: { abortSignal: signal, httpOptions: { timeout: 5_000 }, thinkingConfig: { thinkingLevel: "XHIGH" }, responseMimeType: "application/json" },
    });
    expect(calls.body[0].config.responseJsonSchema).toMatchObject({ type: "object" });
  });

  it("reports a blocked prompt", async () => {
    calls.reply = { promptFeedback: { blockReason: "SAFETY" } };
    await expect(geminiProvider("g").complete({ ...base, model: "m" })).rejects.toThrow("SAFETY");
  });
});

describe("Claude provider", () => {
  it("streams with effort, structured output and the default fallback, and joins the text blocks", async () => {
    calls.reply = { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "{" }, { type: "text", text: "}" }] };
    const text = await anthropicProvider("a").complete({ ...base, model: "claude-opus-5-5", effort: "xhigh", schema: reviewSchema() });
    expect(text).toBe("{}");
    expect(calls.ctor[0]).toMatchObject({ apiKey: "a", authToken: null });
    expect(calls.body[0]).toMatchObject({
      model: "claude-opus-5-5", max_tokens: 64_000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      messages: [{ role: "user", content: "Review this." }],
      output_config: { effort: "xhigh", format: { type: "json_schema" } },
    });
    expect(calls.body[0]).not.toHaveProperty("thinking");
  });

  it("reports a refusal", async () => {
    calls.reply = { stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] };
    await expect(anthropicProvider("a").complete({ ...base, model: "m", effort: "minimal" })).rejects.toThrow("declined the request (cyber)");
    expect(calls.body[0].output_config).toEqual({ effort: "low" });
  });
});
