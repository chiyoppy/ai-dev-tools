import fs from "node:fs/promises";
import path from "node:path";
import type { ModelOutput } from "../schema.js";
import { baseChildEnv, runProcess, withBinDirOnPath, type RunOptions } from "../runner.js";

export const PERMISSIONS = ["read-only", "workspace-write"] as const;
export type Permission = (typeof PERMISSIONS)[number];

interface TaskContext {
  prompt: string;
  workDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Model and reasoning effort for this task only; the profile's own when absent. */
  model?: string;
  effort?: string;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
/** A model id is passed to the CLI as one argument; keep it to the characters model ids use (Ollama has namespaced ones, with slashes). */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

export type AgentTask = TaskContext & (
  | { kind: "review" | "delegate"; permission: "read-only" }
  | { kind: "delegate"; permission: "workspace-write"; workspace: string; deniedPaths: readonly string[] }
);

export type AgentOutcome = { output: ModelOutput } | { response: string };

export interface AgentStatus {
  ok: boolean;
  detail: string;
  authentication: "verified" | "unavailable" | "unverified";
}

export interface AgentAdapter {
  enforcesSchema: boolean;
  /** Whether a workspace-write task can run shell commands (tests, builds) in the checkout. */
  runsCommands: boolean;
  execute(task: AgentTask): Promise<AgentOutcome>;
  status(workDir: string): Promise<AgentStatus>;
  /** Model ids the CLI offers, when it can list them (Antigravity can, Codex cannot). */
  models?(workDir: string): Promise<string[]>;
}

export abstract class CliAdapter {
  constructor(private readonly bin: string, private readonly parentEnv: NodeJS.ProcessEnv) {}

  /** `bin` starts the same CLI under another path, such as the file a symlink points to. */
  protected run(options: Omit<RunOptions, "bin" | "env"> & { bin?: string; withoutProxy?: boolean }) {
    const env = withBinDirOnPath(baseChildEnv(this.parentEnv), this.bin);
    if (options.withoutProxy) {
      for (const key of Object.keys(env)) if (/^https?_proxy$/i.test(key)) delete env[key];
    }
    return runProcess({
      ...options,
      bin: options.bin ?? this.bin,
      env,
    });
  }

  /** The file the CLI's path leads to after symlinks, or undefined when it cannot be found. */
  protected async realBin(): Promise<string | undefined> {
    const candidates = path.isAbsolute(this.bin) ? [this.bin]
      : (this.parentEnv.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, this.bin));
    for (const candidate of candidates) {
      try {
        await fs.access(candidate, fs.constants.X_OK);
        return await fs.realpath(candidate);
      } catch {
        // Not here, or not executable: try the next directory.
      }
    }
    return undefined;
  }
}

export class ReviewerError extends Error {
  constructor(message: string, readonly kind: "error" | "timeout" = "error") {
    super(message);
    this.name = "ReviewerError";
  }
}

export function tail(text: string, lines = 8, maxChars = 1_500): string {
  return text.trim().split("\n").slice(-lines).join("\n").slice(-maxChars);
}
