import type { Config } from "../config.js";
import { ParseError, parseModelOutput } from "../parse.js";
import { baseChildEnv, runProcess, withBinDirOnPath } from "../runner.js";
import { EnvKeyCache } from "../keyCache.js";
import type { GeminiUsageTracker } from "../quota/geminiUsage.js";
import type { Redactor } from "../secrets.js";
import { ReviewerError, tail, type ReviewContext, type ReviewOutcome, type Reviewer } from "./types.js";

const KEY_NAME = "GEMINI_API_KEY";
/** A name no real server has, so --allowed-mcp-server-names starts none of the user's MCP servers. */
const NO_MCP_SERVERS = "__cross_review_none__";

/**
 * Gemini CLI in headless mode with an API key.
 *
 * - The key is read from the .env that 1Password Environments mounts (GEMINI_ENV_FILE),
 *   a named pipe. Reads are serialized (in-process and across processes) because two
 *   readers on the pipe at once can each get part of the payload, and the key is kept
 *   in memory for GEMINI_KEY_CACHE_TTL_SEC. When Gemini rejects the key, the cache is
 *   dropped and, if the file now holds a different key (rotation), the review runs
 *   once more. The key is given only to the Gemini child process and registered with
 *   the redactor; it is never written to disk or logged.
 * - `--approval-mode plan` (default): Gemini's read-only mode; write and shell tools are
 *   unavailable. `GEMINI_SANDBOX=1` adds `--sandbox` (macOS Seatbelt) on top.
 * - `-e none` and `--allowed-mcp-server-names`: no extensions or MCP servers are loaded,
 *   so the review cannot reach other tools (or call this server recursively).
 * - Gemini CLI has no schema flag, so the shared schema is in the prompt and the reply
 *   is validated here.
 */
export class GeminiReviewer implements Reviewer {
  readonly name = "gemini" as const;
  readonly enforcesSchema = false;

  private readonly keyCache: EnvKeyCache | undefined;

  constructor(
    private readonly config: Config,
    private readonly redactor: Redactor,
    private readonly parentEnv: NodeJS.ProcessEnv = process.env,
    keyCacheOverrides: { lockDir?: string } = {},
    /** Counts requests/tokens and quota errors for cross_review_quota. */
    private readonly usage?: GeminiUsageTracker,
  ) {
    this.keyCache = config.geminiEnvFile
      ? new EnvKeyCache({ file: config.geminiEnvFile, name: KEY_NAME, ttlMs: config.geminiKeyCacheTtlMs, ...keyCacheOverrides })
      : undefined;
  }

  private async apiKey(): Promise<string> {
    let key: string | undefined;
    if (this.keyCache) {
      try {
        key = await this.keyCache.get();
      } catch (e) {
        const msg = (e as Error).message;
        throw new ReviewerError(msg.startsWith(KEY_NAME) ? msg : `Could not read GEMINI_ENV_FILE: ${msg}`);
      }
    } else {
      key = this.parentEnv[KEY_NAME];
      if (!key) {
        throw new ReviewerError(`${KEY_NAME} is not available. Set GEMINI_ENV_FILE to the .env mounted by 1Password Environments.`);
      }
    }
    this.redactor.add(key);
    return key;
  }

  buildArgs(): string[] {
    const args = [
      "--output-format",
      "json",
      "--approval-mode",
      this.config.geminiApprovalMode,
      "--skip-trust", // the CLI runs in an empty scratch dir, so there are no project settings to trust
      "-e",
      "none",
      "--allowed-mcp-server-names",
      NO_MCP_SERVERS,
    ];
    if (this.config.geminiSandbox) args.push("--sandbox");
    if (this.config.geminiModel) args.push("--model", this.config.geminiModel);
    // The full prompt goes on stdin; -p forces headless mode and is appended to it.
    args.push("-p", "Follow the instructions above and reply with the JSON object only.");
    return args;
  }

  private env(key: string): NodeJS.ProcessEnv {
    return withBinDirOnPath(baseChildEnv(this.parentEnv, { [KEY_NAME]: key }), this.config.geminiBin);
  }

