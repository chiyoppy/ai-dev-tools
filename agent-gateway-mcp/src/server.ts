import fs from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { runCrossReview, type Deps } from "./orchestrator.js";
import { resolveRoots } from "./pathGuard.js";
import { runDelegate } from "./delegate.js";
import { REVIEW_KINDS } from "./prompt.js";
import { EFFORTS, MODEL_ID, PERMISSIONS } from "./adapters/types.js";
import { AGENT_IDS, AgentRegistry, REVIEW_AGENT_IDS, type ApiProviders } from "./registry.js";
import { CrossReviewOutputShape, REVIEWERS } from "./schema.js";
import { Redactor } from "./secrets.js";

export const VERSION = "0.6.0";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface ServerOptions {
  config: Config;
  env?: NodeJS.ProcessEnv;
  /** Replaces the vendor clients of the API agents (tests). */
  apiProviders?: ApiProviders;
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
  const worktreeRepos = await resolveRoots(opts.config.worktreeRepos);
  const registry = new AgentRegistry(opts.config, env, opts.apiProviders);
  const deniedPaths = [...new Set((await Promise.all(opts.config.deniedPaths.map(async (entry) =>
    [entry, await fs.realpath(entry).catch(() => entry)]))).flat())];
  const git = { bin: opts.config.gitBin, env };
  const deps: Deps = { config: opts.config, roots, registry, deniedPaths, writableRoots, worktreeRepos, git, redactor, log };

  const server = new McpServer({ name: "agent-gateway-mcp", version: VERSION });
  const agentsParam = z.array(z.enum(REVIEW_AGENT_IDS)).min(1).max(REVIEW_AGENT_IDS.length).optional()
    .describe('Agent profiles. Default: the CLI pair codex and antigravity (status lists defaultReview). The API agents openai-api, gemini-api and claude-api join only when listed here, and only once their API key is set (status shows which are ready). local (a Qwen model in Ollama on this machine) also runs only when named here; name it only when the user explicitly asks for the local model, and alone unless they also want the others.');
  const modelParam = z.string().regex(MODEL_ID, "A model id: letters, digits, dot, colon, slash, hyphen, underscore.");
  const modelsParam = z.object(Object.fromEntries(REVIEW_AGENT_IDS.map((id) => [id, modelParam.optional()])) as Record<(typeof REVIEW_AGENT_IDS)[number], z.ZodOptional<typeof modelParam>>).strict().optional()
    .describe('Model per agent for this call only, e.g. {"codex":"gpt-6.2-sol","claude-api":"claude-sonnet-5-5"}. Without it each agent uses the model status lists. For antigravity and local the id must be one status lists under models; for an API agent, any model id that vendor\'s API accepts.');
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
    .describe('Legacy selector for the CLI pair. Default: both ["codex", "gemini"]. Use agents to include the API agents or the local model.');
  const timeoutParam = z
    .number()
    .int()
    .min(10)
    .max(1800)
    .optional()
    .describe("Per-reviewer timeout in seconds. Default from server config (300; 1200 for local, which is much slower).");
  const pathsParam = z
    .array(z.string())
    .max(200)
    .describe("Absolute paths of files or directories to review. Must be inside the allowed directories; secrets such as .env and ~/.ssh are always refused.");

  const diffRefParam = z
    .object({
      repo: z.string().max(4096).describe("Absolute path of the checkout (a linked worktree works too)."),
      base: z.string().max(200).describe('Branch, tag or commit to compare against, e.g. "main". The diff starts at its merge base.'),
      head: z.string().max(200).optional().describe("Branch, tag or commit to end at. Omit for the working tree (tracked files; pass new untracked files in paths)."),
    })
    .optional()
    .describe("Have the gateway take the diff from git itself, in place of pasting it as diff. Prefer this: it costs no output tokens.");

  /**
   * While a call waits in a queue or runs, tell the client every few seconds where each agent
   * is. Clients stop waiting for a tool that stays silent too long (Claude Code: 30 minutes for
   * a stdio server), and a queued task plus a long run can exceed that.
   */
  const withProgress = async <T>(extra: ToolExtra, run: (onState: (agent: string, state: string) => void) => Promise<T>): Promise<T> => {
    const token = extra._meta?.progressToken;
    const states = new Map<string, string>();
    const onState = (agent: string, state: string) => void states.set(agent, state);
    if (token === undefined) return run(onState);
    const started = Date.now();
    let progress = 0;
    const timer = setInterval(() => {
      const message = `${[...states].map(([agent, state]) => `${agent} ${state}`).join(", ") || "starting"} (${Math.round((Date.now() - started) / 1000)}s)`;
      extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++progress, message } })
        .catch(() => {});
    }, opts.config.progressIntervalMs);
    try {
      return await run(onState);
    } finally {
      clearInterval(timer);
    }
  };

  const run = async (req: Parameters<typeof runCrossReview>[0], extra: ToolExtra) => {
    try {
      return result(await withProgress(extra, (onState) => runCrossReview(req, deps, extra.signal, onState)));
    } catch (error) {
      return failure(error);
    }
  };

  const registerReview = (name: "review" | "cross_review") => server.registerTool(
    name,
    {
      title: "Cross-review code with Codex and Gemini",
      description:
        "Ask Codex (OpenAI) and Gemini (Google) to review the same code in parallel; add the API agents (openai-api, gemini-api, claude-api) through agents. All run read-only and return findings in one shared schema (severity, file, line, title, message, suggestion). comparison shows where codex and gemini agree; consensus groups the findings of every reviewer that succeeded. If one reviewer fails or times out, the others' results are still returned and the failed one has status and error set. A model on this machine (agents: [\"local\"]) can review too, only when the user explicitly asks for the local model.",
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
        diffRef: diffRefParam,
        agents: agentsParam,
        models: modelsParam,
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      run({
        mode: "review",
        models: args.models,
        kind: args.kind,
        paths: args.paths ?? [],
        instructions: args.instructions,
        diff: args.diff,
        diffRef: args.diffRef,
        agents: args.agents,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }, extra),
  );

  server.registerTool(
    "cross_check",
    {
      title: "Have Codex and Gemini verify an analysis",
      description:
        "Give Codex and Gemini (or the agents you list, API agents included) your own analysis (a review, a bug diagnosis, a proposed fix) together with the code, and get independent verdicts. Findings list what they think is wrong or missing in the analysis, in the same schema as review.",
      inputSchema: {
        claim: z.string().trim().min(1).max(50_000).describe("The analysis or conclusion to verify."),
        paths: pathsParam.optional(),
        question: z.string().max(10_000).optional().describe("Optional specific question for the reviewers."),
        diff: z.string().max(500_000).optional(),
        diffRef: diffRefParam,
        agents: agentsParam,
        models: modelsParam,
        reviewers: reviewersParam,
        timeoutSec: timeoutParam,
      },
      outputSchema: CrossReviewOutputShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      run({
        mode: "cross_check",
        models: args.models,
        paths: args.paths ?? [],
        claim: args.claim,
        instructions: args.question,
        diff: args.diff,
        diffRef: args.diffRef,
        agents: args.agents,
        reviewers: args.reviewers,
        timeoutSec: args.timeoutSec,
      }, extra),
  );

  registerReview("review");
  if (opts.config.legacyTools) registerReview("cross_review");

  server.registerTool(
    "delegate",
    {
      title: "Delegate a bounded task to an external agent",
      description: "Assign a self-contained task to one agent. Read-only is the default: the agent gets the task and the files in paths, and no tools. With permission workspace-write the agent edits files in workspace, which must be the root of a linked git worktree (create it with git worktree add; a main checkout is refused) of a repository the server allows, or an explicitly listed checkout. The agent can also run commands there (tests, builds) inside its sandbox; Codex has no network. The agent does not commit: the result lists the changed files in changes. agent picks the CLI and plan, model picks the model for this task (status lists what each agent offers and its default). status also shows which agents may write and where.",
      inputSchema: {
        task: z.string().trim().min(1).max(50_000),
        agent: z.enum(AGENT_IDS).optional()
          .describe('Which agent runs the task: codex (default, OpenAI via the ChatGPT plan), antigravity (Google plan, Gemini by default), antigravity-opus (Google plan, Claude Opus by default), an API agent billed to its API key: openai-api (OPENAI_API_KEY), gemini-api (GEMINI_API_KEY) or claude-api (ANTHROPIC_API_KEY). API agents have no tools: read-only only, with context through paths. Or local: Qwen in Ollama on this machine, no plan and no data sent out, slow; use it only when the user explicitly asks for the local model.'),
        model: modelParam.optional()
          .describe("Model for this task only, in place of the agent's default. For the antigravity agents and local it must be one of the ids status lists under models (for antigravity, any vendor the plan offers); for codex, a model the ChatGPT plan offers; for an API agent, a model id of that vendor's API."),
        effort: z.enum(EFFORTS).optional()
          .describe("Reasoning effort for this task only. Antigravity ids that end in -low, -medium or -high already fix it. For local, low turns thinking off."),
        permission: z.enum(PERMISSIONS).optional(),
        workspace: z.string().max(4096).optional().describe("workspace-write only: absolute path of the worktree root to edit."),
        paths: pathsParam.optional(),
        timeoutSec: timeoutParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (req, extra) => {
      try {
        const agent = req.agent ?? registry.defaultDelegate;
        return result(await withProgress(extra, (onState) => runDelegate(req, deps, extra.signal, (state) => onState(agent, state))));
      } catch (error) {
        return failure(error);
      }
    },
  );

  const registerStatus = (name: "status" | "cross_review_status") => server.registerTool(
    name,
    {
      title: "Check agent profiles and CLI setup",
      description: "Lists agents (CLI and API-key backends), model and effort, supported permissions, how many tasks each runs at once, sign-in checks, the roots that may be read, and where write delegation is allowed.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const checks = await Promise.allSettled(registry.profiles.map((profile) => registry.status(profile)));
      const offered = await Promise.allSettled(registry.profiles.map((profile) => registry.models(profile)));
      const profiles = registry.profiles.map(({ adapter: _adapter, reviewer, defaultTimeoutMs, ...profile }, index) => {
        const check = checks[index]!;
        return {
          ...profile,
          defaultTimeoutSec: defaultTimeoutMs / 1000,
          reviewer,
          // What `model` may be for this agent; null when the CLI cannot list its models.
          models: offered[index]!.status === "fulfilled" ? (offered[index] as PromiseFulfilledResult<string[] | null>).value : null,
          connection: check.status === "fulfilled" ? check.value
            : { ok: false, authentication: "unavailable", detail: String(check.reason) },
        };
      });
      const status = {
        version: VERSION,
        allowedRoots: roots,
        writableRoots,
        worktreeRepos,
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
