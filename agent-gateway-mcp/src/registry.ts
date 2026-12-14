import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentLock } from "./agentLock.js";
import { AgyAdapter } from "./adapters/agy.js";
import { ApiAdapter, type ApiProvider } from "./adapters/api.js";
import { CodexAdapter } from "./adapters/codex.js";
import { anthropicProvider, geminiProvider, openaiProvider } from "./adapters/providers.js";
import { OllamaAdapter } from "./adapters/ollama.js";
import type { AgentAdapter, AgentTask, Permission } from "./adapters/types.js";
import type { Config } from "./config.js";
import { API_AGENT_IDS, type ApiAgentId, type LegacyReviewerName, type ReviewerName } from "./schema.js";

/** The CLI agents that review by default. */
export const DEFAULT_REVIEW_AGENT_IDS = ["codex", "antigravity"] as const;
/** Agents that can take part in review and cross_check (one per reviewer slot). The API agents and the local model join only when asked. */
export const REVIEW_AGENT_IDS = [...DEFAULT_REVIEW_AGENT_IDS, ...API_AGENT_IDS, "local"] as const;
/** Every agent; antigravity-opus is for delegate only. */
export const AGENT_IDS = [...REVIEW_AGENT_IDS, "antigravity-opus"] as const;
export type AgentId = (typeof AGENT_IDS)[number];
export type ReviewAgentId = (typeof REVIEW_AGENT_IDS)[number];
export { API_AGENT_IDS, type ApiAgentId };

/** Replaces the vendor client of an API agent (tests). */
export type ApiProviders = Partial<Record<ApiAgentId, (apiKey: string) => ApiProvider>>;

export interface AgentProfile {
  id: AgentId;
  /** Reviewer slot in review results; null for delegate-only profiles. */
  reviewer: ReviewerName | null;
  provider: "openai" | "google" | "anthropic" | "ollama";
  /** How the agent reaches its model: a CLI signed in to a plan, a vendor API with an API key, or a model server on this machine. */
  backend: "cli" | "api" | "local";
  /** An agent that is off until configured (an API key is set, Ollama is running); its absence is not a setup failure. */
  optional: boolean;
  model: string | null;
  effort: string | null;
  permissions: readonly Permission[];
  /** Tasks this profile runs at once; the rest queue. */
  maxConcurrency: number;
  /** Timeout when the caller names none. */
  defaultTimeoutMs: number;
  adapter: AgentAdapter;
}

/** Where a task is: waiting for a free slot of its agent (or for its checkout), or running in the CLI. */
export type TaskState = "queued" | "running";

/** Longest a task may run (timeoutSec is capped at 1800 s). */
const MAX_TASK_MS = 1_800_000;

export class AgentRegistry {
  readonly profiles: readonly AgentProfile[];
  readonly defaultReview: readonly ReviewAgentId[] = DEFAULT_REVIEW_AGENT_IDS;
  readonly defaultDelegate: AgentId = "codex";
  /** Up to maxConcurrency tasks per agent at a time; later tasks wait (in this process and across processes). */
  private readonly lock: AgentLock;
  private readonly statusChecks = new Map<AgentId, ReturnType<AgentAdapter["status"]>>();

  constructor(config: Config, env: NodeJS.ProcessEnv, apiProviders: ApiProviders = {}) {
    this.lock = new AgentLock(config.lockDir);
    const agyPermissions: readonly Permission[] = config.agyWorkspaceWrite ? ["read-only", "workspace-write"] : ["read-only"];
    this.profiles = [
      {
        id: "codex", reviewer: "codex", provider: "openai", backend: "cli", optional: false, model: config.codexModel, effort: config.codexEffort,
        permissions: ["read-only", "workspace-write"], maxConcurrency: config.maxConcurrency.codex, defaultTimeoutMs: config.defaultTimeoutMs, adapter: new CodexAdapter(config, env),
      },
      {
        id: "antigravity", reviewer: "gemini", provider: "google", backend: "cli", optional: false, model: config.agyModel ?? null, effort: config.agyEffort ?? null,
        permissions: agyPermissions, maxConcurrency: config.maxConcurrency.agy, defaultTimeoutMs: config.defaultTimeoutMs, adapter: new AgyAdapter(config, env),
      },
      {
        // Claude Opus through the user's Google plan in agy, so delegated work does not use Claude's own limits.
        id: "antigravity-opus", reviewer: null, provider: "google", backend: "cli", optional: false,
        model: config.agyOpusModel ?? null, effort: config.agyOpusEffort ?? null,
        permissions: agyPermissions, maxConcurrency: config.maxConcurrency.agy, defaultTimeoutMs: config.defaultTimeoutMs,
        adapter: new AgyAdapter(config, env, { model: config.agyOpusModel, effort: config.agyOpusEffort }),
      },
      ...apiProfiles(config, env, apiProviders),
      {
        id: "local", reviewer: "local", provider: "ollama", backend: "local", model: config.localModel, effort: config.localEffort,
        permissions: ["read-only", "workspace-write"], maxConcurrency: config.maxConcurrency.local,
        defaultTimeoutMs: config.localTimeoutMs, optional: true, adapter: new OllamaAdapter(config, env),
      },
    ];
  }