  async review(ctx: ReviewContext): Promise<ReviewOutcome> {
    const key = await this.apiKey();
    try {
      return await this.reviewWithKey(ctx, key);
    } catch (e) {
      if (!(e instanceof KeyRejectedError) || !this.keyCache) throw e;
      // The cached key may be stale (rotated in 1Password). Read the file again and
      // retry once, only if it now holds a different key.
      this.keyCache.invalidate();
      const fresh = await this.apiKey();
      if (fresh === key) throw e;
      return this.reviewWithKey(ctx, fresh);
    }
  }

  private async reviewWithKey(ctx: ReviewContext, key: string): Promise<ReviewOutcome> {
    const res = await runProcess({
      bin: this.config.geminiBin,
      args: this.buildArgs(),
      cwd: ctx.workDir,
      env: this.env(key),
      stdin: ctx.prompt,
      timeoutMs: ctx.timeoutMs,
    });

    if (res.timedOut) {
      throw new ReviewerError(`Gemini timed out after ${Math.round(ctx.timeoutMs / 1000)}s`, "timeout");
    }

    // --output-format json prints {response, stats, error?} even on many failures.
    // On API errors the envelope is printed to stderr instead of stdout.
    const envelope = parseEnvelope(res.stdout) ?? parseEnvelope(res.stderr);

    if (res.code !== 0 || envelope?.error) {
      const msg = envelope?.error?.message ?? tail(res.stderr || res.stdout);
      this.usage?.recordError(this.redactor.redact(msg));
      if (/api key/i.test(msg)) {
        throw new KeyRejectedError(`Gemini rejected the API key: ${msg} Check GEMINI_API_KEY in the 1Password Environment.`);
      }
      throw new ReviewerError(`Gemini exited with code ${res.code ?? res.signal}: ${msg}`);
    }
    if (typeof envelope?.response !== "string") {
      throw new ReviewerError(`Gemini returned unexpected output: ${tail(res.stdout || res.stderr, 4)}`);
    }

    this.usage?.recordSuccess(envelope.stats, this.config.geminiModel ?? null);

    try {
      return { output: parseModelOutput(envelope.response), model: this.config.geminiModel ?? modelFromStats(envelope.stats) };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Gemini: ${e.message}`);
      throw e;
    }
  }

  async status(): Promise<{ ok: boolean; detail: string }> {
    const problems: string[] = [];
    try {
      await this.apiKey();
    } catch (e) {
      problems.push((e as Error).message);
    }
    try {
      const res = await runProcess({
        bin: this.config.geminiBin,
        args: ["--version"],
        cwd: process.cwd(),
        env: withBinDirOnPath(baseChildEnv(this.parentEnv), this.config.geminiBin),
        timeoutMs: 15_000,
      });
      if (res.code !== 0) problems.push(`gemini --version failed: ${tail(res.stderr, 3)}`);
      else if (problems.length === 0) return { ok: true, detail: `gemini ${res.stdout.trim()}, ${KEY_NAME} found` };
    } catch (e) {
      problems.push((e as Error).message);
    }
    return { ok: false, detail: problems.join(" ") };
  }
}

class KeyRejectedError extends ReviewerError {}

interface Envelope {
  response?: unknown;
  stats?: unknown;
  error?: { message?: string; code?: number | string };
}

/**
 * The envelope is the whole of stdout on success. On errors it is the last
 * top-level JSON object on stderr, after a stack trace, so try each line that
 * opens an object, last first.
 */
function parseEnvelope(text: string): Envelope | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.startsWith("{")) continue;
    try {
      const v: unknown = JSON.parse(lines.slice(i).join("\n"));
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Envelope;
    } catch {
      // keep looking further up
    }
  }
  return undefined;
}

function modelFromStats(stats: unknown): string | null {
  const models = (stats as { models?: Record<string, unknown> } | undefined)?.models;
  if (models && typeof models === "object") {
    const names = Object.keys(models);
    if (names.length > 0) return names.join(", ");
  }
  return null;
}
