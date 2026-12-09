/**
 * Gemini API keys from AI Studio have no endpoint that returns remaining quota
 * or a credit balance, and the API sends no rate-limit headers. So this server
 * can only report what it has seen itself: requests and tokens it sent through
 * Gemini CLI, and the last quota error (HTTP 429 / RESOURCE_EXHAUSTED).
 *
 * Counts are kept in memory and reset when the MCP server restarts. "Today"
 * follows the Gemini API's daily reset, midnight Pacific time.
 */

export interface GeminiRateLimitEvent {
  at: string;
  message: string;
}

export interface GeminiUsageSnapshot {
  since: string;
  /** Pacific-time date that the "today" counters belong to. */
  todayPacific: string;
  requestsToday: number;
  tokensToday: number;
  requestsSinceStart: number;
  tokensSinceStart: number;
  byModelToday: Record<string, { requests: number; tokens: number }>;
  lastRateLimit: GeminiRateLimitEvent | null;
}

const QUOTA_RE = /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit/i;

export function isQuotaError(message: string): boolean {
  return QUOTA_RE.test(message);
}

export function pacificDate(d: Date): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Reads per-model request and token counts from Gemini CLI's `stats` object.
 * Shape (CLI 0.x): { models: { "<name>": { api: { totalRequests }, tokens: { total } } } }.
 * Unknown shapes count as one request with unknown tokens.
 */
export function usageFromStats(stats: unknown, fallbackModel: string | null): { model: string; requests: number; tokens: number }[] {
  const models = (stats as { models?: unknown } | undefined)?.models;
  const out: { model: string; requests: number; tokens: number }[] = [];
  if (models && typeof models === "object") {
    for (const [name, m] of Object.entries(models as Record<string, unknown>)) {
      const mm = (m ?? {}) as { api?: { totalRequests?: unknown }; tokens?: { total?: unknown } };
      out.push({ model: name, requests: num(mm.api?.totalRequests) || 1, tokens: num(mm.tokens?.total) });
    }
  }
  if (out.length === 0) {
    const flat = (stats ?? {}) as { totalTokens?: unknown };
    out.push({ model: fallbackModel ?? "unknown", requests: 1, tokens: num(flat.totalTokens) });
  }
  return out;
}

export class GeminiUsageTracker {
  private readonly since: Date;
  private day: string;
  private requestsToday = 0;
  private tokensToday = 0;
  private requestsTotal = 0;
  private tokensTotal = 0;
  private byModel: Record<string, { requests: number; tokens: number }> = {};
  private lastRateLimit: GeminiRateLimitEvent | null = null;

  constructor(private readonly now: () => Date = () => new Date()) {
    this.since = now();
    this.day = pacificDate(this.since);
  }

  private roll(): void {
    const d = pacificDate(this.now());
    if (d !== this.day) {
      this.day = d;
      this.requestsToday = 0;
      this.tokensToday = 0;
      this.byModel = {};
    }
  }

  recordSuccess(stats: unknown, fallbackModel: string | null): void {
    this.roll();
    for (const u of usageFromStats(stats, fallbackModel)) {
      this.requestsToday += u.requests;
      this.tokensToday += u.tokens;
      this.requestsTotal += u.requests;
      this.tokensTotal += u.tokens;
      const m = (this.byModel[u.model] ??= { requests: 0, tokens: 0 });
      m.requests += u.requests;
      m.tokens += u.tokens;
    }
  }

  /** Call with an already-redacted error message. Non-quota errors are ignored. */
  recordError(message: string): void {
    if (!isQuotaError(message)) return;
    this.lastRateLimit = { at: this.now().toISOString(), message: message.slice(0, 500) };
  }

  snapshot(): GeminiUsageSnapshot {
    this.roll();
    return {
      since: this.since.toISOString(),
      todayPacific: this.day,
      requestsToday: this.requestsToday,
      tokensToday: this.tokensToday,
      requestsSinceStart: this.requestsTotal,
      tokensSinceStart: this.tokensTotal,
      byModelToday: structuredClone(this.byModel),
      lastRateLimit: this.lastRateLimit,
    };
  }
}
