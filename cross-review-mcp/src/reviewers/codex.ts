import fs from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.js";
import { ParseError, parseModelOutput } from "../parse.js";
import { baseChildEnv, runProcess, withBinDirOnPath } from "../runner.js";
import { MODEL_OUTPUT_JSON_SCHEMA } from "../schema.js";
import { ReviewerError, tail, type ReviewContext, type ReviewOutcome, type Reviewer } from "./types.js";

/**
 * Codex CLI in non-interactive mode (`codex exec`), signed in with ChatGPT (OAuth).
 *
 * - `--sandbox read-only`: commands the agent runs cannot write to disk or reach the network.
 * - `-c forced_login_method="chatgpt"`: refuse API-key auth even if one is configured.
 * - OPENAI_API_KEY / CODEX_API_KEY are never passed to the child (see baseChildEnv).
 * - `--output-schema`: Codex enforces the shared result schema on the final message.
 * - `-c approval_policy="never"`: never escalate out of the sandbox.
 * - `--ephemeral`: no session files are written for these one-off reviews.
 */
export class CodexReviewer implements Reviewer {
  readonly name = "codex" as const;
  readonly enforcesSchema = true;

  constructor(
    private readonly config: Config,
    private readonly parentEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  private env(): NodeJS.ProcessEnv {
    return withBinDirOnPath(baseChildEnv(this.parentEnv), this.config.codexBin);
  }

  buildArgs(workDir: string, schemaFile: string, outFile: string): string[] {
    const args = [
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--ephemeral",
      "--color",
      "never",
      "-c",
      'forced_login_method="chatgpt"',
      // exec cannot ask a human; with "never", commands the read-only sandbox blocks just fail.
      "-c",
      'approval_policy="never"',
      "--output-schema",
      schemaFile,
      "--output-last-message",
      outFile,
      "--cd",
      workDir,
    ];
    if (this.config.codexModel) args.push("--model", this.config.codexModel);
    args.push("-"); // prompt from stdin
    return args;
  }

  async review(ctx: ReviewContext): Promise<ReviewOutcome> {
    const schemaFile = path.join(ctx.workDir, "codex-output.schema.json");
    const outFile = path.join(ctx.workDir, "codex-last-message.json");
    await fs.writeFile(schemaFile, JSON.stringify(MODEL_OUTPUT_JSON_SCHEMA));

    const res = await runProcess({
      bin: this.config.codexBin,
      args: this.buildArgs(ctx.workDir, schemaFile, outFile),
      cwd: ctx.workDir,
      env: this.env(),
      stdin: ctx.prompt,
      timeoutMs: ctx.timeoutMs,
    });

    if (res.timedOut) {
      throw new ReviewerError(`Codex timed out after ${Math.round(ctx.timeoutMs / 1000)}s`, "timeout");
    }
    if (res.code !== 0) {
      const hint = /login|auth|401|unauthori[sz]ed/i.test(res.stderr)
        ? " Run `codex login` and sign in with ChatGPT."
        : "";
      throw new ReviewerError(`Codex exited with code ${res.code ?? res.signal}.${hint}\n${tail(res.stderr)}`);
    }

    let text: string;
    try {
      text = await fs.readFile(outFile, "utf8");
    } catch {
      text = res.stdout; // older CLIs print the final message to stdout
    }
    try {
      return { output: parseModelOutput(text), model: this.config.codexModel ?? null };
    } catch (e) {
      if (e instanceof ParseError) throw new ReviewerError(`Codex: ${e.message}`);
      throw e;
    }
  }

  async status(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await runProcess({
        bin: this.config.codexBin,
        args: ["login", "status"],
        cwd: process.cwd(),
        env: this.env(),
        timeoutMs: 15_000,
      });
      const text = `${res.stdout}\n${res.stderr}`.trim();
      if (res.code !== 0) return { ok: false, detail: `Not signed in. Run \`codex login\`. ${tail(text, 3)}` };
      if (/api key/i.test(text) && !/chatgpt/i.test(text)) {
        return { ok: false, detail: "Signed in with an API key; this server requires ChatGPT sign-in. Run `codex logout` then `codex login`." };
      }
      return { ok: true, detail: tail(text, 3) };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}
