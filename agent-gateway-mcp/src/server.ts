import fs from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { runCrossReview, type Deps } from "./orchestrator.js";
import { resolveRoots } from "./pathGuard.js";
import { runDelegate } from "./delegate.js";
import { REVIEW_KINDS } from "./prompt.js";
import { PERMISSIONS } from "./adapters/types.js";
import { AGENT_IDS, AgentRegistry, REVIEW_AGENT_IDS } from "./registry.js";
import { CrossReviewOutputShape, REVIEWERS } from "./schema.js";
import { Redactor } from "./secrets.js";

export const VERSION = "0.2.0";

export interface ServerOptions {
  config: Config;
  env?: NodeJS.ProcessEnv;
}

export async function createServer(opts: ServerOptions): Promise<{ server: McpServer; deps: Deps }> {
  const env = opts.env ?? process.env;
  const redactor = new Redactor();
  redactor.addFromEnv(env);

  // stdout carries the MCP protocol; logs go to stderr, always redacted.
  const log = (msg: string) => process.stderr.write(`[agent-gateway] ${redactor.redact(msg)}\n`);

  const roots = await resolveRoots(opts.config.allowedRoots);
  if (roots.length === 0) {
    log("WARNING: no allowed directories. Set AGENT_GATEWAY_ALLOWED_ROOTS; every path will be refused.");
  }

  const writableRoots = await resolveRoots(opts.config.writableRoots);
  const registry = new AgentRegistry(opts.config, env);
  const deniedPaths = [...new Set((await Promise.all(opts.config.deniedPaths.map(async (entry) =>
    [entry, await fs.realpath(entry).catch(() => entry)]))).flat())];
  const deps: Deps = { config: opts.config, roots, registry, deniedPaths, redactor, log };

  const server = new McpServer({ name: "agent-gateway-mcp", version: VERSION });
  const agentsParam = z.array(z.enum(REVIEW_AGENT_IDS)).min(1).max(REVIEW_AGENT_IDS.length).optional()
    .describe("Agent profiles. The defaults are listed by status.");
  const result = (value: Record<string, unknown>) => {
    const safe = redactor.redactDeep(value);
    return { content: [{ type: "text" as const, text: JSON.stringify(safe, null, 2) }], structuredContent: safe };
  };
  const failure = (error: unknown) => {
    const message = redactor.redact(error instanceof Error ? error.message : String(error));
    log(`request failed: ${message}`);
    return { content: [{ type: "text" as const, text: message }], isError: true };
  };

  const reviewersParam = z
    .array(z.enum(REVIEWERS))
    .min(1)
    .max(REVIEWERS.length)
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

  const run = async (req: Parameters<typeof runCrossReview>[0], signal: AbortSignal) => {
    try {
      return result(await runCrossReview(req, deps, signal));
    } catch (error) {
      return failure(error);
    }
  };

  const registerReview = (name: "review" | "cross_review") => server.registerTool(
    name,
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
        agents: agentsParam,
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, { signal }) =>
      run({
        mode: "review",
        kind: args.kind,
        paths: args.paths ?? [],
        instructions: args.instructions,
        diff: args.diff,
        agents: args.agents,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }, signal),
  );

  server.registerTool(
    "cross_check",
    {
      title: "Have Codex and Gemini verify an analysis",
      description:
        "Give Codex and Gemini your own analysis (a review, a bug diagnosis, a proposed fix) together with the code, and get independent verdicts. Findings list what they think is wrong or missing in the analysis, in the same schema as review.",
      inputSchema: {
        claim: z.string().trim().min(1).max(50_000).describe("The analysis or conclusion to verify."),
        paths: pathsParam.optional(),
        question: z.string().max(10_000).optional().describe("Optional specific question for the reviewers."),
        diff: z.string().max(500_000).optional(),
        agents: agentsParam,
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, { signal }) =>
      run({
        mode: "cross_check",
        paths: args.paths ?? [],
        claim: args.claim,
        instructions: args.question,
        diff: args.diff,
        agents: args.agents,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }, signal),
  );

  registerReview("review");
  if (opts.config.legacyTools) registerReview("cross_review");

  server.registerTool(
    "delegate",
    {
      title: "Delegate a bounded task to an external agent",
      description: "Assign a self-contained task to one agent. Read-only is the default. Workspace-write requires a Codex profile, an explicitly allowed checkout and a workspace path. Agent antigravity-opus runs Claude Opus (effort high) through Antigravity, read-only; use it only when the user asks for agy, Antigravity or Opus through agy.",
      inputSchema: {
        task: z.string().trim().min(1).max(50_000),
        agent: z.enum(AGENT_IDS).optional()
          .describe('codex (default; read-only or workspace-write), antigravity (Gemini, read-only) or antigravity-opus (Claude Opus through agy, read-only).'),
        permission: z.enum(PERMISSIONS).optional(),
        workspace: z.string().max(4096).optional(),
        paths: pathsParam.optional(),
        timeoutSec: timeoutParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (req, { signal }) => {
      try {
        return result(await runDelegate(req, deps, writableRoots, signal));
      } catch (error) {
        return failure(error);
      }
    },
  );

  const registerStatus = (name: "status" | "cross_review_status") => server.registerTool(
    name,
    {
      title: "Check agent profiles and CLI setup",
      description: "Lists configured agents, model and effort, supported permissions, sign-in checks and permitted roots.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const checks = await Promise.allSettled(registry.profiles.map((profile) => registry.status(profile)));
      const profiles = registry.profiles.map(({ adapter: _adapter, reviewer, ...profile }, index) => {
        const check = checks[index]!;
        return {
          ...profile,
          reviewer,
          connection: check.status === "fulfilled" ? check.value
            : { ok: false, authentication: "unavailable", detail: String(check.reason) },
        };
      });
      const status = {
        version: VERSION,
        allowedRoots: roots,
        writableRoots,
        defaultReview: registry.defaultReview,
        defaultDelegate: registry.defaultDelegate,
        agents: profiles.map(({ reviewer: _reviewer, ...profile }) => profile),
      };
      if (name === "status") return result(status);
      return result({
        ...status,
        geminiBackend: "agy",
        reviewers: Object.fromEntries(profiles.filter((profile) => profile.reviewer !== null)
          .map((profile) => [profile.reviewer, profile.connection])),
      });
    },
  );

  registerStatus("status");
  if (opts.config.legacyTools) registerStatus("cross_review_status");

  return { server, deps };
}
