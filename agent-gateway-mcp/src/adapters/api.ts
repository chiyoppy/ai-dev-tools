import { ParseError, parseModelOutput } from "../parse.js";
import { MODEL_OUTPUT_JSON_SCHEMA } from "../schema.js";
import { ReviewerError, type AgentAdapter, type AgentOutcome, type AgentStatus, type AgentTask } from "./types.js";

/** One request to a vendor's HTTP API: a single prompt in, text out. */
export interface ApiRequest {
  prompt: string;
  model: string;
  /** Reasoning effort, or undefined for the model's own default. */
  effort?: string;
  /** JSON Schema the reply must follow (review), or undefined for free text (delegate). */
  schema?: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs: number;
}

/** The vendor-specific half of an API backend. Kept separate so tests can replace it. */
export interface ApiProvider {
  complete(request: ApiRequest): Promise<string>;
}

export interface ApiBackendSpec {
  /** Shown in errors and status, e.g. "OpenAI API". */
  label: string;
  /** Environment variables that may hold the API key, first match wins. */
  keyVars: readonly string[];
  model: string;
  effort?: string;
  /** Builds the vendor client; only called when a key is set. */
  provider: (apiKey: string) => ApiProvider;
}

/** The review schema without the keys that only describe the document itself. */
export function reviewSchema(): Record<string, unknown> {
  const { $schema: _schema, title: _title, ...schema } = MODEL_OUTPUT_JSON_SCHEMA;
  return structuredClone(schema) as Record<string, unknown>;
}

export function apiKey(env: NodeJS.ProcessEnv, keyVars: readonly string[]): string | undefined {
  for (const name of keyVars) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * An agent that calls a model vendor's API directly with an API key, in place of a CLI.
 * It has no tools: it reads the task and the files the gateway inlines, and answers in text,
 * so it supports read-only work only (review, cross_check, read-only delegate).
 */
export class ApiAdapter implements AgentAdapter {
  readonly enforcesSchema = true;
  readonly runsCommands = false;
  private provider?: ApiProvider;

  constructor(private readonly spec: ApiBackendSpec, private readonly env: NodeJS.ProcessEnv) {}

  /** Whether an API key is set, so the agent can run at all. */
  get configured(): boolean {
    return apiKey(this.env, this.spec.keyVars) !== undefined;
  }

  private client(): ApiProvider {
    const key = apiKey(this.env, this.spec.keyVars);
    if (!key) throw new ReviewerError(`${this.spec.label} is not configured: set ${this.spec.keyVars.join(" or ")}.`);
    this.provider ??= this.spec.provider(key);
    return this.provider;
  }

  async execute(task: AgentTask): Promise<AgentOutcome> {
    if (task.permission !== "read-only") {
      throw new ReviewerError(`${this.spec.label} agents have no file or shell tools, so they run read-only tasks only.`);
    }
    const provider = this.client();
    const timeout = AbortSignal.timeout(task.timeoutMs);
    const signal = task.signal ? AbortSignal.any([task.signal, timeout]) : timeout;
    const effort = task.effort ?? this.spec.effort;
    let text: string;
    try {
      text = await provider.complete({
        prompt: task.prompt,
        model: task.model ?? this.spec.model,
        ...(effort && effort !== "default" ? { effort } : {}),
        ...(task.kind === "review" ? { schema: reviewSchema() } : {}),
        signal,
        timeoutMs: task.timeoutMs,
      });
    } catch (error) {
      if (timeout.aborted) {
        throw new ReviewerError(`${this.spec.label} timed out after ${Math.round(task.timeoutMs / 1000)}s`, "timeout");
      }
      task.signal?.throwIfAborted();
      if (error instanceof ReviewerError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const status = (error as { status?: unknown }).status;
      const hint = status === 401 || status === 403 ? ` (check ${this.spec.keyVars.join(" / ")})` : "";
      throw new ReviewerError(`${this.spec.label} request failed${typeof status === "number" ? ` (HTTP ${status})` : ""}: ${message}${hint}`);
    }
    if (task.kind === "delegate") {
      if (!text.trim()) throw new ReviewerError(`${this.spec.label} returned an empty response.`);
      return { response: text };
    }
    try {
      return { output: parseModelOutput(text) };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`${this.spec.label}: ${e.message}`);
      throw e;
    }
  }

  /** Reports whether a key is set. It does not call the API, so status costs nothing. */
  async status(): Promise<AgentStatus> {
    if (!this.configured) {
      return { ok: false, authentication: "unavailable", detail: `Not configured. Set ${this.spec.keyVars.join(" or ")} to enable.` };
    }
    return { ok: true, authentication: "unverified", detail: `API key set (${this.spec.keyVars.find((name) => this.env[name]?.trim())}); checked on first use.` };
  }
}
