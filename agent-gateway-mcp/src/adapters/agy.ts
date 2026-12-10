import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config.js";
import { ParseError, parseModelOutput } from "../parse.js";
import { MODEL_OUTPUT_JSON_SCHEMA, ModelOutputSchema, type ModelOutput } from "../schema.js";
import { CliAdapter, ReviewerError, tail, type AgentAdapter, type AgentOutcome, type AgentStatus, type AgentTask } from "./types.js";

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

/** Home-directory locations that hold credentials or other applications' data. */
const SECRET_HOME_DIRS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".codex", ".gemini", ".antigravity", ".claude", ".config",
  ".1password", ".password-store", ".netrc", ".npmrc", ".git-credentials", "Library/Keychains", "Library/Application Support",
];

/**
 * Per-run settings for a write task (`--mode accept-edits` in a linked worktree): the agent may
 * read and edit files. MCP and URLs stay denied, and credential locations in the home directory
 * plus the configured denied paths are denied for reading and writing.
 *
 * With `commands` the agent may also run shell commands (tests, builds), as Codex can. A headless
 * run cannot ask, so commands are allowed by rule, and they run inside agy's terminal sandbox
 * (`--sandbox`, on macOS a seatbelt profile): that sandbox, not the file rules above, is what
 * limits what a command can touch. Commands that ask to leave the sandbox are denied.
 */
export function writeSettings(home: string, deniedPaths: readonly string[], commands = false): string {
  const secret = [...SECRET_HOME_DIRS.map((entry) => path.join(home, entry)), ...deniedPaths];
  return JSON.stringify({
    ...(commands ? { enableTerminalSandbox: true } : {}),
    permissions: {
      ...(commands ? { allow: ["command(*)"] } : {}),
      deny: [
        ...(commands ? ["unsandboxed(*)"] : ["command(*)"]), "mcp(*)", "read_url(*)", "execute_url(*)",
        ...secret.map((entry) => `read_file(${entry})`),
        ...secret.map((entry) => `write_file(${entry})`),
      ],
    },
  });
}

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
export class AgyAdapter extends CliAdapter implements AgentAdapter {
  readonly enforcesSchema = false;
  /** Write tasks run shell commands inside agy's terminal sandbox unless AGY_RUN_COMMANDS is off. */
  readonly runsCommands: boolean;
  private readonly home: string;

  private readonly model?: string;
  private readonly effort?: string;

  /** model/effort default to the Gemini review profile (AGY_MODEL / AGY_EFFORT). */
  constructor(private readonly config: Config, env: NodeJS.ProcessEnv, profile?: { model?: string; effort?: string }) {
    super(config.agyBin, env);
    this.runsCommands = config.agyRunCommands;
    this.home = env.HOME?.trim() || os.homedir();
    this.model = profile ? profile.model : config.agyModel;
    this.effort = profile ? profile.effort : config.agyEffort;
  }

  /**
   * The model and effort for one task. agy model ids such as claude-opus-5-5-high carry their
   * effort and agy refuses a run whose --effort differs, so the id's suffix wins.
   */
  resolve(model?: string, effort?: string): { model?: string; effort?: string } {
    if (!model) return { model: this.model, effort: effort && !suffixOf(this.model) ? effort : this.effort };
    const suffix = suffixOf(model);
    if (suffix && effort && suffix !== effort) throw new ReviewerError(`Model ${model} has effort "${suffix}"; leave effort out or pass "${suffix}".`);
    return { model, effort: suffix ?? effort ?? this.effort };
  }

  async models(workDir: string): Promise<string[]> {
    const res = await this.run({ args: ["models"], cwd: workDir, timeoutMs: 15_000 });
    if (res.timedOut || res.code !== 0) throw new ReviewerError("Antigravity model discovery failed. Open agy and verify Google sign-in.");
    return res.stdout.split(/\s+/).filter((id) => MODEL_LINE.test(id));
  }

  buildArgs(timeoutMs: number, schemaFile?: string, write?: { deniedPaths: readonly string[] }, chosen: { model?: string; effort?: string } = { model: this.model, effort: this.effort }): string[] {
    // Let agy stop itself a little before we kill it, so it can report its status.
    const printTimeoutSec = Math.max(10, Math.floor(timeoutMs / 1000) - 5);
    const args = [
      "-p=", // headless; the prompt itself comes on stdin
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--mode",
      write ? "accept-edits" : "plan",
      "--settings",
      write ? writeSettings(this.home, write.deniedPaths, this.runsCommands) : READ_ONLY_SETTINGS,
      "--print-timeout",
      `${printTimeoutSec}s`,
    ];
    if (schemaFile) args.push("--json-schema", schemaFile);
    if (chosen.model) args.push("--model", chosen.model);
    if (chosen.effort) args.push("--effort", chosen.effort);
    if (this.config.agySandbox || (write && this.runsCommands)) args.push("--sandbox");
    return args;
  }

