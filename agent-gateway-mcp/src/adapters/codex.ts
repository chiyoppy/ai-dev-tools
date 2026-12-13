import fs from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.js";
import { WORKSPACE_DENY_PATTERNS } from "../pathGuard.js";
import { ParseError, parseModelOutput } from "../parse.js";
import { MODEL_OUTPUT_JSON_SCHEMA } from "../schema.js";
import { CliAdapter, ReviewerError, tail, type AgentAdapter, type AgentOutcome, type AgentStatus, type AgentTask } from "./types.js";

/** A model server on this machine that Codex drives in place of OpenAI. */
export interface LocalProvider {
  baseUrl: string;
  model: string;
  effort: string;
  contextTokens: number;
}

export class CodexAdapter extends CliAdapter implements AgentAdapter {
  readonly enforcesSchema = true;
  readonly runsCommands = true;

  private readonly name: string;

  constructor(private readonly config: Config, env: NodeJS.ProcessEnv, private readonly local?: LocalProvider) {
    super(config.codexBin, env);
    this.name = local ? "The local model (in Codex)" : "Codex";
  }

  async execute(task: AgentTask): Promise<AgentOutcome> {
    const outFile = path.join(task.workDir, "last-message");
    const args = [
      "exec", "--strict-config", "--skip-git-repo-check", "--ephemeral", "--color", "never",
      "--ignore-user-config", "--ignore-rules", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
      "-c", 'approval_policy="never"',
      ...this.providerArgs(),
      "-c", 'web_search="disabled"',
      "-c", "mcp_servers={}",
      "--model", task.model ?? this.local?.model ?? this.config.codexModel,
      "--output-last-message", outFile,
      "--cd", task.workDir,
    ];
    const effort = task.effort ?? this.local?.effort ?? this.config.codexEffort;
    if (effort !== "default") args.push("-c", `model_reasoning_effort="${effort}"`);
    if (task.permission === "workspace-write") {
      const denied = WORKSPACE_DENY_PATTERNS.map((pattern) => `${JSON.stringify(pattern)}="deny"`).join(",");
      const deniedPaths = task.deniedPaths.map((entry) => `,${JSON.stringify(entry)}="deny"`).join("");
      args.push(
        "--add-dir", task.workspace,
        "-c", 'default_permissions="agent_gateway"',
        "-c", `permissions.agent_gateway.filesystem={":minimal"="read",":workspace_roots"={"."="write",${denied}}${deniedPaths}}`,
        "-c", "permissions.agent_gateway.network={enabled=false}",
      );
    } else {
      args.push("--sandbox", "read-only", "--disable", "shell_tool", "--disable", "unified_exec");
    }

    if (task.kind === "review") {
      const schemaFile = path.join(task.workDir, "review.schema.json");
      await fs.writeFile(schemaFile, JSON.stringify(MODEL_OUTPUT_JSON_SCHEMA));
      args.push("--output-schema", schemaFile);
    }
    // Codex starts itself again inside its sandbox, which refuses a symlink such as Homebrew's /opt/homebrew/bin/codex.
    const bin = task.permission === "workspace-write" && path.isAbsolute(this.config.codexBin)
      ? await fs.realpath(this.config.codexBin).catch(() => undefined) : undefined;
    const res = await this.run({ bin, args: [...args, "-"], cwd: task.workDir, stdin: task.prompt, timeoutMs: task.timeoutMs, signal: task.signal });
    if (res.timedOut) {
      throw new ReviewerError(`${this.name} timed out after ${Math.round(task.timeoutMs / 1000)}s`, "timeout");
    }
    if (res.code !== 0) {
      const hint = !this.local && /login|auth|401|unauthori[sz]ed/i.test(res.stderr)
        ? " Run `codex login` and sign in with ChatGPT." : "";
      throw new ReviewerError(`${this.name} exited with code ${res.code ?? res.signal}.${hint}\n${tail(res.stderr)}`);
    }

    const response = await fs.readFile(outFile, "utf8").catch(() => res.stdout);
    if (task.kind === "delegate") {
      if (!response.trim()) throw new ReviewerError(`${this.name} returned an empty response.`);
      return { response };
    }
    try {
      return { output: parseModelOutput(response) };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Codex: ${e.message}`);
      throw e;
    }
  }

  private providerArgs(): string[] {
    if (!this.local) return ["-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"'];
    const { baseUrl, contextTokens } = this.local;
    return [
      "-c", 'model_provider="agent_gateway_local"',
      "-c", `model_providers.agent_gateway_local={name="Ollama",base_url=${JSON.stringify(baseUrl)},wire_api="responses"}`,
      "-c", `model_context_window=${contextTokens}`,
      "-c", "analytics.enabled=false",
    ];
  }

  async status(workDir: string): Promise<AgentStatus> {
    try {
      const res = await this.run({ args: ["login", "status"], cwd: workDir, timeoutMs: 15_000 });
      const response = `${res.stdout}\n${res.stderr}`;
      if (res.timedOut || res.code !== 0 || !/logged in using chatgpt/i.test(response)) {
        return { ok: false, authentication: "unavailable", detail: "ChatGPT sign-in could not be verified. Run `codex login`." };
      }
      return { ok: true, authentication: "verified", detail: "Signed in with ChatGPT." };
    } catch (e) {
      return { ok: false, authentication: "unavailable", detail: (e as Error).message };
    }
  }
}
