import fs from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.js";
import { ParseError, parseModelOutput } from "../parse.js";
import type { GeminiUsageTracker } from "../quota/geminiUsage.js";
import { baseChildEnv, runProcess, withBinDirOnPath } from "../runner.js";
import { MODEL_OUTPUT_JSON_SCHEMA, ModelOutputSchema, type ModelOutput } from "../schema.js";
import type { Redactor } from "../secrets.js";
import { ReviewerError, tail, type ReviewContext, type ReviewOutcome, type Reviewer } from "./types.js";

/**
 * Per-run settings (never saved by agy): deny every tool that reads files, changes
 * anything or reaches outside, on top of plan mode. The files under review are in
 * the prompt, so the agent needs no tools; without read_file(*) plan mode could
 * still read files outside the scratch directory (e.g. in the home directory). Deny wins over any allow rule
 * in the user's own settings.json.
 */
const READ_ONLY_SETTINGS = JSON.stringify({
  permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] },
});

/**
 * Gemini through the official Antigravity CLI (`agy`) in headless mode, signed in
 * with the user's Google account (e.g. a Google AI Pro subscription).
 *
 * Terms (https://antigravity.google/docs/faq/): running the unmodified CLI headless
 * (`agy -p`) and calling it as a tool or subagent from another harness are allowed;
 * using its OAuth tokens in other software, or using it as a raw model proxy for an
 * outside agent loop, is not. So this reviewer:
 * - runs the installed `agy` binary as is, and never reads, copies or passes its
 *   credentials (sign-in stays inside agy; no GEMINI_API_KEY is given to it);
 * - gives it one self-contained code-review task per call (no conversation is
 *   continued, no tools are offered to it, its reply is only a review report).
 *
 * Read-only:
 * - `--mode plan`: read-only search and view tools only. Headless `agy -p` would
 *   otherwise start in `auto` where available, which edits files and runs commands.
 * - Headless runs cannot ask for approval, so anything that would need it (shell,
 *   MCP, URLs) is denied by agy itself.
 * - It runs in an empty scratch directory; the files to review are in the prompt.
 * - `--settings` adds deny rules for writes, shell, MCP and URLs for this run only.
 *   (`--disable-slash-commands` is not used: in agy 1.5 it switches plan mode off.)
 *
 * The prompt can be up to ~1 MB, which does not fit on a command line (macOS
 * ARG_MAX is 1 MiB including the environment), and `agy -p` does not read a plain
 * prompt from stdin. So the prompt goes on stdin as one stream-json user message
 * (`--input-format stream-json`, which needs `--output-format stream-json`), and the
 * final `result` event is read.
 */
export class AgyReviewer implements Reviewer {
  readonly name = "gemini" as const;
  /** The schema is in the prompt as well, so a reply is parsed either way. */
  readonly enforcesSchema = false;

  constructor(
    private readonly config: Config,
    private readonly redactor: Redactor,
    private readonly parentEnv: NodeJS.ProcessEnv = process.env,
    private readonly usage?: GeminiUsageTracker,
  ) {}

  private env(): NodeJS.ProcessEnv {
    return withBinDirOnPath(baseChildEnv(this.parentEnv), this.config.agyBin);
  }

  buildArgs(timeoutMs: number, schemaFile?: string): string[] {
    // Let agy stop itself a little before we kill it, so it can report its status.
    const printTimeoutSec = Math.max(10, Math.floor(timeoutMs / 1000) - 5);
    const args = [
      "-p=", // headless; the prompt itself comes on stdin
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--mode",
      "plan",
      "--settings",
      READ_ONLY_SETTINGS,
      "--print-timeout",
      `${printTimeoutSec}s`,
    ];
    if (schemaFile) args.push("--json-schema", schemaFile);
    if (this.config.agyModel) args.push("--model", this.config.agyModel);
    if (this.config.agyEffort) args.push("--effort", this.config.agyEffort);
    if (this.config.agySandbox) args.push("--sandbox");
    return args;
  }

  /** One stream-json user message; closing stdin afterwards ends the session. */
  static stdinMessage(prompt: string): string {
    return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  }

