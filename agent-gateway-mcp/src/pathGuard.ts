import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactSecretPatterns } from "./secrets.js";

export interface ReviewFile {
  /** Real absolute path on disk. */
  path: string;
  content: string;
  bytes: number;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface CollectLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export class PathAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathAccessError";
  }
}

/** Directory names that are never read, wherever they appear in a path. */
const DENIED_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".codex",
  ".gemini",
  ".antigravity",
  ".1password",
  ".password-store",
  ".git",
]);

/**
 * `.claude` holds two different things. In the home directory it is Claude Code's own data
 * (credentials, settings, transcripts) and is never read. In a project it also holds files that
 * are part of the work: skills, rules, commands, agent definitions, and the worktrees Claude Code
 * creates. Only those subdirectories are readable; settings files next to them are not.
 */
const CLAUDE_DIR = ".claude";
const READABLE_PROJECT_CLAUDE_DIRS = new Set(["skills", "rules", "commands", "agents", "worktrees"]);

function homeDirs(): string[] {
  const home = os.homedir();
  try {
    return [...new Set([home, realpathSync(home)])];
  } catch {
    return [home];
  }
}

/** Directories skipped while walking (not secret, just noise). */
const SKIPPED_WALK_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".turbo",
  ".cache",
]);

const DENIED_BASENAMES = new Set([
  ".env",
  ".envrc",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".pgpass",
  ".git-credentials",
  ".htpasswd",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json",
  "auth.json",
  "known_hosts",
  "authorized_keys",
]);

/** .env variants that are conventionally safe templates. */
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

const DENIED_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
  ".kdbx",
  ".ovpn",
  ".tfvars",
  ".tfstate",
  ".asc",
  ".gpg",
]);

const DENIED_BASENAME_PATTERNS: RegExp[] = [
  /\.env$/i,
  /^\.env\..+/i, // .env.local, .env.production, ... (templates are allowed above)
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^service[-_]?account.*\.json$/i,
  /^secrets?\.(ya?ml|json|toml|ini)$/i,
  /\.tfstate(\..*)?$/i,
];

/** Codex workspace rules also cover management files that should stay untouched during delegation. */
export const WORKSPACE_DENY_PATTERNS = [
  ...[...DENIED_DIR_SEGMENTS, CLAUDE_DIR, ...DENIED_BASENAMES, ".agents", ".mcp.json"].map((name) => `**/${name}`),
  ...[...DENIED_EXTENSIONS].map((extension) => `**/*${extension}`),
  "**/.env.*", "**/*.env", "**/id_*", "**/service*account*.json", "**/secret*.yaml",
  "**/secret*.yml", "**/secret*.json", "**/secret*.toml", "**/secret*.ini", "**/*.tfstate.*", "**/.config/gcloud",
];

/** Returns a reason string if the path looks like a secret, otherwise null. */
export function secretReason(p: string): string | null {
  const segments = p.split(path.sep).filter(Boolean);
  const base = (segments.at(-1) ?? "").toLowerCase();
  for (const seg of segments.slice(0, -1)) {
    if (DENIED_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return `inside a protected directory (${seg})`;
    }
  }
  if (DENIED_DIR_SEGMENTS.has(base)) return `protected directory (${base})`;
  const lower = segments.map((s) => s.toLowerCase());
  const homes = homeDirs().map((home) => path.join(home, CLAUDE_DIR).toLowerCase());
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== CLAUDE_DIR) continue;
    const dir = (path.sep + segments.slice(0, i + 1).join(path.sep)).toLowerCase();
    if (homes.includes(dir)) return "inside a protected directory (~/.claude)";
    // The directory itself, and anything in it outside the readable subdirectories.
    const next = lower[i + 1];
    if (next === undefined || !READABLE_PROJECT_CLAUDE_DIRS.has(next)) {
      return "Claude Code settings (.claude); only skills, rules, commands, agents and worktrees in a project are readable";
    }
  }
  for (let i = 0; i < lower.length - 1; i++) {
    if (lower[i] === ".config" && lower[i + 1] === "gcloud") return "inside a protected directory (.config/gcloud)";
  }
  if (ALLOWED_ENV_TEMPLATES.has(base)) return null;
  if (DENIED_BASENAMES.has(base)) return `secret file (${base})`;
  if (DENIED_EXTENSIONS.has(path.extname(base))) return `secret file type (${path.extname(base)})`;
  for (const re of DENIED_BASENAME_PATTERNS) {
    if (re.test(base)) return `secret file pattern (${base})`;
  }
  return null;
}

