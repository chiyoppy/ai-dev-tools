import { spawn } from "node:child_process";

/**
 * Reads the ChatGPT plan's Codex usage limits through `codex app-server`, the
 * JSON-RPC interface the Codex IDE extension uses. Codex itself handles the
 * ChatGPT sign-in; this server never reads ~/.codex/auth.json or any token.
 *
 * Protocol: JSON-RPC 2.0 without the "jsonrpc" field, one JSON object per line
 * over stdio. Handshake is `initialize` → `initialized`, then
 * `account/rateLimits/read`.
 */

export interface CodexWindow {
  /** Percent of the window already used (0–100). */
  usedPercent: number | null;
  /** 100 - usedPercent. */
  remainingPercent: number | null;
  windowMinutes: number | null;
  /** Human label such as "5h" or "7d". */
  window: string | null;
  /** ISO 8601 time the window resets. */
  resetsAt: string | null;
}

export interface CodexLimit {
  limitId: string | null;
  limitName: string | null;
  primary: CodexWindow | null;
  secondary: CodexWindow | null;
}

export interface CodexCredits {
  hasCredits: boolean | null;
  unlimited: boolean | null;
  /** As reported by Codex (a string or number); null when not reported. */
  balance: string | null;
}

export interface CodexQuota {
  available: true;
  source: string;
  planType: string | null;
  limits: CodexLimit[];
  credits: CodexCredits | null;
}

export class CodexQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexQuotaError";
  }
}

export interface AppServerOptions {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs: number;
  clientVersion: string;
}

type Msg = { id?: number | string; method?: string; result?: unknown; error?: { message?: string; code?: number } };

/** Sends the handshake and the requests in order; resolves with each request's result. */
export function callAppServer(opts: AppServerOptions, requests: { method: string; params?: unknown }[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stderr = "";
    let buf = "";
    let settled = false;
    const results: unknown[] = [];
    let next = 0; // index into requests of the one awaiting a reply; -1 = initialize

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        if (child.pid) process.kill(process.platform !== "win32" ? -child.pid : child.pid, "SIGTERM");
      } catch {
        // already gone
      }
      if (err) reject(err);
      else resolve(results);
    };

    const timer = setTimeout(
      () => finish(new CodexQuotaError(`codex app-server did not answer within ${Math.round(opts.timeoutMs / 1000)}s`)),
      opts.timeoutMs,
    );

    const send = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    const sendRequest = (i: number) => {
      const r = requests[i]!;
      send(r.params === undefined ? { id: i + 1, method: r.method } : { id: i + 1, method: r.method, params: r.params });
    };

    child.on("error", (e: NodeJS.ErrnoException) => {
      finish(
        new CodexQuotaError(
          e.code === "ENOENT" ? `Command not found: ${opts.bin}. Set CODEX_BIN to its absolute path.` : `Failed to start ${opts.bin}: ${e.message}`,
        ),
      );
    });
    child.stdin.on("error", () => {
      // EPIPE if it exits early; the close handler reports it.
    });
    child.stderr.on("data", (b: Buffer) => {
      if (stderr.length < 20_000) stderr += b.toString("utf8");
    });
    child.on("close", (code) => {
      finish(new CodexQuotaError(`codex app-server exited (code ${code}) before answering. ${stderr.trim().split("\n").slice(-3).join(" ")}`));
    });

    child.stdout.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Msg;
        try {
          msg = JSON.parse(line) as Msg;
        } catch {
          continue; // not protocol output
        }
        if (msg.id === undefined || msg.method !== undefined) continue; // notification or server request
        if (msg.error) {
          const what = msg.id === 0 ? "initialize" : (requests[Number(msg.id) - 1]?.method ?? String(msg.id));
          finish(new CodexQuotaError(`codex app-server ${what} failed: ${msg.error.message ?? JSON.stringify(msg.error)}`));
          return;
        }
        if (msg.id === 0) {
          send({ method: "initialized" });
          if (requests.length === 0) return finish(null);
          sendRequest(0);
          continue;
        }
        if (Number(msg.id) === next + 1) {
          results.push(msg.result);
          next++;
          if (next >= requests.length) return finish(null);
          sendRequest(next);
        }
      }
    });

    send({
      id: 0,
      method: "initialize",
      params: { clientInfo: { name: "cross_review_mcp", title: "cross-review MCP", version: opts.clientVersion } },
    });
  });
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

export function windowLabel(mins: number | null): string | null {
  if (mins === null) return null;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function parseWindow(v: unknown): CodexWindow | null {
  if (!v || typeof v !== "object") return null;
  const w = v as Record<string, unknown>;
  const used = num(w.usedPercent ?? w.used_percent);
  const mins = num(w.windowDurationMins ?? w.window_minutes);
  const resets = num(w.resetsAt ?? w.resets_at);
  return {
    usedPercent: used,
    remainingPercent: used === null ? null : Math.max(0, Math.round((100 - used) * 10) / 10),
    windowMinutes: mins,
    window: windowLabel(mins),
    // Seconds since the epoch; tolerate milliseconds too.
    resetsAt: resets === null ? null : new Date(resets > 1e12 ? resets : resets * 1000).toISOString(),
  };
}

function parseSnapshot(v: unknown, fallbackId: string | null): CodexLimit | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Record<string, unknown>;
  return {
    limitId: str(s.limitId) ?? fallbackId,
    limitName: str(s.limitName),
    primary: parseWindow(s.primary),
    secondary: parseWindow(s.secondary),
  };
}

function parseCredits(v: unknown): CodexCredits | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  const balance = c.balance;
  return {
    hasCredits: bool(c.hasCredits),
    unlimited: bool(c.unlimited),
    balance: typeof balance === "number" ? String(balance) : str(balance),
  };
}

/** Normalizes the `account/rateLimits/read` result. Unknown fields are ignored. */
export function parseRateLimits(result: unknown): Omit<CodexQuota, "available" | "source"> {
  const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const main = (r.rateLimits && typeof r.rateLimits === "object" ? r.rateLimits : {}) as Record<string, unknown>;

  const limits: CodexLimit[] = [];
  const byId = r.rateLimitsByLimitId;
  if (byId && typeof byId === "object") {
    for (const [id, snap] of Object.entries(byId as Record<string, unknown>)) {
      const l = parseSnapshot(snap, id);
      if (l) limits.push(l);
    }
  }
  if (limits.length === 0) {
    const l = parseSnapshot(main, null);
    if (l && (l.primary || l.secondary)) limits.push(l);
  }

  let credits = parseCredits(main.credits);
  let planType = str(main.planType);
  if (byId && typeof byId === "object") {
    for (const snap of Object.values(byId as Record<string, unknown>)) {
      const s = (snap ?? {}) as Record<string, unknown>;
      credits ??= parseCredits(s.credits);
      planType ??= str(s.planType);
    }
  }
  return { planType, limits, credits };
}
