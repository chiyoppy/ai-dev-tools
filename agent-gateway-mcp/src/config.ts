import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Config {
  allowedRoots: string[];
  writableRoots: string[];
  deniedPaths: string[];
  /** Linked worktrees of repositories under these directories may be written to. */
  worktreeRepos: string[];
  gitBin: string;
  codexBin: string;
  codexModel: string;
  codexEffort: string;
  agyBin: string;
  agyModel?: string;
  agyEffort?: string;
  agyOpusModel?: string;
  agyOpusEffort?: string;
  /** Antigravity profiles may edit files in a linked worktree (accept-edits mode). */
  agyWorkspaceWrite: boolean;
  agySandbox: boolean;
  /** Whether an Antigravity write task may run shell commands in the worktree (inside agy's terminal sandbox). */
  agyRunCommands: boolean;
  agyJsonSchema: boolean;
  /** Models and efforts of the API-key agents (each runs only when its key is set). */
  openaiApiModel: string;
  openaiApiEffort?: string;
  geminiApiModel: string;
  geminiApiEffort?: string;
  claudeApiModel: string;
  claudeApiEffort?: string;
  /** Ollama on this machine, without a trailing slash. */
  localBaseUrl: string;
  localModel: string;
  localEffort: string;
  /** Context window asked of Ollama; bounds the prompt and the memory the model uses. */
  localContextTokens: number;
  localTimeoutMs: number;
  legacyTools: boolean;
  /** Tasks one agent profile runs at once; the rest queue. */
  maxConcurrency: { codex: number; agy: number; api: number; local: number };
  /** Directory for the per-agent cross-process locks. */
  lockDir: string;
  defaultTimeoutMs: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDiffBytes: number;
  /** Seconds between progress notifications while a call waits or runs. */
  progressIntervalMs: number;
}

/** On by default; AGY_WORKSPACE_WRITE=0 makes the Antigravity profiles read-only. */
const AGY_WORKSPACE_WRITE_DEFAULT = true;

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

function roots(value: string | undefined): string[] {
  return (value ?? "").split(path.delimiter).map((part) => part.trim()).filter(Boolean)
    .map((part) => path.resolve(expandHome(part)));
}