export function isWithin(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function resolveRoots(roots: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of roots) {
    try {
      const real = await fs.realpath(r);
      const st = await fs.stat(real);
      if (st.isDirectory()) out.push(real);
    } catch {
      // A root that does not exist is ignored; it cannot grant access to anything.
    }
  }
  return out;
}

/**
 * Validates one requested path and returns its real path.
 * Throws PathAccessError when the path is outside the allowlist or looks like a secret.
 */
export async function checkPath(
  requested: string,
  roots: string[],
  extraDenied: string[] = [],
): Promise<string> {
  if (!path.isAbsolute(requested)) {
    throw new PathAccessError(`Path must be absolute: ${requested}`);
  }
  // Check the literal path first so a denied name is refused even if it does not exist.
  const literalReason = secretReason(path.normalize(requested));
  if (literalReason) throw new PathAccessError(`Refused ${requested}: ${literalReason}`);

  let real: string;
  try {
    real = await fs.realpath(requested);
  } catch {
    throw new PathAccessError(`Path does not exist: ${requested}`);
  }
  if (!roots.some((r) => isWithin(real, r))) {
    throw new PathAccessError(
      `Refused ${requested}: outside the allowed directories. Allowed: ${roots.join(", ") || "(none configured)"}`,
    );
  }
  const realReason = secretReason(real);
  if (realReason) throw new PathAccessError(`Refused ${requested}: ${realReason}`);
  if (extraDenied.some((entry) => isWithin(real, entry))) throw new PathAccessError(`Refused ${requested}: secret file`);
  return real;
}

async function readTextFile(real: string, maxBytes: number): Promise<{ content: string; bytes: number } | string> {
  const st = await fs.stat(real);
  if (!st.isFile()) return "not a regular file";
  if (st.size > maxBytes) return `larger than ${maxBytes} bytes`;
  const buf = await fs.readFile(real);
  if (buf.subarray(0, 8192).includes(0)) return "binary file";
  return { content: buf.toString("utf8"), bytes: buf.length };
}

/**
 * Expands requested files and directories into a bounded list of readable text files.
 * Explicitly requested paths that are refused throw; files discovered while walking a
 * directory that are refused are reported in `skipped` instead.
 */
export async function collectFiles(
  requested: string[],
  roots: string[],
  limits: CollectLimits,
  extraDenied: string[] = [],
): Promise<{ files: ReviewFile[]; skipped: SkippedFile[] }> {
  const files: ReviewFile[] = [];
  const skipped: SkippedFile[] = [];
  const seen = new Set<string>();
  let total = 0;

  const addFile = async (real: string): Promise<void> => {
    if (seen.has(real)) return;
    seen.add(real);
    if (files.length >= limits.maxFiles) {
      skipped.push({ path: real, reason: `file limit (${limits.maxFiles}) reached` });
      return;
    }
    const res = await readTextFile(real, limits.maxFileBytes);
    if (typeof res === "string") {
      skipped.push({ path: real, reason: res });
      return;
    }
    if (total + res.bytes > limits.maxTotalBytes) {
      skipped.push({ path: real, reason: `total size limit (${limits.maxTotalBytes} bytes) reached` });
      return;
    }
    total += res.bytes;
    files.push({ path: real, content: redactSecretPatterns(res.content), bytes: res.bytes });
  };

  const walk = async (dir: string): Promise<void> => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const child = path.join(dir, e.name);
      if (e.isDirectory() && SKIPPED_WALK_DIRS.has(e.name)) continue;
      // Walking a repository must not pull in every worktree under .claude; ask for those paths by name.
      if (e.isDirectory() && e.name.toLowerCase() === CLAUDE_DIR) continue;
      let real: string;
      try {
        real = await checkPath(child, roots, extraDenied);
      } catch (err) {
        // Hidden dirs like .git are routine; don't clutter the report with them.
        if (!(e.isDirectory() && DENIED_DIR_SEGMENTS.has(e.name.toLowerCase()))) {
          skipped.push({ path: child, reason: (err as Error).message });
        }
        continue;
      }
      const st = await fs.stat(real);
      if (st.isDirectory()) await walk(real);
      else if (st.isFile()) await addFile(real);
    }
  };

  for (const p of requested) {
    const real = await checkPath(p, roots, extraDenied);
    const st = await fs.stat(real);
    if (st.isDirectory()) await walk(real);
    else await addFile(real);
  }
  return { files, skipped };
}
