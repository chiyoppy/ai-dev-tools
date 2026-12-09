import os from "node:os";
import path from "node:path";
import type { Config } from "../config.js";
import { checkPath } from "../pathGuard.js";
import { errorText, parseAgyResult } from "../reviewers/agy.js";
import { tail } from "../reviewers/types.js";
import { baseChildEnv, runProcess, withBinDirOnPath } from "../runner.js";
import type { Redactor } from "../secrets.js";

/**
 * Runs one self-contained task as a subagent in the Antigravity CLI (`agy`), on a
 * model the user's Google plan includes (by default Claude Opus), so the work does
 * not count against the caller's own Claude usage limits.
 *
 * Terms (https://antigravity.google/docs/faq/): running the unmodified CLI headless
 * and calling it as a tool or subagent from another harness are allowed; using its
 * OAuth tokens in other software, or using it as a raw model proxy for an outside
 * agent loop, is not. So:
 * - the installed `agy` binary runs as is; its credentials are never read or passed;
 * - each call is one complete task that agy carries out itself with its own tools
 *   (reading files in the working directory, and editing them when allowed), then
 *   ends. No conversation is continued and no tools from the caller are offered.
 *
 * Read-only by default (`--mode plan`). With `allowWrites`, `--mode accept-edits`
 * lets it edit files in the working directory. Shell commands, MCP tools and URLs
 * are always denied, and secret locations in the home directory are denied for
 * reading and writing, through per-run `--settings` deny rules (deny wins over the
 * user's own allow rules).
 */

export interface SubagentRequest {
  task: string;
  /** Absolute directory agy works in. Must be inside the allowed directories. */
  cwd: string;
  allowWrites?: boolean;
  timeoutSec?: number;
}

export interface SubagentResult {
  status: string;
  response: string;
  model: string | null;
  effort: string | null;
  mode: "plan" | "accept-edits";
  cwd: string;
  conversationId: string | null;
  durationSeconds: number | null;
  usage: unknown;
  deniedActions: unknown[];
}

export class SubagentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubagentError";
  }
}

/** Home-directory locations that hold credentials. Denied for reading and writing. */
const SECRET_HOME_DIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".codex",
  ".gemini",
  ".claude",
  ".config",
  ".1password",
  ".password-store",
  ".netrc",
  ".npmrc",
  ".git-credentials",
  "Library/Keychains",
  "Library/Application Support",
];

export function subagentSettings(home: string, allowWrites: boolean, extraDenied: string[] = []): string {
  const secret = [...SECRET_HOME_DIRS.map((d) => path.join(home, d)), ...extraDenied];
  const deny = [
    "command(*)",
    "mcp(*)",
    "read_url(*)",
    "execute_url(*)",
    ...secret.map((p) => `read_file(${p})`),
    ...secret.map((p) => `write_file(${p})`),
  ];
  if (!allowWrites) deny.push("write_file(*)");
  return JSON.stringify({ permissions: { deny } });
}

export function buildSubagentArgs(config: Config, settings: string, allowWrites: boolean, timeoutMs: number): string[] {
  const printTimeoutSec = Math.max(10, Math.floor(timeoutMs / 1000) - 5);
  const args = [
    "-p=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--mode",
    allowWrites ? "accept-edits" : "plan",
    "--settings",
    settings,
    "--print-timeout",
    `${printTimeoutSec}s`,
  ];
  if (config.agySubagentModel) args.push("--model", config.agySubagentModel);
  if (config.agySubagentEffort) args.push("--effort", config.agySubagentEffort);
  if (config.agySandbox) args.push("--sandbox");
  return args;
}

function wrapTask(task: string, cwd: string, allowWrites: boolean): string {
  const rules = allowWrites
    ? "You may read and edit files inside the working directory. Do not touch files outside it."
    : "This is a read-only task: read and search files, but do not create, edit or delete anything.";
  return [
    `You are running as a subagent. Complete the task below on your own and end with a final answer for the caller.`,
    `Working directory: ${cwd}`,
    rules,
    "Shell commands, MCP tools and web access are not available. If the task needs them, say what is missing in your answer instead of trying.",
    "In your final answer, report what you found or did, list any files you changed with a one-line summary each, and note anything left undone.",
    "",
    "TASK:",
    task,
  ].join("\n");
}

export async function runAgySubagent(
  req: SubagentRequest,
  deps: { config: Config; roots: string[]; extraDenied: string[]; redactor: Redactor; env?: NodeJS.ProcessEnv },
): Promise<SubagentResult> {
  const { config, redactor } = deps;
  const parentEnv = deps.env ?? process.env;
  if (!req.task.trim()) throw new SubagentError("task is empty");
  let cwd: string;
  try {
    cwd = await checkPath(req.cwd, deps.roots, deps.extraDenied);
  } catch (e) {
    throw new SubagentError((e as Error).message);
  }
  const allowWrites = req.allowWrites === true;
  const timeoutMs = (req.timeoutSec ?? config.agySubagentTimeoutSec) * 1000;
  const home = parentEnv.HOME?.trim() || os.homedir();
  const settings = subagentSettings(home, allowWrites, deps.extraDenied);
  const env = withBinDirOnPath(baseChildEnv(parentEnv), config.agyBin);

  const res = await runProcess({
    bin: config.agyBin,
    args: buildSubagentArgs(config, settings, allowWrites, timeoutMs),
    cwd,
    env,
    stdin: `${JSON.stringify({ event: "user", message: { content: wrapTask(req.task, cwd, allowWrites) } })}\n`,
    timeoutMs,
  });

  if (res.timedOut) throw new SubagentError(`agy subagent timed out after ${Math.round(timeoutMs / 1000)}s`);
  const envelope = parseAgyResult(res.stdout) ?? parseAgyResult(res.stderr);
  const status = typeof envelope?.status === "string" ? envelope.status.toUpperCase() : undefined;
  if (res.code !== 0 || (status && status !== "SUCCESS") || envelope?.error) {
    const msg = errorText(envelope?.error) ?? tail(res.stderr || res.stdout);
    throw new SubagentError(redactor.redact(`agy subagent failed (exit ${res.code ?? res.signal}${status ? `, status ${status}` : ""}): ${msg}`));
  }
  if (!envelope) throw new SubagentError(redactor.redact(`agy returned unexpected output: ${tail(res.stdout || res.stderr, 4)}`));

  const response = typeof envelope.response === "string" ? envelope.response : "";
  const deniedActions = Array.isArray(envelope.denied_actions) ? envelope.denied_actions : [];
  if (!response.trim() && deniedActions.length === 0) {
    throw new SubagentError(redactor.redact(`agy returned an empty response. ${tail(res.stderr, 3)}`.trim()));
  }
  const duration = (envelope as { duration_seconds?: unknown }).duration_seconds;
  return {
    status: status ?? "SUCCESS",
    response: redactor.redact(response),
    model: config.agySubagentModel ?? null,
    effort: config.agySubagentEffort ?? null,
    mode: allowWrites ? "accept-edits" : "plan",
    cwd,
    conversationId: typeof envelope.conversation_id === "string" ? envelope.conversation_id : null,
    durationSeconds: typeof duration === "number" ? duration : null,
    usage: envelope.usage ?? null,
    deniedActions,
  };
}
