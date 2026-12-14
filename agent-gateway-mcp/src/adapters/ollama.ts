import http from "node:http";
import type { Config } from "../config.js";
import { ParseError, parseModelOutput } from "../parse.js";
import { MODEL_OUTPUT_JSON_SCHEMA } from "../schema.js";
import { CodexAdapter } from "./codex.js";
import { ReviewerError, type AgentAdapter, type AgentOutcome, type AgentStatus, type AgentTask } from "./types.js";

/** Most tokens one answer may use, thinking included; stops a model that never finishes. */
const MAX_OUTPUT_TOKENS = 16_384;
/** A low estimate of UTF-8 bytes per token (code and Japanese text are both about 4). */
const BYTES_PER_TOKEN = 3;

interface ChatResult {
  content: string;
  doneReason: string | undefined;
}

/**
 * A model served by Ollama on this machine (Qwen 27B by default).
 *
 * - Read-only tasks and reviews are one request to Ollama's chat API. The model gets the
 *   prompt and no tools, so there is nothing to lock down.
 * - Write tasks need an agent loop with file and shell tools and a sandbox. They run in the
 *   Codex CLI with Ollama as its model provider, under the same permission profile as the
 *   `codex` agent. Codex is only the harness here; its model requests go to Ollama.
 *
 * The config accepts only a loopback address, and models that Ollama would run on its cloud
 * are refused, so the files in the prompt stay on this machine.
 */
export class OllamaAdapter implements AgentAdapter {
  readonly enforcesSchema = true;
  readonly runsCommands = true;
  private readonly writer: CodexAdapter;
  /** Its own agent: the global one can be told to use a proxy (NODE_USE_ENV_PROXY), which would then see the prompt. */
  private readonly agent = new http.Agent();

  constructor(private readonly config: Config, env: NodeJS.ProcessEnv) {
    this.writer = new CodexAdapter(config, env, {
      baseUrl: `${config.localBaseUrl}/v1`, model: config.localModel, effort: config.localEffort, contextTokens: config.localContextTokens,
    });
  }

  async execute(task: AgentTask): Promise<AgentOutcome> {
    const model = task.model ?? this.config.localModel;
    const offered = await this.models();
    if (!offered.includes(model)) {
      throw new ReviewerError(`Model ${model} is not installed in Ollama. Installed: ${offered.join(", ") || "none"}. Run \`ollama pull ${model}\`.`);
    }
    if (task.permission === "workspace-write") return this.writer.execute(task);

    // Ollama can drop the start of a prompt that does not fit, and a review of half a file looks like a review.
    const room = (this.config.localContextTokens - MAX_OUTPUT_TOKENS) * BYTES_PER_TOKEN;
    const size = Buffer.byteLength(task.prompt);
    if (size > room) {
      throw new ReviewerError(`The prompt is ${size} bytes; the local model takes up to ${room}. Pass fewer files, or raise LOCAL_CONTEXT_TOKENS if memory allows.`);
    }

    const effort = task.effort ?? this.config.localEffort;
    const { content, doneReason } = await this.chat({
      model,
      messages: [{ role: "user", content: task.prompt }],
      // Left out otherwise: models that can think do so by default, and the others refuse think: true.
      ...(["none", "minimal", "low"].includes(effort) ? { think: false } : {}),
      // The size check above is an estimate; these make Ollama fail instead of dropping input.
      truncate: false,
      shift: false,
      options: { num_ctx: this.config.localContextTokens, num_predict: MAX_OUTPUT_TOKENS },
      ...(task.kind === "review" ? { format: MODEL_OUTPUT_JSON_SCHEMA } : {}),
    }, task);
    if (doneReason === "length") throw new ReviewerError(`The local model reached its output limit (${MAX_OUTPUT_TOKENS} tokens) before it finished.`);
    if (!content.trim()) throw new ReviewerError("The local model returned an empty response.");
    if (task.kind === "delegate") return { response: content };
    try {
      return { output: parseModelOutput(content) };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Local model: ${e.message}`);
      throw e;
    }
  }

  /** Installed models that run on this machine. */
  async models(): Promise<string[]> {
    let body = "";
    await this.request("GET", "/api/tags", undefined, AbortSignal.timeout(5_000), (chunk) => { body += chunk; });
    const models = (JSON.parse(body) as { models?: { name: string; remote_host?: string; remote_model?: string }[] }).models ?? [];
    return models.filter((entry) => !entry.remote_host && !entry.remote_model).map((entry) => entry.name);
  }

  async status(): Promise<AgentStatus> {
    try {
      const offered = await this.models();
      if (!offered.includes(this.config.localModel)) {
        return { ok: false, authentication: "unavailable", detail: `Model ${this.config.localModel} is not installed. Run \`ollama pull ${this.config.localModel}\`.` };
      }
      return { ok: true, authentication: "verified", detail: "Ollama is running and the model is installed. No sign-in is needed." };
    } catch (e) {
      return { ok: false, authentication: "unavailable", detail: (e as Error).message };
    }
  }

  private async chat(body: Record<string, unknown>, task: AgentTask): Promise<ChatResult> {
    const timeout = AbortSignal.timeout(task.timeoutMs);
    const signal = task.signal ? AbortSignal.any([task.signal, timeout]) : timeout;
    const result: ChatResult = { content: "", doneReason: undefined };
    let finished = false;
    let buffered = "";
    const readLine = (line: string) => {
      if (!line.trim()) return;
      const event = JSON.parse(line) as { error?: string; message?: { content?: string }; done?: boolean; done_reason?: string };
      if (event.error) throw new ReviewerError(`Ollama failed: ${event.error}`);
      result.content += event.message?.content ?? "";
      if (event.done) {
        finished = true;
        result.doneReason = event.done_reason;
      }
    };
    try {
      await this.request("POST", "/api/chat", JSON.stringify({ ...body, stream: true }), signal, (chunk) => {
        const lines = (buffered + chunk).split("\n");
        buffered = lines.pop()!;
        lines.forEach(readLine);
      });
      readLine(buffered);
    } catch (e) {
      task.signal?.throwIfAborted();
      if (timeout.aborted) throw new ReviewerError(`The local model timed out after ${Math.round(task.timeoutMs / 1000)}s`, "timeout");
      throw e;
    }
    if (!finished) throw new ReviewerError("Ollama closed the connection before the answer was complete.");
    return result;
  }

  /**
   * node:http and not fetch: fetch gives up when no headers arrive within five minutes, and a
   * long prompt can take longer than that to load. Closing the request makes Ollama stop generating.
   */
  private request(method: string, path: string, body: string | undefined, signal: AbortSignal, onChunk: (text: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = http.request(`${this.config.localBaseUrl}${path}`, { method, signal, agent: this.agent, headers: body ? { "content-type": "application/json" } : {} }, (response) => {
        response.setEncoding("utf8");
        const failed = response.statusCode !== 200;
        let errorBody = "";
        response.on("data", (chunk: string) => {
          if (failed) {
            errorBody = (errorBody + chunk).slice(0, 1_000);
            return;
          }
          try {
            onChunk(chunk);
          } catch (e) {
            reject(e as Error);
            request.destroy();
          }
        });
        response.on("error", reject);
        response.on("end", () => failed ? reject(new ReviewerError(`Ollama answered ${response.statusCode}: ${errorBody}`)) : resolve());
      });
      request.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ECONNREFUSED"
        ? new ReviewerError(`Ollama is not running at ${this.config.localBaseUrl}. Start it with \`ollama serve\`.`) : e));
      request.end(body);
    });
  }
}
