import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type GeminiBackend = "agy" | "gemini-cli";

export interface Config {
  /** Directories whose files reviewers may see. Realpath-resolved. */
  allowedRoots: string[];
  codexBin: string;
  /**
   * How Gemini is reached. "agy" (default): the official Antigravity CLI signed in
   * with the user's Google account (e.g. Google AI Pro). "gemini-cli": Gemini CLI
   * with GEMINI_API_KEY (paid API key), kept as a fallback.
   */
  geminiBackend: GeminiBackend;
  geminiBin: string;
  agyBin: string;
  /** Model id from `agy models`. Default gemini-4-neon-high; "default" = agy's own default. */
  agyModel?: string;
  /** --effort for agy. Default high; "default" = the model's own default. */
  agyEffort?: string;
  /** Pass --sandbox (terminal sandbox) to agy. */
  agySandbox: boolean;
  /** Pass the shared result schema with --json-schema so agy enforces it. */
  agyJsonSchema: boolean;
  codexModel?: string;
  geminiModel?: string;
  /** Path to the .env that 1Password Environments mounts (holds GEMINI_API_KEY). */
  geminiEnvFile?: string;
  /** How long a GEMINI_API_KEY read from geminiEnvFile is reused in memory. 0 = read every time. */
  geminiKeyCacheTtlMs: number;
  /** Pass --sandbox to Gemini CLI in addition to plan (read-only) mode. */
  geminiSandbox: boolean;
  /** Gemini approval mode: "plan" (read-only) or "default" (headless denies tools that need approval). */
  geminiApprovalMode: "plan" | "default";
  defaultTimeoutMs: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return n;
}

function nonNegativeIntFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function approvalModeFromEnv(env: NodeJS.ProcessEnv): "plan" | "default" {
  const raw = env.GEMINI_APPROVAL_MODE?.trim() || "plan";
  // auto_edit and yolo would let Gemini write files, which this server never allows.
  if (raw !== "plan" && raw !== "default") {
    throw new Error(`GEMINI_APPROVAL_MODE must be "plan" or "default" (got "${raw}")`);
  }
  return raw;
}

function backendFromEnv(env: NodeJS.ProcessEnv): GeminiBackend {
  const raw = env.GEMINI_BACKEND?.trim().toLowerCase() || "agy";
  if (raw === "agy" || raw === "antigravity") return "agy";
  if (raw === "gemini-cli" || raw === "gemini" || raw === "api-key") return "gemini-cli";
  throw new Error(`GEMINI_BACKEND must be "agy" or "gemini-cli" (got "${raw}")`);
}

/** The Antigravity installer puts agy in ~/.local/bin, which MCP hosts often leave off PATH. */
function defaultAgyBin(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim() || os.homedir();
  const candidate = path.join(home, ".local", "bin", "agy");
  return fs.existsSync(candidate) ? candidate : "agy";
}

const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

export const DEFAULT_AGY_MODEL = "gemini-4-neon-high";
export const DEFAULT_AGY_EFFORT = "high";

function agyModelFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.AGY_MODEL?.trim();
  if (!raw) return DEFAULT_AGY_MODEL;
  return raw.toLowerCase() === "default" ? undefined : raw;
}

function agyEffortFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.AGY_EFFORT?.trim().toLowerCase();
  if (!raw) return DEFAULT_AGY_EFFORT;
  if (raw === "default") return undefined;
  if (!AGY_EFFORTS.includes(raw)) throw new Error(`AGY_EFFORT must be one of ${AGY_EFFORTS.join(", ")} (got "${raw}")`);
  return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rootsRaw = env.CROSS_REVIEW_ALLOWED_ROOTS ?? "";
  const allowedRoots = rootsRaw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(expandHome(s)));

  return {
    allowedRoots,
    codexBin: env.CODEX_BIN?.trim() || "codex",
    geminiBackend: backendFromEnv(env),
    geminiBin: env.GEMINI_BIN?.trim() || "gemini",
    agyBin: env.AGY_BIN?.trim() ? expandHome(env.AGY_BIN.trim()) : defaultAgyBin(env),
    agyModel: agyModelFromEnv(env),
    agyEffort: agyEffortFromEnv(env),
    agySandbox: boolFromEnv(env, "AGY_SANDBOX", false),
    agyJsonSchema: boolFromEnv(env, "AGY_JSON_SCHEMA", true),
    codexModel: env.CODEX_MODEL?.trim() || undefined,
    geminiModel: env.GEMINI_MODEL?.trim() || undefined,
    geminiEnvFile: env.GEMINI_ENV_FILE?.trim() ? path.resolve(expandHome(env.GEMINI_ENV_FILE.trim())) : undefined,
    geminiKeyCacheTtlMs: nonNegativeIntFromEnv(env, "GEMINI_KEY_CACHE_TTL_SEC", 600) * 1000,
    geminiSandbox: boolFromEnv(env, "GEMINI_SANDBOX", false),
    geminiApprovalMode: approvalModeFromEnv(env),
    defaultTimeoutMs: intFromEnv(env, "CROSS_REVIEW_TIMEOUT_SEC", 300) * 1000,
    maxFiles: intFromEnv(env, "CROSS_REVIEW_MAX_FILES", 50),
    maxFileBytes: intFromEnv(env, "CROSS_REVIEW_MAX_FILE_BYTES", 200_000),
    maxTotalBytes: intFromEnv(env, "CROSS_REVIEW_MAX_TOTAL_BYTES", 1_000_000),
  };
}
