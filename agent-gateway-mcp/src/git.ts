import fs from "node:fs/promises";
import path from "node:path";
import { checkPath, isWithin, PathAccessError, secretReason, type SkippedFile } from "./pathGuard.js";
import { baseChildEnv, runProcess } from "./runner.js";
import { redactSecretPatterns } from "./secrets.js";

export interface GitContext {
  bin: string;
  /** The server's environment; git gets the same minimal subset the agent CLIs get. */
  env: NodeJS.ProcessEnv;
}

export interface DiffRef {
  /** Absolute path of a checkout (or a directory inside one) within the allowed roots. */
  repo: string;
  /** Branch, tag or commit to compare against. The diff starts at its merge base with the head. */
  base: string;
  /** Branch, tag or commit to end at. Omitted: the working tree (tracked files, staged or not). */
  head?: string;
}

export interface ResolvedDiff {
  diff: string;
  repo: string;
  /** Commit the diff starts at. */
  base: string;
  /** Commit the diff ends at, or null for the working tree. */
  head: string | null;
  files: number;
  skipped: SkippedFile[];
}

const REF = /^[A-Za-z0-9_][A-Za-z0-9_./~^@{}+-]*$/;
const GIT_TIMEOUT_MS = 30_000;
/** More changed files than this is not a reviewable diff, and would not fit on a command line. */
const MAX_DIFF_FILES = 1_000;

async function git(ctx: GitContext, cwd: string, args: string[], opts: { signal?: AbortSignal; maxOutputBytes?: number } = {}) {
  const res = await runProcess({
    bin: ctx.bin,
    // No pager, no file system monitor, no hooks, and pathspecs taken literally: nothing the
    // repository's own configuration names is started by these read-only commands.
    args: ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    cwd,
    env: baseChildEnv(ctx.env, { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }),
    timeoutMs: GIT_TIMEOUT_MS,
    signal: opts.signal,
    maxOutputBytes: opts.maxOutputBytes,
  });
  if (res.timedOut) throw new PathAccessError(`git ${args[0]} timed out`);
  return res;
}

async function toplevel(ctx: GitContext, dir: string, signal?: AbortSignal): Promise<string> {
  const res = await git(ctx, dir, ["rev-parse", "--show-toplevel"], { signal });
  const top = res.stdout.trim();
  if (res.code !== 0 || !top) throw new PathAccessError(`Not a git checkout: ${dir}`);
  return fs.realpath(top);
}