  get(id: AgentId): AgentProfile {
    const profile = this.profiles.find((entry) => entry.id === id);
    if (!profile) throw new Error(`Unknown agent: ${id}`);
    return profile;
  }

  reviewAgents(agents?: ReviewAgentId[], reviewers?: LegacyReviewerName[]): (AgentProfile & { reviewer: ReviewerName })[] {
    if (agents && reviewers) throw new Error("Supply either agents or reviewers.");
    const legacy: Record<LegacyReviewerName, ReviewAgentId> = { codex: "codex", gemini: "antigravity" };
    const ids: readonly AgentId[] = agents ?? reviewers?.map((name) => legacy[name as LegacyReviewerName] ?? name) ?? this.defaultReview;
    return this.profiles.filter((profile): profile is AgentProfile & { reviewer: ReviewerName } =>
      profile.reviewer !== null && ids.includes(profile.id));
  }

  async execute(profile: AgentProfile, task: Omit<Extract<AgentTask, { permission: "read-only" }>, "workDir"> |
      Omit<Extract<AgentTask, { permission: "workspace-write" }>, "workDir">, onState?: (state: TaskState) => void) {
    if (!profile.permissions.includes(task.permission)) {
      throw new Error(`${profile.id} does not support ${task.permission}`);
    }
    onState?.("queued");
    const run = () => this.lock.run(
      profile.id,
      MAX_TASK_MS + 10_000,
      () => {
        onState?.("running");
        return this.inScratch((workDir) => profile.adapter.execute({ ...task, workDir }));
      },
      { required: task.permission === "workspace-write", signal: task.signal, slots: profile.maxConcurrency },
    );
    if (task.permission !== "workspace-write") return run();
    // One writer per checkout at a time, whichever agent it is and however many tasks that agent may run.
    const checkout = createHash("sha256").update(task.workspace).digest("hex").slice(0, 16);
    return this.lock.run(`workspace-${checkout}`, MAX_TASK_MS + 10_000, run, { required: true, signal: task.signal });
  }

  /** Model ids the agent's CLI offers, or null when it cannot list them. */
  async models(profile: AgentProfile): Promise<string[] | null> {
    const list = profile.adapter.models?.bind(profile.adapter);
    return list ? this.inScratch((workDir) => list(workDir)) : null;
  }

  async status(profile: AgentProfile) {
    const existing = this.statusChecks.get(profile.id);
    if (existing) return existing;
    const pending = this.inScratch((workDir) => profile.adapter.status(workDir))
      .finally(() => this.statusChecks.delete(profile.id));
    this.statusChecks.set(profile.id, pending);
    return pending;
  }

  private async inScratch<T>(run: (workDir: string) => Promise<T>): Promise<T> {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-gateway-"));
    try {
      return await run(workDir);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** The agents that call a vendor's API directly. Each runs only once its API key is set. */
function apiProfiles(config: Config, env: NodeJS.ProcessEnv, overrides: ApiProviders): AgentProfile[] {
  const specs = [
    { id: "openai-api", provider: "openai", label: "OpenAI API", keyVars: ["OPENAI_API_KEY"], model: config.openaiApiModel, effort: config.openaiApiEffort, client: openaiProvider },
    { id: "gemini-api", provider: "google", label: "Gemini API", keyVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], model: config.geminiApiModel, effort: config.geminiApiEffort, client: geminiProvider },
    { id: "claude-api", provider: "anthropic", label: "Claude API", keyVars: ["ANTHROPIC_API_KEY"], model: config.claudeApiModel, effort: config.claudeApiEffort, client: anthropicProvider },
  ] as const;
  return specs.map((spec) => ({
    id: spec.id, reviewer: spec.id, provider: spec.provider, backend: "api", optional: true,
    model: spec.model, effort: spec.effort ?? null,
    permissions: ["read-only"], maxConcurrency: config.maxConcurrency.api, defaultTimeoutMs: config.defaultTimeoutMs,
    adapter: new ApiAdapter({
      label: spec.label, keyVars: spec.keyVars, model: spec.model, effort: spec.effort,
      provider: overrides[spec.id] ?? spec.client,
    }, env),
  }));
}
