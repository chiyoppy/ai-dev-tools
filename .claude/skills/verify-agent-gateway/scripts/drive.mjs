#!/usr/bin/env node
// Drives the built Agent Gateway MCP server (agent-gateway-mcp/dist/index.js) over stdio,
// the way Claude Code or Claude Desktop does, and saves each exchange as evidence.
//
//   drive.mjs setup [--run DIR]
//   drive.mjs doctor  --run DIR
//   drive.mjs tools   --run DIR [server flags]
//   drive.mjs call    --run DIR <tool> '<json arguments>' [--label NAME] [--timeout MS] [server flags]
//   drive.mjs cleanup --run DIR
//
// Server flags:
//   --codex ok|slow|nologin|real     which Codex CLI the server starts (default ok, a fixture)
//   --agy   ok|nologin|denied|text|real   which Antigravity CLI (default ok, a fixture)
//   --writable                       set AGENT_GATEWAY_WRITABLE_ROOTS to the fixture checkout
//   --worktrees                      set AGENT_GATEWAY_WORKTREE_REPOS to the fixture git directory
//   --env KEY=VALUE                  extra server environment (repeatable)
//
// In <json arguments>, {repo} {file} {workspace} {gitrepo} {worktree} and {run} expand to this run's fixture paths.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const skillDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(skillDir, "../../..");
const gateway = path.join(repoRoot, "agent-gateway-mcp");
const entry = path.join(gateway, "dist", "index.js");
const fixtures = path.join(gateway, "test", "fixtures", "bin");
const MARKER = "verify-run.json";
const FAKE_SECRET = "synthetic-secret-from-env";
const CODEX = { ok: "fake-codex.mjs", slow: "fake-codex-slow.mjs", nologin: "fake-codex-nologin.mjs" };
const AGY = { ok: "fake-agy.mjs", nologin: "fake-agy-nologin.mjs", denied: "fake-agy-denied.mjs", text: "fake-agy-text.mjs" };

function fail(message) {
  process.stderr.write(`drive: ${message}\n`);
  process.exit(2);
}

function parse(argv) {
  const flags = { env: [] };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--writable") flags.writable = true;
    else if (arg === "--worktrees") flags.worktrees = true;
    else if (arg === "--env") flags.env.push(argv[++i] ?? fail("--env needs KEY=VALUE"));
    else if (arg.startsWith("--")) flags[arg.slice(2)] = argv[++i] ?? fail(`${arg} needs a value`);
    else rest.push(arg);
  }
  return { flags, rest };
}

async function loadRun(flags) {
  if (!flags.run) fail("--run DIR is required (setup prints it)");
  const run = path.resolve(flags.run);
  const marker = await fs.readFile(path.join(run, MARKER), "utf8").catch(() => null);
  if (!marker) fail(`${run} was not created by "drive.mjs setup"`);
  return JSON.parse(marker);
}