function positiveInt(value: string | undefined, name: string, fallback: number): number {
  if (!value?.trim()) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${name} must be a positive integer`);
  return number;
}

function enabled(value: string | undefined, fallback: boolean): boolean {
  return value?.trim() ? ["1", "true", "yes", "on"].includes(value.trim().toLowerCase()) : fallback;
}

function effort(value: string | undefined, name: string, fallback: string): string {
  const result = value?.trim().toLowerCase() || fallback;
  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"].includes(result)) {
    throw new Error(`${name} has an unsupported reasoning effort`);
  }
  return result;
}

/** The local agent promises that files stay on this machine, so only a loopback address will do. */
function loopbackUrl(value: string | undefined): string {
  const raw = value?.trim() || "http://127.0.0.1:11434";
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (url?.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("LOCAL_BASE_URL must be an http address on this machine, such as http://127.0.0.1:11434");
  }
  return url.origin;
}

/**
 * agy model ids such as claude-opus-5-5-high carry their effort, and agy refuses a run
 * whose --effort differs from it. Catch the mismatch at startup.
 */
function checkModelEffort(model: string | undefined, effort: string | undefined, modelVar: string, effortVar: string): void {
  const suffix = model ? /-(low|medium|high|xhigh|max)$/.exec(model)?.[1] : undefined;
  if (suffix && effort && suffix !== effort) {
    throw new Error(`${modelVar}=${model} has effort "${suffix}" but ${effortVar} is "${effort}"; make them match`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const gateway = (key: string) => env[`AGENT_GATEWAY_${key}`] ?? env[`CROSS_REVIEW_${key}`];
  const defaultAgyBin = path.join(env.HOME?.trim() || os.homedir(), ".local", "bin", "agy");
  const agyModel = env.AGY_MODEL?.trim() || "gemini-4-neon-high";
  const agyEffort = effort(env.AGY_EFFORT, "AGY_EFFORT", "high");
  const codexEffort = effort(env.CODEX_EFFORT, "CODEX_EFFORT", "medium");
  const agyOpusModelRaw = env.AGY_OPUS_MODEL?.trim() || "claude-opus-5-5-high";
  const agyOpusModel = agyOpusModelRaw.toLowerCase() === "default" ? undefined : agyOpusModelRaw;
  const agyOpusEffortRaw = effort(env.AGY_OPUS_EFFORT, "AGY_OPUS_EFFORT", "high");
  const agyOpusEffort = agyOpusEffortRaw === "default" ? undefined : agyOpusEffortRaw;
  const concurrency = (name: string, fallback: number) => Math.min(8, positiveInt(env[name], name, fallback));
  const maxConcurrency = concurrency("AGENT_GATEWAY_MAX_CONCURRENCY", 2);
  const apiEffort = (name: string, fallback: string) => {
    const value = effort(env[name], name, fallback);
    return value === "default" ? undefined : value;
  };
  checkModelEffort(agyOpusModel, agyOpusEffort, "AGY_OPUS_MODEL", "AGY_OPUS_EFFORT");
  return {
    allowedRoots: roots(gateway("ALLOWED_ROOTS")),
    writableRoots: roots(env.AGENT_GATEWAY_WRITABLE_ROOTS),
    deniedPaths: roots(env.AGENT_GATEWAY_DENIED_PATHS),
    worktreeRepos: roots(env.AGENT_GATEWAY_WORKTREE_REPOS),
    gitBin: env.GIT_BIN?.trim() ? expandHome(env.GIT_BIN.trim()) : "git",
    codexBin: env.CODEX_BIN?.trim() ? expandHome(env.CODEX_BIN.trim()) : "codex",
    codexModel: env.CODEX_MODEL?.trim() || "gpt-6.2-sol",
    codexEffort,
    agyBin: env.AGY_BIN?.trim() ? expandHome(env.AGY_BIN.trim()) : fs.existsSync(defaultAgyBin) ? defaultAgyBin : "agy",
    agyModel: agyModel.toLowerCase() === "default" ? undefined : agyModel,
    agyEffort: agyEffort === "default" ? undefined : agyEffort,
    agyOpusModel,
    agyOpusEffort,
    agyWorkspaceWrite: enabled(env.AGY_WORKSPACE_WRITE, AGY_WORKSPACE_WRITE_DEFAULT),
    agySandbox: enabled(env.AGY_SANDBOX, false),
    agyRunCommands: enabled(env.AGY_RUN_COMMANDS, true),
    agyJsonSchema: enabled(env.AGY_JSON_SCHEMA, true),
    openaiApiModel: env.OPENAI_API_MODEL?.trim() || "gpt-6.3-astra",
    openaiApiEffort: apiEffort("OPENAI_API_EFFORT", "medium"),
    geminiApiModel: env.GEMINI_API_MODEL?.trim() || "gemini-4-neon",
    geminiApiEffort: apiEffort("GEMINI_API_EFFORT", "high"),
    claudeApiModel: env.CLAUDE_API_MODEL?.trim() || "claude-opus-5-5",
    claudeApiEffort: apiEffort("CLAUDE_API_EFFORT", "high"),
    localBaseUrl: loopbackUrl(env.LOCAL_BASE_URL),
    localModel: env.LOCAL_MODEL?.trim() || "qwen3.8:27b",
    localEffort: effort(env.LOCAL_EFFORT, "LOCAL_EFFORT", "medium"),
    localContextTokens: Math.max(32_768, positiveInt(env.LOCAL_CONTEXT_TOKENS, "LOCAL_CONTEXT_TOKENS", 65_536)),
    localTimeoutMs: Math.min(1800, positiveInt(env.LOCAL_TIMEOUT_SEC, "LOCAL_TIMEOUT_SEC", 1200)) * 1000,
    legacyTools: enabled(env.AGENT_GATEWAY_LEGACY_TOOLS, true),
    maxConcurrency: {
      codex: concurrency("CODEX_MAX_CONCURRENCY", maxConcurrency),
      agy: concurrency("AGY_MAX_CONCURRENCY", maxConcurrency),
      api: concurrency("API_MAX_CONCURRENCY", maxConcurrency),
      // One model fills most of the memory, so parallel requests only slow each other down.
      local: concurrency("LOCAL_MAX_CONCURRENCY", 1),
    },
    lockDir: env.AGENT_GATEWAY_LOCK_DIR?.trim()
      ? path.resolve(expandHome(env.AGENT_GATEWAY_LOCK_DIR.trim()))
      : path.join(env.HOME?.trim() || os.homedir(), ".cache", "agent-gateway-mcp"),
    defaultTimeoutMs: Math.min(1800, positiveInt(gateway("TIMEOUT_SEC"), "AGENT_GATEWAY_TIMEOUT_SEC", 300)) * 1000,
    maxFiles: positiveInt(gateway("MAX_FILES"), "AGENT_GATEWAY_MAX_FILES", 50),
    maxFileBytes: positiveInt(gateway("MAX_FILE_BYTES"), "AGENT_GATEWAY_MAX_FILE_BYTES", 200_000),
    maxTotalBytes: positiveInt(gateway("MAX_TOTAL_BYTES"), "AGENT_GATEWAY_MAX_TOTAL_BYTES", 1_000_000),
    maxDiffBytes: 500_000,
    progressIntervalMs: positiveInt(env.AGENT_GATEWAY_PROGRESS_SEC, "AGENT_GATEWAY_PROGRESS_SEC", 20) * 1000,
  };
}
