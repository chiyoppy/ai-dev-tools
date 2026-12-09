import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EnvFileError, readEnvFile } from "./secrets.js";

export interface EnvKeyCacheOptions {
  /** The dotenv file (on macOS with 1Password Environments, a named pipe). */
  file: string;
  /** Variable to read, e.g. GEMINI_API_KEY. */
  name: string;
  /** How long a value read from the file is reused. 0 reads on every call (still serialized). */
  ttlMs: number;
  /** Per-read timeout. */
  readTimeoutMs?: number;
  /** Total reads per get() when a read comes back empty or cut off. */
  attempts?: number;
  /** Wait before retry n (last entry repeats). */
  backoffMs?: number[];
  /**
   * Directory for the cross-process lock, so two server processes (e.g. two Claude
   * sessions) never open the pipe at the same time. Default ~/.cache/cross-review-mcp.
   */
  lockDir?: string;
  now?: () => number;
}

/**
 * Reads one secret from a dotenv file with:
 *  - single flight: concurrent callers in this process share one read;
 *  - a cross-process lock around each read (best effort: if the lock cannot be taken
 *    in time, the read goes ahead without it);
 *  - an in-memory cache for ttlMs, dropped by invalidate() (e.g. when the API rejects
 *    the key, so a rotated key is picked up at once);
 *  - retries when a read returns no value, which is what a reader sees when another
 *    process took the pipe's payload.
 *
 * The value is never logged or put in an error message.
 */
export class EnvKeyCache {
  private cached: { value: string; at: number } | undefined;
  private inflight: Promise<string> | undefined;
  private readonly now: () => number;
  private readonly readTimeoutMs: number;
  private readonly attempts: number;
  private readonly backoffMs: number[];
  private readonly lockPath: string;
  /** Number of reads of the file, for tests and diagnostics. */
  reads = 0;

  constructor(private readonly opts: EnvKeyCacheOptions) {
    this.now = opts.now ?? Date.now;
    this.readTimeoutMs = opts.readTimeoutMs ?? 10_000;
    this.attempts = Math.max(1, opts.attempts ?? 3);
    this.backoffMs = opts.backoffMs?.length ? opts.backoffMs : [200, 600];
    const lockDir = opts.lockDir ?? path.join(os.homedir(), ".cache", "cross-review-mcp");
    const id = createHash("sha256").update(opts.file).digest("hex").slice(0, 16);
    this.lockPath = path.join(lockDir, `envfile-${id}.lock`);
  }

  /** True when the next get() will be served from memory. */
  get isCached(): boolean {
    return this.cached !== undefined && this.now() - this.cached.at < this.opts.ttlMs;
  }

  async get(): Promise<string> {
    if (this.cached && this.isCached) return this.cached.value;
    this.inflight ??= this.load().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  private async load(): Promise<string> {
    let last: Error | undefined;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs[Math.min(attempt - 1, this.backoffMs.length - 1)]!);
      try {
        const value = await this.readOnce();
        this.cached = { value, at: this.now() };
        return value;
      } catch (e) {
        last = e as Error;
        if (!(e instanceof EnvFileError && e.retryable)) break;
      }
    }
    throw last ?? new Error("unreachable");
  }

  private async readOnce(): Promise<string> {
    const release = await acquireLock(this.lockPath, this.readTimeoutMs);
    try {
      this.reads++;
      let vars: Record<string, string>;
      try {
        vars = await readEnvFile(this.opts.file, this.readTimeoutMs);
      } catch (e) {
        if (e instanceof EnvFileError) throw e;
        const code = (e as NodeJS.ErrnoException).code;
        // EAGAIN/EINTR/EIO: transient pipe trouble. ENOENT/EACCES and the like are not.
        const retryable = code === "EAGAIN" || code === "EINTR" || code === "EIO";
        throw new EnvFileError((e as Error).message, retryable);
      }
      const value = vars[this.opts.name]?.trim();
      if (!value) {
        // Missing in a file that has other variables is a setup problem; an empty
        // payload is what a reader gets when another reader took the data.
        const empty = Object.keys(vars).length === 0;
        throw new EnvFileError(`${this.opts.name} is not set in GEMINI_ENV_FILE`, empty);
      }
      return value;
    } finally {
      await release();
    }
  }
}

/**
 * mkdir-based lock (atomic on every filesystem we care about). A lock older than
 * staleMs is from a process that died mid-read and is taken over. Gives up after
 * waitMs and proceeds unlocked rather than failing the review.
 */
async function acquireLock(lockPath: string, readTimeoutMs: number): Promise<() => Promise<void>> {
  const staleMs = readTimeoutMs * 2 + 5_000;
  const deadline = Date.now() + readTimeoutMs + 5_000;
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    return async () => {};
  }
  for (;;) {
    try {
      await fs.mkdir(lockPath);
      return async () => {
        await fs.rm(lockPath, { recursive: true, force: true }).catch(() => {});
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return async () => {};
    }
    try {
      const st = await fs.stat(lockPath);
      if (Date.now() - st.mtimeMs > staleMs) {
        await fs.rm(lockPath, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // released between mkdir and stat
    }
    if (Date.now() > deadline) return async () => {};
    await sleep(25 + Math.random() * 50);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