async function commit(ctx: GitContext, repo: string, ref: string, signal?: AbortSignal): Promise<string> {
  if (ref.length > 200 || !REF.test(ref) || ref.includes("..")) {
    throw new PathAccessError(`Not a usable branch, tag or commit name: ${JSON.stringify(ref.slice(0, 80))}`);
  }
  const res = await git(ctx, repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { signal });
  const sha = res.stdout.trim();
  if (res.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new PathAccessError(`Unknown branch, tag or commit: ${ref}`);
  return sha;
}

/**
 * Produces the diff a `diffRef` names, so the caller does not have to paste it. The gateway
 * runs git itself and applies the same rules as for `paths`: the checkout must be inside the
 * allowed roots, changes to secret-looking files are left out and reported, secret-shaped
 * strings are masked, and the size is bounded.
 */
export async function resolveDiff(
  ref: DiffRef,
  ctx: GitContext,
  roots: string[],
  deniedPaths: string[],
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ResolvedDiff> {
  const requested = await checkPath(ref.repo, roots, deniedPaths);
  if (!(await fs.stat(requested)).isDirectory()) throw new PathAccessError(`diffRef.repo must be a directory: ${ref.repo}`);
  const repo = await checkPath(await toplevel(ctx, requested, signal), roots, deniedPaths);

  const baseCommit = await commit(ctx, repo, ref.base, signal);
  const headCommit = ref.head === undefined ? null : await commit(ctx, repo, ref.head, signal);
  const merge = await git(ctx, repo, ["merge-base", baseCommit, headCommit ?? "HEAD"], { signal });
  // Unrelated histories (or no commit yet on HEAD) have no merge base; compare with the base itself.
  const from = merge.code === 0 && merge.stdout.trim() ? merge.stdout.trim() : baseCommit;
  const range = headCommit ? [from, headCommit] : [from];
  const diffArgs = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

  const names = await git(ctx, repo, [...diffArgs, "--name-only", "-z", ...range, "--"], { signal });
  if (names.code !== 0) throw new PathAccessError(`git diff failed: ${names.stderr.trim().split("\n").at(-1) ?? ""}`);
  const changed = names.stdout.split("\0").filter(Boolean);
  if (changed.length > MAX_DIFF_FILES) {
    throw new PathAccessError(`The diff touches ${changed.length} files (limit ${MAX_DIFF_FILES}). Narrow base and head.`);
  }
  const skipped: SkippedFile[] = [];
  const kept = changed.filter((name) => {
    const absolute = path.join(repo, name);
    const reason = secretReason(absolute) ?? (deniedPaths.some((entry) => isWithin(absolute, entry)) ? "secret file" : null);
    if (reason) skipped.push({ path: absolute, reason: `left out of the diff: ${reason}` });
    return !reason;
  });
  if (kept.length === 0) return { diff: "", repo, base: from, head: headCommit, files: 0, skipped };

  const out = await git(ctx, repo, [...diffArgs, ...range, "--", ...kept], { signal, maxOutputBytes: maxBytes + 1 });
  if (out.code !== 0) throw new PathAccessError(`git diff failed: ${out.stderr.trim().split("\n").at(-1) ?? ""}`);
  if (Buffer.byteLength(out.stdout) > maxBytes) {
    throw new PathAccessError(`The diff is larger than ${maxBytes} bytes. Narrow base and head, or review part of it with paths.`);
  }
  return { diff: redactSecretPatterns(out.stdout), repo, base: from, head: headCommit, files: kept.length, skipped };
}

/**
 * Confirms that `workspace` is the root of a linked git worktree whose main checkout lies inside
 * one of `repoRoots`, and returns that main checkout. A main checkout itself is refused: write
 * delegation only ever happens in a worktree that was created for it.
 */
export async function linkedWorktree(workspace: string, repoRoots: readonly string[], ctx: GitContext, signal?: AbortSignal): Promise<string> {
  const refuse = (why: string) => new PathAccessError(`The workspace ${why}. Create a worktree with \`git worktree add\` and pass its root.`);
  let top: string;
  try {
    top = await toplevel(ctx, workspace, signal);
  } catch {
    throw refuse("is not a git worktree");
  }
  if (top !== workspace) throw refuse("is not the root of its worktree");
  const dirs = await git(ctx, workspace, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { signal });
  const [gitDir, commonDir] = dirs.stdout.trim().split("\n");
  if (dirs.code !== 0 || !gitDir || !commonDir) throw refuse("is not a git worktree");
  if ((await fs.realpath(gitDir)) === (await fs.realpath(commonDir))) throw refuse("is a main checkout, not a linked worktree");

  // The repository must list this worktree too; a directory that merely points at a repository is not one.
  const list = await git(ctx, workspace, ["worktree", "list", "--porcelain", "-z"], { signal });
  if (list.code !== 0) throw refuse("could not be checked against its repository");
  const entries = list.stdout.split("\0").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  const real = await Promise.all(entries.map((entry) => fs.realpath(entry).catch(() => entry)));
  const main = real[0];
  if (!main || main === workspace || !real.slice(1).includes(workspace)) throw refuse("is not registered as a linked worktree of its repository");
  if (!repoRoots.some((root) => isWithin(main, root))) {
    throw new PathAccessError(
      `The repository ${main} is not inside AGENT_GATEWAY_WORKTREE_REPOS (${repoRoots.join(", ") || "not set"}), so its worktrees are not writable.`,
    );
  }
  return main;
}

/** `git status --porcelain` of a workspace after a write task, bounded. Null when it is not a checkout. */
export async function workspaceChanges(workspace: string, ctx: GitContext): Promise<{ files: string[]; truncated: boolean } | null> {
  try {
    const res = await git(ctx, workspace, ["status", "--porcelain", "--untracked-files=all"], { maxOutputBytes: 200_000 });
    if (res.code !== 0) return null;
    const lines = res.stdout.split("\n").filter(Boolean);
    return { files: lines.slice(0, 200), truncated: lines.length > 200 };
  } catch {
    return null;
  }
}