  /** One stream-json user message; closing stdin afterwards ends the session. */
  static stdinMessage(prompt: string): string {
    return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  }

  async execute(ctx: AgentTask): Promise<AgentOutcome> {
    const write = ctx.permission === "workspace-write" ? { deniedPaths: ctx.deniedPaths } : undefined;
    if (write && !this.config.agyWorkspaceWrite) throw new ReviewerError("Antigravity write tasks are not enabled (AGY_WORKSPACE_WRITE).");
    const chosen = this.resolve(ctx.model, ctx.effort);
    if (ctx.model) {
      // Fail with the list of what the plan offers, before agy fails with less to go on.
      const offered = await this.models(ctx.workDir);
      if (!offered.includes(ctx.model)) throw new ReviewerError(`Model ${ctx.model} is not in \`agy models\`. Offered: ${offered.join(", ") || "none"}.`);
    }
    let schemaFile: string | undefined;
    if (ctx.kind === "review" && this.config.agyJsonSchema) {
      schemaFile = path.join(ctx.workDir, "review-output.schema.json");
      await fs.writeFile(schemaFile, JSON.stringify(MODEL_OUTPUT_JSON_SCHEMA));
    }

    const res = await this.run({
      args: this.buildArgs(ctx.timeoutMs, schemaFile, write, chosen),
      // A write task works in the worktree itself; everything else runs in an empty scratch directory.
      cwd: ctx.permission === "workspace-write" ? ctx.workspace : ctx.workDir,
      stdin: AgyAdapter.stdinMessage(ctx.prompt),
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });

    if (res.timedOut) {
      throw new ReviewerError(`Gemini (agy) timed out after ${Math.round(ctx.timeoutMs / 1000)}s`, "timeout");
    }

    const envelope = parseAgyResult(res.stdout) ?? parseAgyResult(res.stderr);
    const status = typeof envelope?.status === "string" ? envelope.status.toUpperCase() : undefined;

    if (res.code !== 0 || (status && status !== "SUCCESS") || envelope?.error) {
      const msg = errorText(envelope?.error) ?? tail(res.stderr || res.stdout);
      if (status === "CANCELED" && /timeout|timed out/i.test(msg)) {
        throw new ReviewerError(`Gemini (agy) timed out: ${msg}`, "timeout");
      }
      throw new ReviewerError(`Gemini (agy) failed (exit ${res.code ?? res.signal}${status ? `, status ${status}` : ""}): ${msg}${authHint(msg)}`);
    }
    if (!envelope) {
      throw new ReviewerError(`Gemini (agy) returned unexpected output: ${tail(res.stdout || res.stderr, 4)}`);
    }

    if (ctx.kind === "review") {
      const structured = ModelOutputSchema.safeParse(envelope.structured_output);
      if (structured.success) return { output: structured.data };
    }
    const response = typeof envelope.response === "string" ? envelope.response : "";
    if (!response.trim()) {
      // agy reports SUCCESS with an empty response when a tool it wanted was denied.
      const denied = Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0 ? ` Denied actions: ${JSON.stringify(envelope.denied_actions)}.` : "";
      throw new ReviewerError(`Gemini (agy) returned an empty response.${denied}${tail(res.stderr, 3) ? ` ${tail(res.stderr, 3)}` : ""}`);
    }
    if (ctx.kind === "delegate") return { response };
    try {
      return { output: parseAgyResponse(response) };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Gemini (agy): ${e.message}`);
      throw e;
    }
  }

  async status(workDir: string): Promise<AgentStatus> {
    try {
      const version = await this.run({ args: ["--version"], cwd: workDir, timeoutMs: 15_000 });
      if (version.timedOut || version.code !== 0) {
        return { ok: false, authentication: "unavailable", detail: "Antigravity CLI did not report its version." };
      }
      const models = await this.run({ args: ["models"], cwd: workDir, timeoutMs: 15_000 });
      if (models.timedOut || models.code !== 0 || !models.stdout.trim()) {
        return { ok: false, authentication: "unavailable", detail: "Antigravity model discovery failed. Open agy and verify Google sign-in." };
      }
      if (this.model && !models.stdout.split(/\s+/).includes(this.model)) {
        return { ok: false, authentication: "unverified", detail: `Model ${this.model} is not in \`agy models\`. Check the plan or the model setting.` };
      }
      return {
        ok: true,
        authentication: "unverified",
        detail: "Antigravity CLI and model discovery are available. The CLI does not expose a dedicated sign-in check.",
      };
    } catch (e) {
      return { ok: false, authentication: "unavailable", detail: (e as Error).message };
    }
  }
}

const MODEL_LINE = /^[a-z0-9][a-z0-9._-]*-[a-z0-9._-]+$/;

function suffixOf(model: string | undefined): string | undefined {
  return model ? /-(low|medium|high|xhigh|max)$/.exec(model)?.[1] : undefined;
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
  structured_output?: unknown;
  denied_actions?: unknown;
}

function errorText(err: unknown): string | undefined {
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
