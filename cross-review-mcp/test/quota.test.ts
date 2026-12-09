import { describe, expect, it } from "vitest";
import { parseRateLimits, windowLabel } from "../src/quota/codexLimits.js";
import { GeminiUsageTracker, isQuotaError, pacificDate, usageFromStats } from "../src/quota/geminiUsage.js";

describe("parseRateLimits", () => {
  it("normalizes the single-snapshot shape", () => {
    const out = parseRateLimits({
      rateLimits: { primary: { usedPercent: 25, windowDurationMins: 15, resetsAt: 1730947200 }, secondary: null },
    });
    expect(out.limits).toHaveLength(1);
    expect(out.limits[0]!.primary).toEqual({
      usedPercent: 25,
      remainingPercent: 75,
      windowMinutes: 15,
      window: "15m",
      resetsAt: "2024-11-07T02:40:00.000Z",
    });
    expect(out.limits[0]!.secondary).toBeNull();
    expect(out.credits).toBeNull();
    expect(out.planType).toBeNull();
  });

  it("prefers per-limit snapshots and finds credits in them", () => {
    const out = parseRateLimits({
      rateLimits: { limitId: "codex", primary: { usedPercent: 1 } },
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 1 }, credits: { hasCredits: false, unlimited: false, balance: 0 }, planType: "pro" },
        codex_other: { limitName: "Other", primary: { usedPercent: 120 } },
      },
    });
    expect(out.limits.map((l) => l.limitId)).toEqual(["codex", "codex_other"]);
    expect(out.limits[1]!.primary!.remainingPercent).toBe(0);
    expect(out.credits).toEqual({ hasCredits: false, unlimited: false, balance: "0" });
    expect(out.planType).toBe("pro");
  });

  it("returns nothing for empty or odd results", () => {
    expect(parseRateLimits(undefined).limits).toEqual([]);
    expect(parseRateLimits({ rateLimits: "x" }).limits).toEqual([]);
  });

  it("labels windows", () => {
    expect(windowLabel(300)).toBe("5h");
    expect(windowLabel(10080)).toBe("7d");
    expect(windowLabel(null)).toBeNull();
  });
});

describe("GeminiUsageTracker", () => {
  it("counts per Pacific day and resets at Pacific midnight", () => {
    let now = new Date("2026-12-09T07:00:00Z"); // 2026-12-08 23:00 PST
    const t = new GeminiUsageTracker(() => now);
    t.recordSuccess({ models: { "gemini-2.5-pro": { api: { totalRequests: 2 }, tokens: { total: 1000 } } } }, null);
    expect(t.snapshot()).toMatchObject({ todayPacific: "2026-12-08", requestsToday: 2, tokensToday: 1000 });

    now = new Date("2026-12-09T08:30:00Z"); // 00:30 PST next day
    t.recordSuccess({}, "gemini-flash");
    const s = t.snapshot();
    expect(s).toMatchObject({ todayPacific: "2026-12-09", requestsToday: 1, tokensToday: 0, requestsSinceStart: 3, tokensSinceStart: 1000 });
    expect(Object.keys(s.byModelToday)).toEqual(["gemini-flash"]);
  });

  it("keeps only quota errors", () => {
    const t = new GeminiUsageTracker();
    t.recordError("Command failed: bad request");
    expect(t.snapshot().lastRateLimit).toBeNull();
    t.recordError("[429 Too Many Requests] RESOURCE_EXHAUSTED: Quota exceeded for metric generate_content_free_tier_requests");
    expect(t.snapshot().lastRateLimit!.message).toContain("Quota exceeded");
  });

  it("helpers", () => {
    expect(isQuotaError("RESOURCE_EXHAUSTED")).toBe(true);
    expect(pacificDate(new Date("2026-07-01T06:59:00Z"))).toBe("2026-06-30");
    expect(usageFromStats(undefined, null)).toEqual([{ model: "unknown", requests: 1, tokens: 0 }]);
  });
});
