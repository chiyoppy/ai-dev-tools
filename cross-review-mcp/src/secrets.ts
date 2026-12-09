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
 * Reads a dotenv file. 1Password Environments mounts the file as a named pipe that
 * 1Password serves on each read, so the value is never stored on disk; a read can
 * stall when 1Password is locked, hence the timeout.
 *
 * Uses dotenv.parse only: dotenv.config() may print to stdout, which would corrupt
 * the MCP stdio stream.
 */
export async function readEnvFile(file: string, timeoutMs = 10_000): Promise<Record<string, string>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out reading env file after ${timeoutMs}ms (is 1Password unlocked?)`)),
      timeoutMs,
    );
  });
  try {
    const text = await Promise.race([fs.readFile(file, "utf8"), timeout]);
    return dotenv.parse(text);
  } finally {
    clearTimeout(timer);
  }
}