async function sdk() {
  const require = createRequire(path.join(gateway, "package.json"));
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    load("@modelcontextprotocol/sdk/client/index.js"),
    load("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  return { Client, StdioClientTransport };
}

function serverEnv(run, flags) {
  const codex = flags.codex ?? "ok";
  const agy = flags.agy ?? "ok";
  if (codex !== "real" && !CODEX[codex]) fail(`unknown --codex ${codex}`);
  if (agy !== "real" && !AGY[agy]) fail(`unknown --agy ${agy}`);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? os.homedir(),
    AGENT_GATEWAY_ALLOWED_ROOTS: [run.repo, run.git].join(path.delimiter),
    AGENT_GATEWAY_LOCK_DIR: run.locks,
  };
  if (codex !== "real") env.CODEX_BIN = path.join(fixtures, CODEX[codex]);
  if (agy !== "real") env.AGY_BIN = path.join(fixtures, AGY[agy]);
  // The fixture CLIs exit 2 if this value reaches their prompt or environment, so an
  // "ok" result is also proof that the gateway redacted it. Never set it for real CLIs.
  if (codex !== "real" && agy !== "real") env.OPENAI_API_KEY = FAKE_SECRET;
  if (flags.writable) env.AGENT_GATEWAY_WRITABLE_ROOTS = run.workspace;
  if (flags.worktrees) env.AGENT_GATEWAY_WORKTREE_REPOS = run.git;
  for (const pair of flags.env) {
    const at = pair.indexOf("=");
    if (at <= 0) fail(`--env ${pair} is not KEY=VALUE`);
    env[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return { env, clis: { codex, agy } };
}

async function withServer(run, flags, use) {
  const { Client, StdioClientTransport } = await sdk();
  const { env, clis } = serverEnv(run, flags);
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "verify-agent-gateway", version: "1" });
  try {
    let value = null;
    let startError = null;
    try {
      await client.connect(transport);
    } catch (error) {
      // The server exited before the handshake, as it does on a configuration error.
      startError = `server did not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!startError) value = await use(client);
    return { value, startError, stderr: () => stderr, env, clis, serverInfo: client.getServerVersion() ?? null };
  } finally {
    await client.close().catch(() => {});
  }
}

async function tree(dir) {
  const out = [];
  const walk = async (current) => {
    for (const item of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) {
        out.push(`${path.relative(dir, full)}/`);
        await walk(full);
      } else {
        out.push(`${path.relative(dir, full)} (${(await fs.stat(full)).size} bytes)`);
      }
    }
  };
  await walk(dir);
  return out.sort();
}

function expand(value, run) {
  if (typeof value === "string") {
    return value.replaceAll("{repo}", run.repo).replaceAll("{file}", run.file)
      .replaceAll("{workspace}", run.workspace).replaceAll("{gitrepo}", run.gitrepo).replaceAll("{worktree}", run.worktree)
      .replaceAll("{run}", run.run);
  }
  if (Array.isArray(value)) return value.map((item) => expand(item, run));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, run)]));
  }
  return value;
}

async function saveEvidence(run, label, record) {
  const count = (await fs.readdir(run.evidence)).filter((name) => /^\d+-/.test(name)).length;
  const name = `${String(count + 1).padStart(2, "0")}-${label.replace(/[^A-Za-z0-9._-]+/g, "-")}.json`;
  const file = path.join(run.evidence, name);
  await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

async function setup(flags) {
  const base = flags.run
    ? path.resolve(flags.run)
    : await fs.mkdtemp(path.join(os.tmpdir(), "agent-gateway-verify-"));
  await fs.mkdir(base, { recursive: true });
  const runDir = await fs.realpath(base);
  if ((await fs.readdir(runDir)).length > 0) fail(`${runDir} is not empty`);
  const scratch = path.join(runDir, "scratch");
  const run = {
    run: runDir,
    scratch,
    repo: path.join(scratch, "repo"),
    file: path.join(scratch, "repo", "main.ts"),
    workspace: path.join(scratch, "repo", "checkout"),
    git: path.join(scratch, "git"),
    gitrepo: path.join(scratch, "git", "app"),
    worktree: path.join(scratch, "git", "app-worktree"),
    locks: path.join(scratch, "locks"),
    evidence: path.join(runDir, "evidence"),
  };
  await fs.mkdir(run.workspace, { recursive: true });
  await fs.mkdir(run.evidence);
  await fs.writeFile(run.file, `line1\nline2\nconst x = undefined.y;\nconst token = "${FAKE_SECRET}";\n`);
  await fs.writeFile(path.join(run.repo, ".env"), "API_TOKEN=must-never-be-read\n");
  await fs.writeFile(path.join(run.workspace, "notes.txt"), "fixture checkout\n");
  // A second allowed root: a repository with one commit on main, an uncommitted change (one
  // ordinary file, one secret-looking file), and a linked worktree for write delegation.
  const git = (cwd, ...args) => execFileSync("git",
    ["-c", "user.name=verify", "-c", "user.email=verify@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  await fs.mkdir(run.gitrepo, { recursive: true });
  git(run.gitrepo, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(run.gitrepo, "app.ts"), "export const answer = 41;\n");
  git(run.gitrepo, "add", ".");
  git(run.gitrepo, "commit", "-q", "-m", "first");
  git(run.gitrepo, "worktree", "add", "-q", "-b", "delegated", run.worktree);
  await fs.writeFile(path.join(run.gitrepo, "app.ts"), `export const answer = 42;\nconst token = "${FAKE_SECRET}";\n`);
  await fs.writeFile(path.join(run.gitrepo, "prod.env"), "API_TOKEN=must-never-be-read\n");
  git(run.gitrepo, "add", "-f", "prod.env");
  await fs.writeFile(path.join(runDir, MARKER), `${JSON.stringify(run, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(run, null, 2)}\n`);
}

async function doctor(flags) {
  const run = await loadRun(flags);
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  const [major] = process.versions.node.split(".").map(Number);
  check("node >= 22", major >= 22, process.versions.node);
  check("dependencies installed", existsSync(path.join(gateway, "node_modules", "@modelcontextprotocol", "sdk")), "agent-gateway-mcp/node_modules");

  const stale = [];
  const sources = await fs.readdir(path.join(gateway, "src"), { recursive: true });
  for (const source of sources.filter((name) => name.endsWith(".ts"))) {
    const built = path.join(gateway, "dist", source.replace(/\.ts$/, ".js"));
    const [src, out] = await Promise.all([fs.stat(path.join(gateway, "src", source)), fs.stat(built).catch(() => null)]);
    if (!out || out.mtimeMs < src.mtimeMs) stale.push(source);
  }
  check("dist is built from the current src", stale.length === 0, stale.length ? `stale or missing: ${stale.join(", ")}` : entry);
  check("fixture scratch exists", existsSync(run.file) && existsSync(run.workspace), run.scratch);

  const pkg = JSON.parse(await fs.readFile(path.join(gateway, "package.json"), "utf8"));
  if (checks.every((item) => item.ok)) {
    try {
      const session = await withServer(run, flags, async (client) => ({
        tools: (await client.listTools()).tools.map((tool) => tool.name).sort(),
        status: await client.callTool({ name: "status", arguments: {} }),
      }));
      if (session.startError) throw new Error(`${session.startError}\n${session.stderr().trim()}`);
      const { tools, status } = session.value;
      check("server version matches package.json", session.serverInfo?.version === pkg.version, `${session.serverInfo?.name} ${session.serverInfo?.version}`);
      check("server logged ready on stderr", session.stderr().includes("[agent-gateway] ready"), session.stderr().trim().split("\n").at(-1));
      check("tools registered", ["cross_check", "delegate", "review", "status"].every((name) => tools.includes(name)), tools.join(", "));
      const body = status.structuredContent ?? {};
      check("allowed roots are this run's fixture directories", JSON.stringify(body.allowedRoots) === JSON.stringify([run.repo, run.git]), JSON.stringify(body.allowedRoots));
      for (const agent of body.agents ?? []) {
        // An optional agent (an API backend whose key is not set) is off, not broken.
        const off = agent.optional && agent.connection?.authentication === "unavailable";
        check(`agent ${agent.id} ${off ? "off (optional)" : "reachable"}`, off || agent.connection?.ok, `${agent.model} / ${agent.connection?.authentication}: ${agent.connection?.detail}`);
      }
      check("CLIs under test", true, JSON.stringify(session.clis));
    } catch (error) {
      check("server starts and answers", false, error instanceof Error ? error.message : String(error));
    }
  }
  const ok = checks.every((item) => item.ok);
  const file = await saveEvidence(run, "doctor", { at: new Date().toISOString(), ok, checks });
  process.stdout.write(`${JSON.stringify({ ok, checks, evidence: file }, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}

async function tools(flags) {
  const run = await loadRun(flags);
  const session = await withServer(run, flags, async (client) => (await client.listTools()).tools);
  if (session.startError) fail(`${session.startError}\n${session.stderr().trim()}`);
  const record = { at: new Date().toISOString(), clis: session.clis, serverInfo: session.serverInfo,
    tools: session.value.map(({ name, title, inputSchema }) => ({ name, title, arguments: Object.keys(inputSchema?.properties ?? {}) })) };
  const file = await saveEvidence(run, flags.label ?? "tools", record);
  process.stdout.write(`${JSON.stringify({ ...record, evidence: file }, null, 2)}\n`);
}

async function call(flags, rest) {
  const run = await loadRun(flags);
  const [tool, raw = "{}"] = rest;
  if (!tool) fail("call needs a tool name");
  let args;
  try {
    args = expand(JSON.parse(raw), run);
  } catch (error) {
    fail(`arguments are not JSON: ${error.message}`);
  }
  const workspaceBefore = await tree(run.workspace);
  const worktreeBefore = await tree(run.worktree);
  const started = Date.now();
  let protocolError = null;
  const progress = [];
  const session = await withServer(run, flags, async (client) => {
    try {
      return await client.callTool({ name: tool, arguments: args }, undefined,
        { timeout: Number(flags.timeout ?? 120_000), onprogress: (update) => progress.push(update.message ?? "") });
    } catch (error) {
      protocolError = error instanceof Error ? error.message : String(error);
      return null;
    }
  });
  const response = session.value;
  protocolError ??= session.startError;
  const record = {
    at: new Date().toISOString(),
    server: { command: `node ${entry}`, env: { ...session.env, OPENAI_API_KEY: session.env.OPENAI_API_KEY ? "(fixture secret)" : undefined }, clis: session.clis, info: session.serverInfo },
    request: { tool, arguments: args },
    durationMs: Date.now() - started,
    protocolError,
    isError: response ? Boolean(response.isError) : null,
    result: response?.structuredContent ?? response?.content ?? null,
    fixtureSecretInResult: JSON.stringify(response ?? "").includes(FAKE_SECRET),
    serverStderr: session.stderr().trim().split("\n"),
    progress,
    sideEffects: {
      workspaceBefore, workspaceAfter: await tree(run.workspace),
      worktreeBefore, worktreeAfter: await tree(run.worktree),
      lockDirAfter: await tree(run.locks),
    },
  };
  const file = await saveEvidence(run, flags.label ?? tool, record);
  process.stdout.write(`${JSON.stringify({ ...record, evidence: file }, null, 2)}\n`);
  process.exit(protocolError ? 1 : 0);
}

async function cleanup(flags) {
  const run = await loadRun(flags);
  await fs.rm(run.scratch, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({ removed: run.scratch, evidenceKept: run.evidence, files: await fs.readdir(run.evidence) }, null, 2)}\n`);
}

const [command, ...argv] = process.argv.slice(2);
const { flags, rest } = parse(argv);
const commands = { setup, doctor, tools, call, cleanup };
if (!commands[command]) fail(`unknown command "${command ?? ""}". Use setup, doctor, tools, call or cleanup.`);
await commands[command](flags, rest);
