import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentLock } from "../src/agentLock.js";
import { loadConfig } from "../src/config.js";
import { runCrossReview } from "../src/orchestrator.js";
import { createServer } from "../src/server.js";
import type { CrossReviewOutput } from "../src/schema.js";

const bin = new URL("./fixtures/bin/", import.meta.url).pathname;
const secret = "synthetic-secret-from-env";
let tmp: string;
let root: string;
let workspace: string;
let file: string;
let outsideLink: string;
const clients: Client[] = [];

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gateway-test-")));
  root = path.join(tmp, "repo");
  workspace = path.join(root, "checkout");
  await fs.mkdir(workspace, { recursive: true });
  file = path.join(root, "main.ts");
  await fs.writeFile(file, `line1\nline2\nconst x = undefined.y;\n${secret}\n`);
  await fs.writeFile(path.join(root, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n");
  await fs.writeFile(path.join(root, "gemini.env"), "legacy key");
  outsideLink = path.join(root, "outside");
  await fs.symlink(tmp, outsideLink);
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENAI_API_KEY: secret,
    GEMINI_API_KEY: secret,
    AGENT_GATEWAY_ALLOWED_ROOTS: root,
    CODEX_BIN: path.join(bin, "fake-codex.mjs"),
    AGY_BIN: path.join(bin, "fake-agy.mjs"),
    AGENT_GATEWAY_LOCK_DIR: path.join(tmp, "locks"),
    // Nothing listens here, so no test reaches an Ollama that happens to run on this machine.
    LOCAL_BASE_URL: "http://127.0.0.1:9",
    ...extra,
  };
}

