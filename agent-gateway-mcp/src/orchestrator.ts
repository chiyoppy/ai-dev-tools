import path from "node:path";
import type { Config } from "./config.js";
import { collectFiles, PathAccessError } from "./pathGuard.js";
import { buildPrompt, type PromptInput } from "./prompt.js";
import type { Redactor } from "./secrets.js";
import type { Comparison, CrossReviewOutput, Finding, ReviewerName, ReviewerResult } from "./schema.js";
import { ReviewerError } from "./adapters/types.js";
import type { AgentProfile, AgentRegistry, ReviewAgentId } from "./registry.js";

export interface CrossReviewRequest {
  mode: PromptInput["mode"];
  kind?: PromptInput["kind"];
  paths: string[];
  instructions?: string;
  diff?: string;
  claim?: string;
  reviewers?: ReviewerName[];
  agents?: ReviewAgentId[];
  timeoutSec?: number;
}

export interface Deps {
  config: Config;
  /** Realpath-resolved allowlist. */
  roots: string[];
  registry: AgentRegistry;
  deniedPaths: string[];
  redactor: Redactor;
  log: (msg: string) => void;
}

/** Findings this many lines apart in the same file count as the same issue. */
const LINE_TOLERANCE = 3;

function sameIssue(a: Finding, b: Finding): boolean {
  if (path.normalize(a.file) !== path.normalize(b.file)) return false;
  if (a.line === null || b.line === null) return a.line === b.line;
  return Math.abs(a.line - b.line) <= LINE_TOLERANCE;
}

export function compareFindings(codex: ReviewerResult | undefined, gemini: ReviewerResult | undefined): Comparison | null {
  if (codex?.status !== "ok" || gemini?.status !== "ok") return null;
  const remaining = [...gemini.findings];
  const agreed: Comparison["agreed"] = [];
  const codexOnly: Finding[] = [];
  for (const c of codex.findings) {
    const idx = remaining.findIndex((g) => sameIssue(c, g));
    if (idx === -1) {
      codexOnly.push(c);
      continue;
    }
    const [g] = remaining.splice(idx, 1);
    agreed.push({ file: c.file, line: c.line, codex: c, gemini: g! });
  }
  return {
    agreed,
    codexOnly,
    geminiOnly: remaining,
    verdicts: { codex: codex.verdict, gemini: gemini.verdict, agree: codex.verdict === gemini.verdict },
  };
}

async function runOne(profile: AgentProfile & { reviewer: ReviewerName }, prompt: string, timeoutMs: number, deps: Deps, signal?: AbortSignal): Promise<ReviewerResult> {
  const started = Date.now();
  const result = await deps.registry.execute(profile, { kind: "review", prompt, timeoutMs, permission: "read-only", signal });
  if (!("output" in result)) throw new ReviewerError("The adapter did not return a review report.");
  const { output } = result;
  return {
    reviewer: profile.reviewer,
    status: "ok",
    durationMs: Date.now() - started,
    model: profile.model,
    summary: output.summary,
    verdict: output.verdict,
    findings: output.findings,
    error: null,
  };
}

export async function runCrossReview(req: CrossReviewRequest, deps: Deps, signal?: AbortSignal): Promise<CrossReviewOutput> {
  signal?.throwIfAborted();
  const { config } = deps;
  const hasStandaloneClaim = req.mode === "cross_check" && Boolean(req.claim?.trim()) && req.paths.length === 0;
  if (!hasStandaloneClaim && req.paths.length === 0 && !req.diff?.trim()) {
    throw new PathAccessError("Give at least one path or a diff to review.");
  }

  const { files, skipped } = await collectFiles(req.paths, deps.roots, config, deps.deniedPaths);
  if (!hasStandaloneClaim && files.length === 0 && !req.diff?.trim()) {
    throw new PathAccessError(
      `No readable files to review. Skipped: ${skipped.map((s) => `${s.path} (${s.reason})`).join("; ") || "none"}`,
    );
  }

  const active = deps.registry.reviewAgents(req.agents, req.reviewers);
  const wanted = new Set(active.map((profile) => profile.reviewer));
  const timeoutMs = req.timeoutSec ? req.timeoutSec * 1000 : config.defaultTimeoutMs;
  const input: PromptInput = { mode: req.mode, kind: req.kind, files, instructions: req.instructions, diff: req.diff, claim: req.claim };
  const prompt = (profile: AgentProfile) => deps.redactor.redact(buildPrompt(input, { inlineSchema: !profile.adapter.enforcesSchema }));

  deps.log(`${req.mode}: ${files.length} file(s), agents=${active.map((profile) => profile.id).join(",")}`);

  // Both reviewers run at once; one failing or timing out never discards the other's result.
  const startedAt = Date.now();
  const finishedAt: number[] = [];
  const settled = await Promise.allSettled(
    active.map((r, i) => runOne(r, prompt(r), timeoutMs, deps, signal).finally(() => (finishedAt[i] = Date.now()))),
  );

  const results: ReviewerResult[] = settled.map((s, i) => {
    const reviewer = active[i]!;
    if (s.status === "fulfilled") return s.value;
    const err = s.reason as unknown;
    const kind = err instanceof ReviewerError ? err.kind : "error";
    const message = err instanceof Error ? err.message : String(err);
    deps.log(`${reviewer.reviewer} failed (${kind}): ${message}`);
    return {
      reviewer: reviewer.reviewer,
      status: kind,
      durationMs: (finishedAt[i] ?? Date.now()) - startedAt,
      model: null,
      summary: null,
      verdict: null,
      findings: [],
      error: message,
    };
  });

  for (const name of ["codex", "gemini"] as const) {
    if (!wanted.has(name)) {
      results.push({ reviewer: name, status: "skipped", durationMs: 0, model: null, summary: null, verdict: null, findings: [], error: null });
    }
  }

  const byName = (n: ReviewerName) => results.find((r) => r.reviewer === n);
  const out: CrossReviewOutput = {
    results,
    comparison: compareFindings(byName("codex"), byName("gemini")),
    files: files.map((f) => f.path),
    skipped,
  };
  return deps.redactor.redactDeep(out);
}
