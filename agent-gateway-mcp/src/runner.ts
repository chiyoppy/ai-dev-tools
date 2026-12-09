import { spawn } from "node:child_process";
import path from "node:path";

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Bytes kept per stream; the rest is dropped. */
  maxOutputBytes?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class SpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpawnError";
  }
}

const KILL_GRACE_MS = 3_000;

function killTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    // Negative pid: the whole process group (the CLI and anything it started).
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

export function runProcess(opts: RunOptions): Promise<RunResult> {
  const max = opts.maxOutputBytes ?? 5_000_000;
  return new Promise((resolve, reject) => {
    opts.signal?.throwIfAborted();
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (b: Buffer) => {
      if (outLen < max) out.push(b);
      outLen += b.length;
    });
    child.stderr.on("data", (b: Buffer) => {
      if (errLen < max) err.push(b);
      errLen += b.length;
    });

    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (killTimer !== undefined) return;
      killTree(child.pid, "SIGTERM");
      killTimer = setTimeout(() => killTree(child.pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", stop, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", stop);
      // The CLI can exit on SIGTERM before its descendants do.
      if (killTimer !== undefined && process.platform !== "win32") killTree(child.pid, "SIGKILL");
    };

    child.on("error", (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts.signal?.aborted) {
        reject(opts.signal.reason);
      } else if (e.code === "ENOENT") {
        reject(new SpawnError(`Command not found: ${opts.bin}. Install it or set its absolute path in the server config.`));
      } else {
        reject(new SpawnError(`Failed to start ${opts.bin}: ${e.message}`));
      }
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts.signal?.aborted) {
        reject(opts.signal.reason);
        return;
      }
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });

    child.stdin.on("error", () => {
      // EPIPE if the CLI exits before reading stdin; the close handler reports the result.
    });
    child.stdin.end(opts.stdin ?? "");
  });
}

/**
 * Builds a minimal environment for a child CLI: only what it needs to find
 * itself and its config, plus explicitly added variables. Nothing else from
 * the MCP server's environment (which may hold other keys) is inherited.
 */
export function baseChildEnv(parent: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "CODEX_HOME", "NO_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) {
    if (parent[k] !== undefined) env[k] = parent[k];
  }
  env.NO_COLOR = "1";
  return { ...env, ...extra };
}

/**
 * Claude Desktop starts MCP servers with a minimal PATH. When a CLI is given by
 * absolute path, put its directory first on PATH so its own shebang
 * (e.g. `#!/usr/bin/env node`) resolves to the runtime installed beside it.
 */
export function withBinDirOnPath(env: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  if (!path.isAbsolute(bin)) return env;
  const dir = path.dirname(bin);
  const current = env.PATH ?? "";
  if (current.split(path.delimiter).includes(dir)) return env;
  return { ...env, PATH: current ? `${dir}${path.delimiter}${current}` : dir };
}