  async review(ctx: ReviewContext): Promise<ReviewOutcome> {
    let schemaFile: string | undefined;
    if (this.config.agyJsonSchema) {
      schemaFile = path.join(ctx.workDir, "review-output.schema.json");
      await fs.writeFile(schemaFile, JSON.stringify(MODEL_OUTPUT_JSON_SCHEMA));
    }

    const res = await runProcess({
      bin: this.config.agyBin,
      args: this.buildArgs(ctx.timeoutMs, schemaFile),
      cwd: ctx.workDir,
      env: this.env(),
      stdin: AgyReviewer.stdinMessage(ctx.prompt),
      timeoutMs: ctx.timeoutMs,
    });

    if (res.timedOut) {
      throw new ReviewerError(`Gemini (agy) timed out after ${Math.round(ctx.timeoutMs / 1000)}s`, "timeout");
    }

    const envelope = parseAgyResult(res.stdout) ?? parseAgyResult(res.stderr);
    const status = typeof envelope?.status === "string" ? envelope.status.toUpperCase() : undefined;

    if (res.code !== 0 || (status && status !== "SUCCESS") || envelope?.error) {
      const msg = errorText(envelope?.error) ?? tail(res.stderr || res.stdout);
      this.usage?.recordError(this.redactor.redact(msg));
      if (status === "CANCELED" && /timeout|timed out/i.test(msg)) {
        throw new ReviewerError(`Gemini (agy) timed out: ${msg}`, "timeout");
      }
      throw new ReviewerError(`Gemini (agy) failed (exit ${res.code ?? res.signal}${status ? `, status ${status}` : ""}): ${msg}${authHint(msg)}`);
    }
    if (!envelope) {
      throw new ReviewerError(`Gemini (agy) returned unexpected output: ${tail(res.stdout || res.stderr, 4)}`);
    }

    this.usage?.recordSuccess(statsFromAgyUsage(envelope.usage, this.config.agyModel ?? "antigravity"), this.config.agyModel ?? null);

    const model = this.config.agyModel ?? null;
    const structured = ModelOutputSchema.safeParse(envelope.structured_output);
    if (structured.success) return { output: structured.data, model };

    const response = typeof envelope.response === "string" ? envelope.response : "";
    if (!response.trim()) {
      // agy reports SUCCESS with an empty response when a tool it wanted was denied.
      const denied = Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0 ? ` Denied actions: ${JSON.stringify(envelope.denied_actions)}.` : "";
      throw new ReviewerError(`Gemini (agy) returned an empty response.${denied}${tail(res.stderr, 3) ? ` ${tail(res.stderr, 3)}` : ""}`);
    }
    try {
      const output: ModelOutput = parseAgyResponse(response);
      return { output, model };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Gemini (agy): ${e.message}`);
      throw e;
    }
  }

  /**
   * Installed and signed in? Uses `agy usage --json`, which agy answers from its own
   * sign-in without starting a conversation (no quota used). Its credentials are
   * never read here.
   */
  async status(): Promise<{ ok: boolean; detail: string }> {
    let version = "";
    try {
      const v = await runProcess({ bin: this.config.agyBin, args: ["--version"], cwd: process.cwd(), env: this.env(), timeoutMs: 15_000 });
      if (v.code === 0) version = v.stdout.trim().split("\n")[0] ?? "";
    } catch (e) {
      return { ok: false, detail: `${(e as Error).message} Install the Antigravity CLI (agy) or set AGY_BIN.` };
    }
    try {
      const res = await runProcess({ bin: this.config.agyBin, args: ["usage", "--json"], cwd: process.cwd(), env: this.env(), timeoutMs: 30_000 });
      const text = `${res.stdout}\n${res.stderr}`;
      if (res.code !== 0) {
        return { ok: false, detail: `agy usage failed: ${tail(text, 3)}${authHint(text) || " Run `agy` once in a terminal and sign in with your Google account."}` };
      }
      return { ok: true, detail: `agy ${version || "(version unknown)"}, signed in (backend: agy, mode: plan)` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}

function authHint(text: string): string {
  return /auth|sign.?in|log.?in|credential|unauthori[sz]ed|\b401\b/i.test(text)
    ? " Run `agy` once in a terminal and sign in with the Google account that has Google AI Pro."
    : "";
}

export interface AgyEnvelope {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  error?: unknown;
  usage?: unknown;
  structured_output?: unknown;
  denied_actions?: unknown;
}

export function errorText(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    if (typeof m === "string") return m;
    return JSON.stringify(err);
  }
  return String(err);
}

/**
 * Reads the final result from agy's output: the `{"event":"result","result":{...}}`
 * line of stream-json, or a plain `--output-format json` envelope. Last match wins.
 */
export function parseAgyResult(text: string): AgyEnvelope | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    if (o.event === "result" && o.result && typeof o.result === "object") return o.result as AgyEnvelope;
    if (o.event === undefined && ("status" in o || "response" in o)) return o as AgyEnvelope;
  }
  return undefined;
}

/**
 * The reply text. With --json-schema, agy may run a second turn and join the text
 * of both, so when the whole text is not one object, try each line from the end.
 */
export function parseAgyResponse(response: string): ModelOutput {
  try {
    return parseModelOutput(response);
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    const lines = response.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i--) {
      const r = ModelOutputSchema.safeParse(safeJson(lines[i]!));
      if (r.success) return r.data;
    }
    throw e;
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * Maps agy's `usage` (input/output/thinking/cache-read/total token counts) onto the
 * Gemini CLI `stats` shape the usage tracker reads.
 */
export function statsFromAgyUsage(usage: unknown, model: string): unknown {
  if (!usage || typeof usage !== "object") return { models: { [model]: { api: { totalRequests: 1 }, tokens: { total: 0 } } } };
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const totalKey = Object.keys(u).find((k) => /total/i.test(k));
  const total = totalKey
    ? num(u[totalKey])
    : Object.entries(u)
        .filter(([k]) => !/cache/i.test(k))
        .reduce((s, [, v]) => s + num(v), 0);
  return { models: { [model]: { api: { totalRequests: 1 }, tokens: { total } } } };
}
