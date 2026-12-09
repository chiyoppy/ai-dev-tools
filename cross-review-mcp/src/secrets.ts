import fsCb, { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import dotenv from "dotenv";

const REDACTED = "[REDACTED]";

/**
 * High-confidence shapes of credentials. Applied to file contents before they are
 * sent to a reviewer, and to everything the server returns or logs.
 */
const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{35}/g, // Google API key (Gemini)
  /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // OpenAI
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bops_[A-Za-z0-9_-]{40,}/g, // 1Password service account token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT (e.g. OAuth id/access tokens)
];

export function redactSecretPatterns(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/**
 * Removes known secret values (exact match) and secret-shaped strings from text.
 * Every string that leaves the server (tool results, stderr logs) goes through this.
 */
export class Redactor {
  private readonly values = new Set<string>();

  add(value: string | undefined): void {
    // Very short values would redact ordinary words; real keys are long.
    if (value && value.length >= 8) this.values.add(value);
  }

  addFromEnv(env: NodeJS.ProcessEnv): void {
    for (const [k, v] of Object.entries(env)) {
      if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i.test(k)) this.add(v);
    }
  }

  redact(text: string): string {
    let out = text;
    // Longest first, so a value that contains another is fully removed.
    const sorted = [...this.values].sort((a, b) => b.length - a.length);
    for (const v of sorted) out = out.split(v).join(REDACTED);
    return redactSecretPatterns(out);
  }

  /** Deep-redacts every string in a JSON-compatible value. */
  redactDeep<T>(value: T): T {
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.redactDeep(v)) as T;
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.redactDeep(v);
      return out as T;
    }
    return value;
  }
}

/**
 * Reads a dotenv file. 1Password Environments mounts the file as a named pipe (FIFO)
 * that 1Password serves on each open, so the value is never stored on disk.
 *
 * - A FIFO read blocks until 1Password opens the writing end, and stalls when 1Password
 *   is locked, hence the timeout. On timeout the blocked open is released by briefly
 *   opening the writing end ourselves (non-blocking, nothing written), so the read ends
 *   with EOF instead of holding a libuv worker thread and the pipe forever.
 * - Two readers open on the same FIFO at once split one payload between them, so one
 *   of them can get a partial or empty file. Callers must not read concurrently; use
 *   EnvKeyCache (src/keyCache.ts), which serializes reads.
 *
 * Uses dotenv.parse only: dotenv.config() may print to stdout, which would corrupt
 * the MCP stdio stream.
 */
export async function readEnvFile(file: string, timeoutMs = 10_000): Promise<Record<string, string>> {
  const st = await fs.stat(file); // stat never blocks, even on a FIFO
  const fifo = st.isFIFO();
  if (!fifo && !st.isFile()) throw new EnvFileError("is neither a regular file nor a named pipe", false);

  const read = readWhole(file);
  read.catch(() => {}); // still settles after a timeout; nobody is waiting then
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (fifo) releaseBlockedFifoReader(file);
      reject(new EnvFileError(`Timed out reading env file after ${timeoutMs}ms (is 1Password unlocked?)`, false, "timeout"));
    }, timeoutMs);
  });
  try {
    return dotenv.parse(await Promise.race([read, timeout]));
  } finally {
    clearTimeout(timer);
  }
}

export class EnvFileError extends Error {
  constructor(
    message: string,
    /** True when reading again soon may succeed (e.g. an empty or cut-off FIFO payload). */
    readonly retryable: boolean,
    readonly kind: "timeout" | "error" = "error",
  ) {
    super(message);
    this.name = "EnvFileError";
  }
}

async function readWhole(file: string): Promise<string> {
  const fh = await fs.open(file, "r");
  try {
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/**
 * Unblocks our own reader stuck in open(2) on a FIFO with no writer: opening the
 * writing end with O_NONBLOCK succeeds only while a reader is waiting, and closing it
 * at once gives that reader EOF. Errors (ENXIO: no reader left) are expected and ignored.
 */
function releaseBlockedFifoReader(file: string): void {
  fsCb.open(file, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK, (err, fd) => {
    if (!err) fsCb.close(fd, () => {});
  });
}
