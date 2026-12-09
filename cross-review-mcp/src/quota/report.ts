import os from "node:os";
import type { Config } from "../config.js";
import { tail } from "../reviewers/types.js";
import { baseChildEnv, runProcess, withBinDirOnPath } from "../runner.js";
import { callAppServer, parseRateLimits, type CodexQuota } from "./codexLimits.js";
import type { GeminiUsageSnapshot, GeminiUsageTracker } from "./geminiUsage.js";

export interface Unavailable {
  available: false;
  reason: string;
}

export interface GeminiQuota {
  backend: "gemini-cli";
  /** Always false: no API returns remaining Gemini quota for an AI Studio key. */
  remainingKnown: false;
  remaining: null;
  reason: string;
  dashboards: { rateLimits: string; usage: string; projects: string };
  dailyResetNote: string;
  /** What this server itself sent since it started. */
  localUsage: GeminiUsageSnapshot;
}

/**
 * Gemini through the Antigravity CLI: the subscription's quota as `agy usage` reports it.
 * Gemini models share one bucket pair (5-hour and weekly); Claude/GPT models in
 * Antigravity have their own pair, which this server does not use.
 */
export interface AgyQuota {
  backend: "agy";
  available: boolean;
  source: "agy usage --json";
  /** One row per quota limit (model group, remaining, reset), as agy reports them. */
  limits: AgyLimit[];
  /** agy's own table (TSV) of the same data. */
  table: string | null;
  reason: string | null;
  /** What this server itself sent since it started. */
  localUsage: GeminiUsageSnapshot;
}

export interface AgyLimit {
  /** Model group, e.g. "Gemini Models" or "Claude and GPT models". */
  group: string | null;
  /** Bucket id, e.g. "gemini-5h", "gemini-weekly". */
  id: string | null;
  name: string | null;
  /** "5h" or "weekly". */
  window: string | null;
  remainingPercent: number | null;
  /** Absent while the bucket is untouched. */
  resetsAt: string | null;
}

export interface QuotaReport {
  checkedAt: string;
  codex: CodexQuota | Unavailable;
  gemini: GeminiQuota | AgyQuota;
}

export async function readCodexQuota(config: Config, parentEnv: NodeJS.ProcessEnv, clientVersion: string, timeoutMs = 20_000): Promise<CodexQuota | Unavailable> {
  try {
    const [result] = await callAppServer(
      {
        bin: config.codexBin,
        // Read-only and never-approve as defence in depth; no thread is started anyway.
        args: ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "app-server"],
        env: withBinDirOnPath(baseChildEnv(parentEnv), config.codexBin),
        cwd: os.tmpdir(),
        timeoutMs,
        clientVersion,
      },
      [{ method: "account/rateLimits/read" }],
    );
    const parsed = parseRateLimits(result);
    if (parsed.limits.length === 0 && !parsed.credits) {
      return { available: false, reason: "Codex answered but reported no usage limits (signed in with an API key, or the plan has none)." };
    }
    return { available: true, source: "codex app-server account/rateLimits/read", ...parsed };
  } catch (e) {
    const msg = (e as Error).message;
    const hint = /login|auth|401|unauthori[sz]ed|not signed/i.test(msg) ? " Run `codex login` and sign in with ChatGPT." : "";
    return { available: false, reason: `${msg}${hint}` };
  }
}

export function geminiQuota(usage: GeminiUsageTracker): GeminiQuota {
  return {
    backend: "gemini-cli",
    remainingKnown: false,
    remaining: null,
    reason:
      "The Gemini API has no endpoint or response header that reports remaining quota or a credit balance for an AI Studio API key, and the free tier has no prepaid credit. Per-model limits and usage are shown only in AI Studio.",
    dashboards: {
      rateLimits: "https://aistudio.google.com/rate-limit",
      usage: "https://aistudio.google.com/usage",
      projects: "https://aistudio.google.com/projects",
    },
    dailyResetNote: "Requests-per-day limits reset at midnight Pacific time.",
    localUsage: usage.snapshot(),
  };
}

export async function readAgyQuota(config: Config, parentEnv: NodeJS.ProcessEnv, usage: GeminiUsageTracker, timeoutMs = 30_000): Promise<AgyQuota> {
  const base = { backend: "agy" as const, source: "agy usage --json" as const, localUsage: usage.snapshot() };
  try {
    const res = await runProcess({
      bin: config.agyBin,
      args: ["usage", "--json"],
      cwd: os.tmpdir(),
      env: withBinDirOnPath(baseChildEnv(parentEnv), config.agyBin),
      timeoutMs,
    });
    if (res.timedOut) return { ...base, available: false, limits: [], table: null, reason: "agy usage timed out" };
    if (res.code !== 0) {
      const msg = tail(`${res.stdout}\n${res.stderr}`, 4);
      const hint = /auth|sign.?in|log.?in|credential/i.test(msg) ? " Run `agy` once in a terminal and sign in with your Google account." : "";
      return { ...base, available: false, limits: [], table: null, reason: `agy usage exited with ${res.code ?? res.signal}: ${msg}${hint}` };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(res.stdout);
    } catch {
      return { ...base, available: false, limits: [], table: tail(res.stdout, 40, 4_000), reason: "agy usage did not print JSON" };
    }
    const limits = parseAgyUsage(raw);
    const response = (raw as { response?: unknown }).response;
    const table = typeof response === "string" ? response.trim() : null;
    if (limits.length === 0) return { ...base, available: false, limits, table, reason: "agy usage returned no quota buckets (signed in with an API key?)" };
    return { ...base, available: true, limits, table, reason: null };
  } catch (e) {
    return { ...base, available: false, limits: [], table: null, reason: (e as Error).message };
  }
}

/**
 * Normalizes `agy usage --json` (agy 1.5.x):
 * { command: { name: "usage", data: { groups: [ { name, description, buckets: [
 *   { id, name?, window, remaining_fraction, reset_time? } ] } ] } }, response: "<TSV>" }
 * reset_time is left out when a bucket is untouched (100% remaining).
 */
export function parseAgyUsage(raw: unknown): AgyLimit[] {
  const groups = (raw as { command?: { data?: { groups?: unknown } } } | undefined)?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const out: AgyLimit[] = [];
  for (const g of groups) {
    const group = (g ?? {}) as { name?: unknown; buckets?: unknown };
    if (!Array.isArray(group.buckets)) continue;
    for (const b of group.buckets) {
      const bucket = (b ?? {}) as Record<string, unknown>;
      const fraction = typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction) ? bucket.remaining_fraction : null;
      out.push({
        group: str(group.name),
        id: str(bucket.id),
        name: str(bucket.name),
        window: str(bucket.window),
        remainingPercent: fraction === null ? null : Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 10,
        resetsAt: str(bucket.reset_time),
      });
    }
  }
  return out;
}

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}
