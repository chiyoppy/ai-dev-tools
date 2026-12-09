import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentLock } from "./agentLock.js";
import { AgyAdapter } from "./adapters/agy.js";
import { CodexAdapter } from "./adapters/codex.js";
import type { AgentAdapter, AgentTask, Permission } from "./adapters/types.js";
import type { Config } from "./config.js";
import type { ReviewerName } from "./schema.js";

/** Agents that take part in review and cross_check (one per reviewer slot). */
export const REVIEW_AGENT_IDS = ["codex", "antigravity"] as const;
/** Every agent; antigravity-opus is for delegate only. */
export const AGENT_IDS = [...REVIEW_AGENT_IDS, "antigravity-opus"] as const;
export type AgentId = (typeof AGENT_IDS)[number];
export type ReviewAgentId = (typeof REVIEW_AGENT_IDS)[number];

export interface AgentProfile {
  id: AgentId;
  /** Reviewer slot in review results; null for delegate-only profiles. */
  reviewer: ReviewerName | null;
  provider: "openai" | "google";
  model: string | null;
  effort: string | null;
  permissions: readonly Permission[];
  adapter: AgentAdapter;
}

/** Longest a task may run (timeoutSec is capped at 1800 s). */
const MAX_TASK_MS = 1_800_000;

export class AgentRegistry {
  readonly profiles: readonly AgentProfile[];
  readonly defaultReview: readonly ReviewAgentId[] = REVIEW_AGENT_IDS;
  readonly defaultDelegate: AgentId = "codex";
  /** One task per agent at a time; later tasks wait (in this process and across processes). */
  private readonly lock: AgentLock;
  private readonly statusChecks = new Map<AgentId, ReturnType<AgentAdapter["status"]>>();

  constructor(config: Config, env: NodeJS.ProcessEnv) {
    this.lock = new AgentLock(config.lockDir, MAX_TASK_MS * 2 + 5_000);
    this.profiles = [
      {
        id: "codex", reviewer: "codex", provider: "openai", model: config.codexModel, effort: config.codexEffort,
        permissions: ["read-only", "workspace-write"], adapter: new CodexAdapter(config, env),
      },
      {
        id: "antigravity", reviewer: "gemini", provider: "google", model: config.agyModel ?? null, effort: config.agyEffort ?? null,
        permissions: ["read-only"], adapter: new AgyAdapter(config, env),
      },
      {
        // Claude Opus through the user's Google plan in agy, so delegated work does not use Claude's own limits.
        id: "antigravity-opus", reviewer: null, provider: "google",
        model: config.agyOpusModel ?? null, effort: config.agyOpusEffort ?? null,
        permissions: ["read-only"],
        adapter: new AgyAdapter(config, env, { model: config.agyOpusModel, effort: config.agyOpusEffort }),
      },
    ];
  }

  get(id: AgentId): AgentProfile {
    const profile = this.profiles.find((entry) => entry.id === id);
    if (!profile) throw new Error(`Unknown agent: ${id}`);
    return profile;
  }

  reviewAgents(agents?: ReviewAgentId[], reviewers?: ReviewerName[]): (AgentProfile & { reviewer: ReviewerName })[] {
    if (agents && reviewers) throw new Error("Supply either agents or reviewers.");
    const ids: readonly AgentId[] = agents ?? reviewers?.map((name) => name === "gemini" ? "antigravity" : "codex") ?? this.defaultReview;
    return this.profiles.filter((profile): profile is AgentProfile & { reviewer: ReviewerName } =>
      profile.reviewer !== null && ids.includes(profile.id));
  }

  async execute(profile: AgentProfile, task: Omit<Extract<AgentTask, { permission: "read-only" }>, "workDir"> |
      Omit<Extract<AgentTask, { permission: "workspace-write" }>, "workDir">) {
    if (!profile.permissions.includes(task.permission)) {
      throw new Error(`${profile.id} does not support ${task.permission}`);
    }
    // A task in another process may run up to MAX_TASK_MS; after that, go ahead without the lock.
    return this.lock.run(profile.id, MAX_TASK_MS + 10_000,
      () => this.inScratch((workDir) => profile.adapter.execute({ ...task, workDir })));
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
