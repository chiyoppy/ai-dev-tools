import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import OpenAI from "openai";
import type { ApiProvider, ApiRequest } from "./api.js";
import { ReviewerError } from "./types.js";

/** Retries the SDKs make on rate limits and server errors, within the task's timeout. */
const MAX_RETRIES = 2;

/** OpenAI Responses API (OPENAI_API_KEY). */
export function openaiProvider(apiKey: string): ApiProvider {
  const client = new OpenAI({ apiKey, maxRetries: MAX_RETRIES });
  return {
    async complete({ prompt, model, effort, schema, signal, timeoutMs }: ApiRequest) {
      const response = await client.responses.create({
        model,
        input: prompt,
        store: false,
        ...(effort ? { reasoning: { effort: effort as OpenAI.ReasoningEffort } } : {}),
        ...(schema ? { text: { format: { type: "json_schema" as const, name: "review", schema, strict: true } } } : {}),
      }, { signal, timeout: timeoutMs });
      if (response.status === "incomplete") {
        throw new ReviewerError(`OpenAI API stopped early: ${response.incomplete_details?.reason ?? "incomplete"}.`);
      }
      return response.output_text;
    },
  };
}

const GEMINI_THINKING: Record<string, ThinkingLevel> = {
  none: ThinkingLevel.MINIMAL,
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.XHIGH,
  // Gemini has no level above xhigh.
  max: ThinkingLevel.XHIGH,
};

/** Gemini API in Google AI Studio (GEMINI_API_KEY or GOOGLE_API_KEY). */
export function geminiProvider(apiKey: string): ApiProvider {
  const client = new GoogleGenAI({ apiKey, vertexai: false });
  return {
    async complete({ prompt, model, effort, schema, signal, timeoutMs }: ApiRequest) {
      const level = effort ? GEMINI_THINKING[effort] : undefined;
      const response = await client.models.generateContent({
        model,
        contents: prompt,
        config: {
          abortSignal: signal,
          httpOptions: { timeout: timeoutMs },
          maxOutputTokens: 65_536,
          ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
          ...(schema ? { responseMimeType: "application/json", responseJsonSchema: schema } : {}),
        },
      });
      const blocked = response.promptFeedback?.blockReason;
      if (blocked) throw new ReviewerError(`Gemini API blocked the prompt: ${blocked}.`);
      const finish = response.candidates?.[0]?.finishReason;
      if (finish && finish !== "STOP") throw new ReviewerError(`Gemini API stopped early: ${finish}.`);
      return response.text ?? "";
    },
  };
}

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

/** Claude Messages API (ANTHROPIC_API_KEY). Thinking is adaptive; effort sets its depth. */
export function anthropicProvider(apiKey: string): ApiProvider {
  // authToken: null keeps an ANTHROPIC_AUTH_TOKEN in the environment from being sent too.
  const client = new Anthropic({ apiKey, authToken: null, maxRetries: MAX_RETRIES });
  return {
    async complete({ prompt, model, effort, schema, signal, timeoutMs }: ApiRequest) {
      const level: ClaudeEffort | undefined = effort
        ? (CLAUDE_EFFORTS as readonly string[]).includes(effort) ? effort as ClaudeEffort : "low"
        : undefined;
      const stream = client.beta.messages.stream({
        model,
        max_tokens: 64_000,
        // On a policy decline the API retries on the model's default fallback; models without one run alone.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages: [{ role: "user", content: prompt }],
        output_config: {
          ...(level ? { effort: level } : {}),
          ...(schema ? { format: { type: "json_schema" as const, schema } } : {}),
        },
      }, { signal, timeout: timeoutMs });
      const message = await stream.finalMessage();
      if (message.stop_reason === "refusal") {
        throw new ReviewerError(`Claude API declined the request${message.stop_details?.category ? ` (${message.stop_details.category})` : ""}.`);
      }
      if (message.stop_reason === "max_tokens") throw new ReviewerError("Claude API reply was cut off at max_tokens.");
      return message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
    },
  };
}
