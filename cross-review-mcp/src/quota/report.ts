import os from "node:os";
import type { Config } from "../config.js";
import { baseChildEnv, withBinDirOnPath } from "../runner.js";
import { callAppServer, parseRateLimits, type CodexQuota } from "./codexLimits.js";
import type { GeminiUsageSnapshot, GeminiUsageTracker } from "./geminiUsage.js";

export interface Unavailable {
  available: false;
  reason: string;
}

export interface GeminiQuota {
  /** Always false: no API returns remaining Gemini quota for an AI Studio key. */
  remainingKnown: false;
  remaining: null;
  reason: string;
  dashboards: { rateLimits: string; usage: string; projects: string };
  dailyResetNote: string;
  /** What this server itself sent since it started. */
  localUsage: GeminiUsageSnapshot;
}

export interface QuotaReport {
  checkedAt: string;
  codex: CodexQuota | Unavailable;
  gemini: GeminiQuota;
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