async function connect(options = env()) {
  const { server } = await createServer({ config: loadConfig(options), env: options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("review gateway", () => {
  it("lists the four tools and keeps the temporary aliases configurable", async () => {
    for (const legacy of ["1", "0"]) {
      const client = await connect(env({ AGENT_GATEWAY_LEGACY_TOOLS: legacy }));
      const expected = ["cross_check", "delegate", "review", "status"];
      if (legacy === "1") expected.push("cross_review", "cross_review_status");
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(expected.sort());
    }
  });

  it("runs both default agents, compares reports and preserves compatibility", async () => {
    const client = await connect();
    for (const name of ["review", "cross_review"]) {
      const response = await client.callTool({ name, arguments: { paths: [root] } });
      expect(response.isError).toBeFalsy();
      const out = response.structuredContent as CrossReviewOutput;
      expect(out.files).toEqual([file]);
      expect(out.results.map(({ status, model }) => ({ status, model }))).toEqual([
        { status: "ok", model: "gpt-6.2-sol" }, { status: "ok", model: "gemini-4-neon-high" },
      ]);
      expect(out.comparison!.agreed).toHaveLength(1);
      expect(out.comparison!.codexOnly.map((finding) => finding.title)).toEqual(["Codex only"]);
      expect(out.comparison!.geminiOnly.map((finding) => finding.title)).toEqual(["Gemini only"]);
      expect(out.comparison!.verdicts.agree).toBe(true);
      expect(JSON.stringify(response)).not.toContain(secret);
    }
  });

  it("accepts a claim without files and selects the requested agent", async () => {
    const client = await connect();
    const response = await client.callTool({ name: "cross_check", arguments: { claim: "Review this hypothesis.", agents: ["antigravity"] } });
    const out = response.structuredContent as CrossReviewOutput;
    expect(out.files).toEqual([]);
    expect(out.results).toMatchObject([{ reviewer: "gemini", status: "ok" }, { reviewer: "codex", status: "skipped" }]);
  });

  it("refuses secret paths and paths outside allowed roots", async () => {
    const client = await connect();
    for (const refused of [path.join(root, ".env"), path.join(root, "gemini.env"), path.join(root, "id_ed25519"), "/etc/passwd"]) {
      for (const name of ["review", "delegate"]) {
        const response = await client.callTool({ name, arguments: { paths: [refused], ...(name === "delegate" ? { task: "Inspect." } : {}) } });
        expect(response.isError, refused).toBe(true);
      }
    }
  });

  it.each([
    ["fake-agy-nologin.mjs", "sign in"],
    ["fake-agy-denied.mjs", "empty response"],
  ])("retains a partial result when %s fails", async (fixture, hint) => {
    const client = await connect(env({ AGY_BIN: path.join(bin, fixture) }));
    const response = await client.callTool({ name: "review", arguments: { paths: [file] } });
    const out = response.structuredContent as CrossReviewOutput;
    expect(out.results[0]!.status).toBe("ok");
    expect(out.results[1]).toMatchObject({ reviewer: "gemini", status: "error" });
    expect(out.results[1]!.error).toContain(hint);
    expect(out.comparison).toBeNull();
  });

  it("parses unstructured Antigravity output and accepts the legacy reviewer selector", async () => {
    const client = await connect(env({ AGY_BIN: path.join(bin, "fake-agy-text.mjs"), AGY_JSON_SCHEMA: "0" }));
    const response = await client.callTool({ name: "review", arguments: { paths: [file], reviewers: ["gemini"] } });
    const out = response.structuredContent as CrossReviewOutput;
    expect(out.results[0]).toMatchObject({ reviewer: "gemini", status: "ok" });
    expect(out.results[0]!.findings).toHaveLength(2);
  });

  it("queues concurrent reviews of the same agents instead of failing", async () => {
    const options = env();
    const { deps } = await createServer({ config: loadConfig(options), env: options });
    const outs = await Promise.all([1, 2, 3].map(() => runCrossReview({ mode: "review", paths: [file] }, deps)));
    for (const out of outs) expect(out.results.map((item) => item.status)).toEqual(["ok", "ok"]);
  });

  it("times out one agent and retains the other report", async () => {
    const options = env({ CODEX_BIN: path.join(bin, "fake-codex-slow.mjs") });
    const { deps } = await createServer({ config: loadConfig(options), env: options });
    const out = await runCrossReview({ mode: "review", paths: [file], timeoutSec: 1 }, deps);
    expect(out.results.map((item) => item.status)).toEqual(["timeout", "ok"]);
  });

  it("shows profile defaults and distinguishes auth verification from installation", async () => {
    const client = await connect();
    const response = await client.callTool({ name: "status", arguments: {} });
    expect(response.structuredContent).toMatchObject({
      defaultReview: ["codex", "antigravity"], writableRoots: [], worktreeRepos: [],
      agents: [
        { id: "codex", effort: "medium", maxConcurrency: 2, permissions: ["read-only", "workspace-write"], connection: { authentication: "verified" } },
        { id: "antigravity", effort: "high", maxConcurrency: 2, permissions: ["read-only", "workspace-write"], connection: { authentication: "unverified" } },
        { id: "antigravity-opus", model: "claude-opus-5-5-high", effort: "high", connection: { ok: true } },
        // The test env sets OPENAI_API_KEY and GEMINI_API_KEY but no ANTHROPIC_API_KEY.
        { id: "openai-api", backend: "api", optional: true, model: "gpt-6.3-astra", permissions: ["read-only"], connection: { ok: true, authentication: "unverified" } },
        { id: "gemini-api", backend: "api", optional: true, model: "gemini-4-neon", permissions: ["read-only"], connection: { ok: true } },
        { id: "claude-api", backend: "api", optional: true, model: "claude-opus-5-5", effort: "high", connection: { ok: false, authentication: "unavailable" } },
        { id: "local", model: "qwen3.8:27b", optional: true, maxConcurrency: 1, connection: { ok: false, detail: expect.stringContaining("ollama serve") } },
      ],
    });
    expect(JSON.stringify(response)).not.toContain(secret);
  });
});

describe("delegation", () => {
  it("defaults to read-only with either profile", async () => {
    const client = await connect();
    for (const agent of ["codex", "antigravity"]) {
      const response = await client.callTool({ name: "delegate", arguments: { task: "Summarize the file.", paths: [file], agent } });
      expect(response.structuredContent).toMatchObject({ agent, permission: "read-only", status: "ok" });
    }
  });

  it("runs Claude Opus through agy for delegate only", async () => {
    const client = await connect();
    const response = await client.callTool({ name: "delegate", arguments: { task: "Summarize the file.", paths: [file], agent: "antigravity-opus" } });
    expect(response.structuredContent).toMatchObject({
      agent: "antigravity-opus", model: "claude-opus-5-5-high", permission: "read-only", status: "ok",
      response: "Delegated analysis by claude-opus-5-5-high.",
    });
    const write = await client.callTool({ name: "delegate", arguments: { task: "Edit.", agent: "antigravity-opus", permission: "workspace-write", workspace } });
    expect(write.isError).toBe(true);
    const review = await client.callTool({ name: "review", arguments: { paths: [file], agents: ["antigravity-opus"] } });
    expect(review.isError).toBe(true);
  });

  it("does not start a queued write after the MCP caller times out", async () => {
    const lockDir = path.join(tmp, "cancel-locks");
    const target = await fs.mkdtemp(path.join(root, "cancel-workspace-"));
    const client = await connect(env({ AGENT_GATEWAY_LOCK_DIR: lockDir, AGENT_GATEWAY_WRITABLE_ROOTS: target, AGENT_GATEWAY_MAX_CONCURRENCY: "1" }));
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const active = new AgentLock(lockDir).run("codex", 1_000, async () => {
      entered();
      await hold;
    }, { required: true });

    try {
      await locked;
      const args = { task: "Write a test artifact.", permission: "workspace-write", workspace: target };
      await expect(client.callTool({ name: "delegate", arguments: args }, undefined, { timeout: 100 }))
        .rejects.toThrow(/timed? ?out|timeout/i);
      release();
      await active;

      // A subsequent request through the same queue must complete without the cancelled write.
      const read = await client.callTool({ name: "delegate", arguments: { task: "Summarize the file.", paths: [file] } });
      expect(read.structuredContent).toMatchObject({ status: "ok" });
      await expect(fs.access(path.join(target, "changed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      await active;
    }
  });

  it("returns a retryable error without writing when the lock directory is unavailable", async () => {
    const target = await fs.mkdtemp(path.join(root, "lock-failure-workspace-"));
    const client = await connect(env({ AGENT_GATEWAY_LOCK_DIR: file, AGENT_GATEWAY_WRITABLE_ROOTS: target }));
    const result = await client.callTool({
      name: "delegate",
      arguments: { task: "Write a test artifact.", permission: "workspace-write", workspace: target },
    });
    expect(result.structuredContent).toMatchObject({ status: "error", error: expect.stringContaining("Retry") });
    await expect(fs.access(path.join(target, "changed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires a separately enabled workspace, exact root and compatible adapter", async () => {
    const disabled = await connect();
    const enabled = await connect(env({ AGENT_GATEWAY_WRITABLE_ROOTS: workspace }));
    const args = { task: "Write a test artifact.", permission: "workspace-write", workspace };
    expect((await disabled.callTool({ name: "delegate", arguments: args })).isError).toBe(true);
    for (const denied of [
      { ...args, workspace: undefined }, { ...args, workspace: root }, { ...args, workspace: outsideLink },
      { ...args, paths: [file] },
    ]) {
      expect((await enabled.callTool({ name: "delegate", arguments: denied })).isError).toBe(true);
    }
    const agyOff = await connect(env({ AGENT_GATEWAY_WRITABLE_ROOTS: workspace, AGY_WORKSPACE_WRITE: "0" }));
    expect((await agyOff.callTool({ name: "delegate", arguments: { ...args, agent: "antigravity" } })).isError).toBe(true);
    expect((await enabled.callTool({ name: "delegate", arguments: args })).structuredContent)
      .toMatchObject({ permission: "workspace-write", status: "ok" });
    expect(await fs.readFile(path.join(workspace, "changed.txt"), "utf8")).toBe("delegated\n");
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
}

/** A repository under the allowed root with one commit on main, and a linked worktree next to it. */
async function repository(name: string) {
  const repo = path.join(root, name);
  const worktree = path.join(root, `${name}-worktree`);
  await fs.mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "app.ts"), "export const a = 1;\n");
  await fs.writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "worktree", "add", "-q", "-b", `${name}-work`, worktree);
  return { repo, worktree };
}

describe("diffRef", () => {
  it("takes the diff from git, leaves out secret files and masks secrets", async () => {
    const { repo } = await repository("diff-repo");
    await fs.writeFile(path.join(repo, "app.ts"), `export const a = 2;\nconst k = "${secret}";\n`);
    await fs.writeFile(path.join(repo, "prod.env"), "TOKEN=1\n");
    git(repo, "add", "-f", "prod.env");
    const client = await connect();
    const response = await client.callTool({ name: "review", arguments: { paths: [], diffRef: { repo, base: "main" } } });
    expect(response.isError).toBeFalsy();
    const out = response.structuredContent as CrossReviewOutput;
    // The stand-ins fail the run if the env secret reaches the prompt.
    expect(out.results.map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(out.diffRef).toMatchObject({ repo, head: null, files: 1 });
    expect(out.skipped).toEqual([{ path: path.join(repo, "prod.env"), reason: expect.stringContaining("left out of the diff") }]);

    git(repo, "commit", "-q", "-am", "second");
    const between = await client.callTool({ name: "cross_check", arguments: { claim: "The change is safe.", diffRef: { repo, base: "HEAD~1", head: "HEAD" } } });
    expect((between.structuredContent as CrossReviewOutput).diffRef).toMatchObject({ files: 1, head: expect.stringMatching(/^[0-9a-f]{40}$/) });
  });

  it("refuses option-like names, unknown commits, an empty diff, a repository outside the roots, and diff with diffRef", async () => {
    const { repo } = await repository("diff-refuse");
    const client = await connect();
    for (const diffRef of [
      { repo, base: "--output=/tmp/owned" }, { repo, base: "main", head: "-p" }, { repo, base: "no-such-branch" },
      { repo, base: "main" }, { repo: tmp, base: "main" }, { repo: path.join(repo, "app.ts"), base: "main" },
    ]) {
      const response = await client.callTool({ name: "review", arguments: { paths: [], diffRef } });
      expect(response.isError, JSON.stringify(diffRef)).toBe(true);
    }
    const both = await client.callTool({ name: "review", arguments: { paths: [], diff: "--- a\n+++ b\n", diffRef: { repo, base: "main" } } });
    expect(both.isError).toBe(true);
  });
});

describe("worktree delegation", () => {
  it("writes in a linked worktree of an allowed repository and reports the changed files", async () => {
    const { repo, worktree } = await repository("wt-ok");
    const client = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root }));
    const response = await client.callTool({ name: "delegate", arguments: { task: "Write a test artifact.", permission: "workspace-write", workspace: worktree } });
    expect(response.structuredContent).toMatchObject({
      agent: "codex", permission: "workspace-write", status: "ok", workspace: worktree, changes: { files: ["?? changed.txt"], truncated: false },
    });
    await expect(fs.access(path.join(repo, "changed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const status = await client.callTool({ name: "status", arguments: {} });
    expect(status.structuredContent).toMatchObject({ worktreeRepos: [root] });
  });

  it("starts Codex by its real path for a write, because its sandbox refuses a symlink", async () => {
    const { worktree } = await repository("wt-symlink");
    const real = path.join(tmp, "codex-real");
    const link = path.join(tmp, "codex-link");
    await fs.writeFile(real, '#!/bin/sh\nwhile [ "$1" != --output-last-message ]; do shift; done\nprintf %s "$0" > "$2"\n', { mode: 0o755 });
    await fs.symlink(real, link);
    for (const extra of [{ CODEX_BIN: link }, { CODEX_BIN: "codex-link", PATH: `${tmp}:${process.env.PATH}` }]) {
      const client = await connect(env({ ...extra, AGENT_GATEWAY_WORKTREE_REPOS: root }));
      const response = await client.callTool({ name: "delegate", arguments: { task: "Write.", permission: "workspace-write", workspace: worktree } });
      expect(response.structuredContent).toMatchObject({ status: "ok", response: real });
    }
  });

  it("refuses a main checkout, a plain directory, a subdirectory, a foreign repository and a disabled server", async () => {
    const { repo, worktree } = await repository("wt-refuse");
    await fs.mkdir(path.join(worktree, "sub"));
    const elsewhere = path.join(root, "elsewhere");
    await fs.mkdir(elsewhere);
    const args = { task: "Write a test artifact.", permission: "workspace-write" };
    const enabled = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root }));
    for (const workspace of [repo, elsewhere, path.join(worktree, "sub")]) {
      const response = await enabled.callTool({ name: "delegate", arguments: { ...args, workspace } });
      expect(response.isError, workspace).toBe(true);
    }
    for (const options of [env(), env({ AGENT_GATEWAY_WORKTREE_REPOS: elsewhere })]) {
      const response = await (await connect(options)).callTool({ name: "delegate", arguments: { ...args, workspace: worktree } });
      expect(response.isError).toBe(true);
    }
    await expect(fs.access(path.join(worktree, "changed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets Antigravity edit a worktree in accept-edits mode unless turned off", async () => {
    const { worktree } = await repository("wt-agy");
    const args = { task: "Write a test artifact.", permission: "workspace-write", workspace: worktree };
    const off = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root, AGY_WORKSPACE_WRITE: "0" }));
    expect((await off.callTool({ name: "delegate", arguments: { ...args, agent: "antigravity" } })).isError).toBe(true);

    const on = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root }));
    for (const agent of ["antigravity", "antigravity-opus"]) {
      const response = await on.callTool({ name: "delegate", arguments: { ...args, agent } });
      expect(response.structuredContent, agent).toMatchObject({ agent, status: "ok", changes: { files: ["?? changed-by-agy.txt"] } });
      // Like Codex, it may run commands, inside agy's terminal sandbox (the stand-in checks the flags).
      expect((response.structuredContent as { response: string }).response).toContain("(commands in sandbox; told: commands)");
    }
    const editsOnly = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root, AGY_RUN_COMMANDS: "0" }));
    expect(((await editsOnly.callTool({ name: "delegate", arguments: { ...args, agent: "antigravity" } })).structuredContent as { response: string }).response)
      .toContain("(edits only; told: no commands)");
    // Read-only tasks of the same agents still run in plan mode in an empty directory (the stand-in checks).
    expect((await on.callTool({ name: "delegate", arguments: { task: "Summarize the file.", paths: [file], agent: "antigravity" } })).structuredContent)
      .toMatchObject({ status: "ok" });
  });

  it("runs one task on the model and effort the caller names, and refuses a model the CLI does not offer", async () => {
    const client = await connect();
    const ask = async (extra: Record<string, unknown>) =>
      client.callTool({ name: "delegate", arguments: { task: "Summarize the file.", paths: [file], ...extra } });
    expect((await ask({ model: "gpt-6.2-luna", effort: "high" })).structuredContent)
      .toMatchObject({ agent: "codex", model: "gpt-6.2-luna", status: "ok", response: "Delegated result by gpt-6.2-luna (high)." });
    expect((await ask({ agent: "antigravity", model: "claude-opus-5-5-medium" })).structuredContent)
      .toMatchObject({ agent: "antigravity", model: "claude-opus-5-5-medium", status: "ok", response: "Delegated analysis by claude-opus-5-5-medium." });
    expect((await ask({ agent: "antigravity-opus", model: "gemini-4-neon-low" })).structuredContent)
      .toMatchObject({ model: "gemini-4-neon-low", status: "ok" });
    // The default is untouched by an earlier call.
    expect((await ask({ agent: "antigravity" })).structuredContent).toMatchObject({ model: "gemini-4-neon-high", status: "ok" });

    const unknown = (await ask({ agent: "antigravity", model: "gemini-9-none-high" })).structuredContent as { status: string; error: string };
    expect(unknown.status).toBe("error");
    expect(unknown.error).toContain("is not in `agy models`. Offered: gemini-4-neon-low, gemini-4-neon-high");
    const mismatch = (await ask({ agent: "antigravity", model: "claude-opus-5-5-low", effort: "high" })).structuredContent as { error: string };
    expect(mismatch.error).toContain('has effort "low"');
    expect((await ask({ model: "x; rm -rf ~" })).isError).toBe(true);

    const review = await client.callTool({ name: "review", arguments: { paths: [file], models: { codex: "gpt-6.2-luna", antigravity: "gemini-4-neon-low" } } });
    expect((review.structuredContent as { results: { reviewer: string; model: string; status: string }[] }).results.map(({ reviewer, model, status }) => [reviewer, model, status]))
      .toEqual([["codex", "gpt-6.2-luna", "ok"], ["gemini", "gemini-4-neon-low", "ok"]]);
    expect((await client.callTool({ name: "review", arguments: { paths: [file], models: { "antigravity-opus": "x" } } })).isError).toBe(true);

    const status = (await client.callTool({ name: "status", arguments: {} })).structuredContent as { agents: { id: string; models: string[] | null }[] };
    expect(status.agents.map(({ id, models }) => [id, models?.length ?? null])).toEqual([["codex", null], ["antigravity", 5], ["antigravity-opus", 5], ["openai-api", null], ["gemini-api", null], ["claude-api", null], ["local", null]]);
  });

  it("keeps one writer per worktree even when the agent has a free slot", async () => {
    const { worktree } = await repository("wt-busy");
    const lockDir = path.join(tmp, "worktree-locks");
    const client = await connect(env({ AGENT_GATEWAY_WORKTREE_REPOS: root, AGENT_GATEWAY_LOCK_DIR: lockDir }));
    const checkout = createHash("sha256").update(worktree).digest("hex").slice(0, 16);
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const other = new AgentLock(lockDir).run(`workspace-${checkout}`, 1_000, async () => {
      entered();
      await hold;
    }, { required: true });
    try {
      await locked;
      const args = { task: "Write a test artifact.", permission: "workspace-write", workspace: worktree };
      await expect(client.callTool({ name: "delegate", arguments: args }, undefined, { timeout: 150 })).rejects.toThrow(/timed? ?out|timeout/i);
      await expect(fs.access(path.join(worktree, "changed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      await other;
    }
  });
});

type ChatBody = { model: string; think?: boolean; stream: boolean; format?: unknown; tools?: unknown; options: Record<string, number>; messages: { content: string }[] };

/** A stand-in for Ollama. `answer` gets the request and returns the raw response body, or null to never answer. */
async function ollama(answer: (body: ChatBody) => string | null = reply) {
  const chats: ChatBody[] = [];
  const aborted: Promise<void>[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/api/tags") {
      response.end(JSON.stringify({ models: [{ name: "qwen3.8:27b" }, { name: "qwen3.6:35b" }, { name: "big:cloud", remote_host: "https://ollama.com" }] }));
      return;
    }
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      const body = JSON.parse(text) as ChatBody;
      chats.push(body);
      const out = answer(body);
      if (out === null) aborted.push(new Promise((resolve) => response.on("close", resolve)));
      else response.end(out);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { chats, aborted, env: { LOCAL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } };
}

const servers: http.Server[] = [];
afterAll(() => servers.forEach((server) => { server.closeAllConnections(); server.close(); }));

function stream(content: string, doneReason = "stop"): string {
  const half = Math.ceil(content.length / 2);
  return [
    { message: { content: "", thinking: "hmm" }, done: false }, { message: { content: content.slice(0, half) }, done: false },
    { message: { content: content.slice(half) }, done: false }, { message: { content: "" }, done: true, done_reason: doneReason },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function reply(body: ChatBody): string {
  return stream(body.format ? JSON.stringify({ summary: "Local summary", verdict: "approve", findings: [] }) : `Local answer by ${body.model}.`);
}

describe("local model", () => {
  it("is never asked unless the caller names it", async () => {
    const { chats, env: local } = await ollama();
    const client = await connect(env(local));
    const review = (await client.callTool({ name: "review", arguments: { paths: [file] } })).structuredContent as CrossReviewOutput;
    expect(review.results.map((item) => item.reviewer)).toEqual(["codex", "gemini"]);
    await client.callTool({ name: "cross_check", arguments: { claim: "Fine." } });
    expect((await client.callTool({ name: "delegate", arguments: { task: "Summarize." } })).structuredContent).toMatchObject({ agent: "codex" });
    expect(chats).toEqual([]);
  });

  it("reviews with the shared schema, alone or next to the other agents", async () => {
    const { chats, env: local } = await ollama();
    const client = await connect(env(local));
    const alone = (await client.callTool({ name: "review", arguments: { paths: [file], agents: ["local"] } })).structuredContent as CrossReviewOutput;
    expect(alone.results.map(({ reviewer, status }) => [reviewer, status])).toEqual([["local", "ok"], ["codex", "skipped"], ["gemini", "skipped"]]);
    expect(alone.results[0]).toMatchObject({ model: "qwen3.8:27b", summary: "Local summary", verdict: "approve" });
    expect(chats[0]).toMatchObject({ model: "qwen3.8:27b", truncate: false, stream: true, format: { title: "ReviewModelOutput" }, options: { num_ctx: 65_536 } });
    expect(chats[0]).not.toHaveProperty("think");
    expect(chats[0]!.messages[0]!.content).toContain(`FILE: ${file}`);
    expect(JSON.stringify(chats)).not.toContain(secret);

    const all = (await client.callTool({ name: "cross_check", arguments: { claim: "Fine.", agents: ["codex", "antigravity", "local"] } })).structuredContent as CrossReviewOutput;
    expect(all.results.map(({ reviewer, status }) => [reviewer, status])).toEqual([["codex", "ok"], ["gemini", "ok"], ["local", "ok"]]);
    expect(all.comparison).not.toBeNull();
    expect(all.consensus).not.toBeNull();
  });

  it("runs a delegated task without tools, on the model and effort the caller names", async () => {
    const { chats, env: local } = await ollama();
    const client = await connect(env(local));
    const ask = async (extra: Record<string, unknown> = {}) =>
      (await client.callTool({ name: "delegate", arguments: { task: "Summarize.", paths: [file], agent: "local", ...extra } })).structuredContent;
    expect(await ask()).toMatchObject({ agent: "local", permission: "read-only", status: "ok", response: "Local answer by qwen3.8:27b." });
    expect(chats[0]!.format ?? chats[0]!.tools).toBeUndefined();
    expect(await ask({ model: "qwen3.6:35b", effort: "low" })).toMatchObject({ model: "qwen3.6:35b", status: "ok" });
    expect(chats[1]).toMatchObject({ model: "qwen3.6:35b", think: false });
    for (const model of ["missing:1b", "big:cloud"]) {
      expect(await ask({ model })).toMatchObject({ status: "error", error: expect.stringContaining("Installed: qwen3.8:27b, qwen3.6:35b") });
    }
    expect(chats).toHaveLength(2);
  });

  it("edits a worktree through Codex with Ollama as the provider", async () => {
    const { worktree } = await repository("wt-local");
    const { chats, env: local } = await ollama();
    const client = await connect(env({ ...local, AGENT_GATEWAY_WORKTREE_REPOS: root, HTTP_PROXY: "http://proxy.invalid", https_proxy: "http://proxy.invalid" }));
    const response = await client.callTool({ name: "delegate", arguments: { task: "Write.", agent: "local", permission: "workspace-write", workspace: worktree } });
    expect(response.structuredContent).toMatchObject({
      agent: "local", model: "qwen3.8:27b", status: "ok", response: "Delegated result by qwen3.8:27b (medium).", changes: { files: ["?? changed.txt"] },
    });
    expect(chats).toEqual([]);
  });

  it("reports an answer that failed, was cut off or did not fit instead of returning it", async () => {
    const ask = async (answer: (body: ChatBody) => string | null, extra: NodeJS.ProcessEnv = {}, task = "Summarize.") => {
      const client = await connect(env({ ...(await ollama(answer)).env, ...extra }));
      return (await client.callTool({ name: "delegate", arguments: { task, agent: "local" } })).structuredContent;
    };
    expect(await ask(() => '{"error":"out of memory"}\n')).toMatchObject({ status: "error", error: "Ollama failed: out of memory" });
    expect(await ask(() => stream("half", "length"))).toMatchObject({ status: "error", error: expect.stringContaining("output limit") });
    expect(await ask(() => '{"message":{"content":"half"},"done":false}\n')).toMatchObject({ status: "error", error: expect.stringContaining("before the answer was complete") });
    expect(await ask(() => stream(""))).toMatchObject({ status: "error", error: expect.stringContaining("empty response") });
    expect(await ask(reply, { LOCAL_CONTEXT_TOKENS: "32768" }, "x".repeat(49_900))).toMatchObject({ status: "error", error: expect.stringContaining("Pass fewer files") });
  });

  it("times out, and drops the request so that Ollama stops generating", async () => {
    const { aborted, env: local } = await ollama(() => null);
    const options = env({ ...local, LOCAL_TIMEOUT_SEC: "1" });
    const { deps } = await createServer({ config: loadConfig(options), env: options });
    const out = await runCrossReview({ mode: "review", paths: [file], agents: ["local"] }, deps);
    expect(out.results[0]).toMatchObject({ reviewer: "local", status: "timeout" });
    await aborted[0];
  });
});

describe("progress", () => {
  it("reports where each agent is while a call waits, when the client asks for progress", async () => {
    const lockDir = path.join(tmp, "progress-locks");
    const client = await connect(env({ AGENT_GATEWAY_LOCK_DIR: lockDir, AGENT_GATEWAY_MAX_CONCURRENCY: "1", AGENT_GATEWAY_PROGRESS_SEC: "1" }));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const other = new AgentLock(lockDir).run("codex", 1_000, () => hold);
    const messages: string[] = [];
    setTimeout(release, 1_300);
    const response = await client.callTool(
      { name: "delegate", arguments: { task: "Summarize the file.", paths: [file] } },
      undefined,
      { onprogress: (progress) => void messages.push(progress.message ?? "") },
    );
    await other;
    expect(response.structuredContent).toMatchObject({ status: "ok" });
    expect(messages[0]).toMatch(/^codex queued \(\d+s\)$/);
  });
});
