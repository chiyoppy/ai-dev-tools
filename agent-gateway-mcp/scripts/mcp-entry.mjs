#!/usr/bin/env node
// Works out the Claude Code registration of agent-gateway-mcp for setup.sh.
//   mcp-entry.mjs plan  [--home DIR] [--projects-root DIR] [--codex PATH] [--agy PATH] [--agy-write on|off] [--node PATH]
//       prints {"changed", "exists", "entry", "previous"}; nothing is written.
//   mcp-entry.mjs check [--home DIR]
//       starts the registered server, calls its status tool and prints a summary.
// Settings already in the registration are kept. A value is replaced only when its option is
// given here, and a default is filled in only where the registration has none.
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const NAME = "agent-gateway-mcp";

function options(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    assert(argv[i]?.startsWith("--") && argv[i + 1] !== undefined, `Bad option: ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

async function registered(home) {
  const text = await fs.readFile(path.join(home, ".claude.json"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const entry = text === undefined ? undefined : JSON.parse(text).mcpServers?.[NAME];
  return entry && typeof entry === "object" ? entry : undefined;
}

export function planEntry(previous, { repo, node, projectsRoot, codex, agy, agyWrite, defaultProjectsRoot }) {
  const env = { ...(previous?.env ?? {}) };
  const set = (key, explicit, fallback) => {
    if (explicit !== undefined) env[key] = explicit;
    else if (env[key] === undefined && fallback !== undefined) env[key] = fallback;
  };
  // A registration migrated from cross-review may still carry the old name; the server reads it too.
  set("AGENT_GATEWAY_ALLOWED_ROOTS", projectsRoot, env.CROSS_REVIEW_ALLOWED_ROOTS ?? defaultProjectsRoot);
  set("AGENT_GATEWAY_WORKTREE_REPOS", projectsRoot, defaultProjectsRoot);
  set("AGENT_GATEWAY_MAX_CONCURRENCY", undefined, "2");
  set("CODEX_BIN", codex, undefined);
  set("AGY_BIN", agy, undefined);
  if (agyWrite === "on") env.AGY_WORKSPACE_WRITE = "1";
  if (agyWrite === "off") env.AGY_WORKSPACE_WRITE = "0";
  // Keep the Node.js the registration already uses, if it is still there.
  const keep = typeof previous?.command === "string" && path.isAbsolute(previous.command) && existsSync(previous.command)
    // The same binary under a versioned path (e.g. Homebrew's Cellar) is replaced by the stable path.
    && !(previous.command !== node && existsSync(node) && realpathSync(previous.command) === realpathSync(node) && realpathSync(node) !== node);
  const command = keep ? previous.command : node;
  const entry = { type: "stdio", command, args: [path.join(repo, NAME, "dist", "index.js")], env };
  const same = previous && previous.command === entry.command && (previous.type ?? "stdio") === "stdio"
    && JSON.stringify(previous.args) === JSON.stringify(entry.args)
    && JSON.stringify(Object.entries(previous.env ?? {}).sort()) === JSON.stringify(Object.entries(env).sort());
  return { changed: !same, exists: Boolean(previous), entry, previous: previous ?? null };
}

async function check(home) {
  const entry = await registered(home);
  assert(entry, `${NAME} is not registered in ${path.join(home, ".claude.json")}`);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    env: { PATH: process.env.PATH ?? "", HOME: home, ...entry.env },
    stderr: "ignore",
  });
  const client = new Client({ name: "setup-check", version: "1" });
  try {
    await client.connect(transport);
    const status = (await client.callTool({ name: "status", arguments: {} }, undefined, { timeout: 60_000 })).structuredContent;
    const lines = [
      `  version         ${status.version}`,
      `  readable        ${status.allowedRoots.join(", ") || "(none)"}`,
      `  worktree repos  ${status.worktreeRepos.join(", ") || "(none: write delegation is off)"}`,
    ];
    let ok = status.allowedRoots.length > 0;
    for (const agent of status.agents) {
      // An optional agent (an API backend without its key, the local model without Ollama) being off is not a setup failure.
      const off = agent.optional && agent.connection.authentication === "unavailable";
      if (!off) ok &&= agent.connection.ok;
      const state = agent.connection.ok ? "ok " : off ? "off " : "NOT READY ";
      lines.push(`  ${agent.id.padEnd(18)}${state} ${agent.model}, ${agent.permissions.join(" + ")}, up to ${agent.maxConcurrency} at once. ${agent.connection.detail}`);
    }
    console.log(lines.join("\n"));
    process.exitCode = ok ? 0 : 3;
  } finally {
    await client.close().catch(() => {});
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const opts = options(rest);
  const home = path.resolve(opts.home ?? os.homedir());
  if (command === "check") return check(home);
  assert(command === "plan", "Usage: mcp-entry.mjs plan|check [options]");
  const plan = planEntry(await registered(home), {
    repo: path.resolve(import.meta.dirname, "../.."),
    node: opts.node ? path.resolve(opts.node) : process.execPath,
    projectsRoot: opts["projects-root"] && path.resolve(opts["projects-root"]),
    defaultProjectsRoot: path.join(home, "Projects"),
    codex: opts.codex,
    agy: opts.agy,
    agyWrite: opts["agy-write"],
  });
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof SyntaxError ? "~/.claude.json contains invalid JSON." : error.message);
    process.exitCode = 1;
  });
}
