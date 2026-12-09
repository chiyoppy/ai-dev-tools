import fs from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { runCrossReview, type Deps } from "./orchestrator.js";
import { resolveRoots } from "./pathGuard.js";
import { REVIEW_KINDS } from "./prompt.js";
import { GeminiUsageTracker } from "./quota/geminiUsage.js";
import { geminiQuota, readAgyQuota, readCodexQuota, type QuotaReport } from "./quota/report.js";
import { AgyReviewer } from "./reviewers/agy.js";
import { CodexReviewer } from "./reviewers/codex.js";
import { GeminiReviewer } from "./reviewers/gemini.js";
import type { Reviewer } from "./reviewers/types.js";
import { CrossReviewOutputShape, REVIEWERS } from "./schema.js";
import { Redactor } from "./secrets.js";

export const VERSION = "0.1.0";

export interface ServerOptions {
  config: Config;
  env?: NodeJS.ProcessEnv;
  /** Override reviewers (tests). */
  reviewers?: Reviewer[];
}

export async function createServer(opts: ServerOptions): Promise<{ server: McpServer; deps: Deps }> {
  const env = opts.env ?? process.env;
  const redactor = new Redactor();
  redactor.addFromEnv(env);

  // stdout carries the MCP protocol; logs go to stderr, always redacted.
  const log = (msg: string) => process.stderr.write(`[cross-review] ${redactor.redact(msg)}\n`);

  const roots = await resolveRoots(opts.config.allowedRoots);
  if (roots.length === 0) {
    log("WARNING: no allowed directories. Set CROSS_REVIEW_ALLOWED_ROOTS; every path will be refused.");
  }

  const extraDenied: string[] = [];
  if (opts.config.geminiEnvFile) {
    extraDenied.push(await fs.realpath(opts.config.geminiEnvFile).catch(() => opts.config.geminiEnvFile!));
  }

  const geminiUsage = new GeminiUsageTracker();
  const gemini: Reviewer =
    opts.config.geminiBackend === "agy"
      ? new AgyReviewer(opts.config, redactor, env, geminiUsage)
      : new GeminiReviewer(opts.config, redactor, env, {}, geminiUsage);
  const reviewers = opts.reviewers ?? [new CodexReviewer(opts.config, env), gemini];
  log(`Gemini backend: ${opts.config.geminiBackend}`);
  const deps: Deps = { config: opts.config, roots, reviewers, redactor, extraDenied, log };

  const server = new McpServer({ name: "cross-review", version: VERSION });

  const reviewersParam = z
    .array(z.enum(REVIEWERS))
    .min(1)
    .optional()
    .describe('Which reviewers to ask. Default: both ["codex", "gemini"].');
  const timeoutParam = z
    .number()
    .int()
    .min(10)
    .max(1800)
    .optional()
    .describe("Per-reviewer timeout in seconds. Default from server config (300).");
  const pathsParam = z
    .array(z.string())
    .max(200)
    .describe("Absolute paths of files or directories to review. Must be inside the allowed directories; secrets such as .env and ~/.ssh are always refused.");

  const run = async (req: Parameters<typeof runCrossReview>[0]) => {
    try {
      const out = await runCrossReview(req, deps);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        structuredContent: out,
      };
    } catch (e) {
      const message = redactor.redact(e instanceof Error ? e.message : String(e));
      log(`request failed: ${message}`);
      return { content: [{ type: "text" as const, text: message }], isError: true };
    }
  };

  server.registerTool(
    "cross_review",
    {
      title: "Cross-review code with Codex and Gemini",
      description:
        "Ask Codex (OpenAI) and Gemini (Google) to review the same code in parallel. Both run read-only and return findings in one shared schema (severity, file, line, title, message, suggestion), plus a comparison of where they agree and differ. If one reviewer fails or times out, the other's result is still returned and the failed one has status and error set.",
      inputSchema: {
        paths: pathsParam,
        kind: z
          .enum(REVIEW_KINDS)
          .optional()
          .describe('What is under review: "code" (default), "design" (a design document) or "test_plan" (a verification plan). Each has its own review criteria.'),
        instructions: z
          .string()
          .max(10_000)
          .optional()
          .describe(
            "Context and focus for the reviewers: what the product is and who uses it, what is out of scope, decisions and accepted risks, and for a follow-up round the earlier findings and what was changed for each.",
          ),
        diff: z.string().max(500_000).optional().describe("Optional unified diff; the review then focuses on these changes."),
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run({
        mode: "review",
        kind: args.kind,
        paths: args.paths,
        instructions: args.instructions,
        diff: args.diff,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }),
  );

  server.registerTool(
    "cross_check",
    {
      title: "Have Codex and Gemini verify an analysis",
      description:
        "Give Codex and Gemini your own analysis (a review, a bug diagnosis, a proposed fix) together with the code, and get independent verdicts. Findings list what they think is wrong or missing in the analysis, in the same schema as cross_review.",
      inputSchema: {
        claim: z.string().min(1).max(50_000).describe("The analysis or conclusion to verify."),
        paths: pathsParam,
        question: z.string().max(10_000).optional().describe("Optional specific question for the reviewers."),
        diff: z.string().max(500_000).optional(),
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run({
        mode: "cross_check",
        paths: args.paths,
        claim: args.claim,
        instructions: args.question,
        diff: args.diff,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }),
  );

  server.registerTool(
    "cross_review_status",
    {
      title: "Check Codex and Gemini setup",
      description:
        "Checks that both CLIs are installed and signed in (Codex via ChatGPT; Gemini via the Antigravity CLI `agy` signed in with Google, or, with GEMINI_BACKEND=gemini-cli, Gemini CLI with the key from the 1Password-mounted .env) and lists the allowed directories and the Gemini backend. Never returns key or token values.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const checks = await Promise.allSettled(reviewers.map((r) => r.status()));
      const status = {
        version: VERSION,
        geminiBackend: opts.config.geminiBackend,
        allowedRoots: roots,
        reviewers: Object.fromEntries(
          reviewers.map((r, i) => {
            const c = checks[i]!;
            return [r.name, c.status === "fulfilled" ? c.value : { ok: false, detail: String(c.reason) }];
          }),
        ),
      };
      return { content: [{ type: "text" as const, text: redactor.redact(JSON.stringify(status, null, 2)) }] };
    },
  );

  server.registerTool(
    "cross_review_quota",
    {
      title: "Show remaining Codex and Gemini usage",
      description:
        "Shows how much Codex and Gemini usage is left. Codex: the ChatGPT plan's usage windows (e.g. 5-hour and weekly) with percent used/remaining, reset times, and the credit balance when Codex reports one, read through `codex app-server`. Gemini via agy (default): the Google AI Pro/Ultra quota rows from `agy usage --json` (model group, remaining, reset time). Gemini via an AI Studio API key (GEMINI_BACKEND=gemini-cli): there is no API for remaining quota, so remaining is unknown and links to the AI Studio pages are returned. Both Gemini modes also return the requests and tokens this server sent today (Pacific time) and since it started, and the last quota error seen. Never returns key or token values.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const report: QuotaReport = {
        checkedAt: new Date().toISOString(),
        codex: await readCodexQuota(opts.config, env, VERSION),
        gemini:
          opts.config.geminiBackend === "agy" ? await readAgyQuota(opts.config, env, geminiUsage) : geminiQuota(geminiUsage),
      };
      const safe = redactor.redactDeep(report);
      return { content: [{ type: "text" as const, text: JSON.stringify(safe, null, 2) }] };
    },
  );

  return { server, deps };
}
