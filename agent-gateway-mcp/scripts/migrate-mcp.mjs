#!/usr/bin/env node
import assert from "node:assert/strict";
import { constants, existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

const oldNames = ["cross-review", "cross-review-mcp"];
const newName = "agent-gateway-mcp";

export function migrateConfig(config, { repo, scope }) {
  const oldDir = path.join(repo, "cross-review-mcp");
  const entryPoint = path.join(repo, newName, "dist", "index.js");
  const matchesRepo = (entry) =>
    (entry.args ?? []).some((arg) => typeof arg === "string" && (
      arg.startsWith(`${oldDir}${path.sep}`) ||
      (scope === repo && /^\.?\/?cross-review-mcp\//.test(arg))
    )) ||
    (typeof entry.command === "string" && entry.command.startsWith(`${oldDir}${path.sep}`));
  let count = 0;
  for (const record of [config, ...Object.values(config.projects ?? {})]) {
    const servers = record.mcpServers;
    if (!servers) continue;
    for (const [name, entry] of Object.entries(servers)) {
      if (!entry || typeof entry.command !== "string") continue;
      if (!oldNames.includes(name) && !matchesRepo(entry)) continue;
      if (!matchesRepo(entry) && entry.command !== "cross-review-mcp") continue;
      assert(!Object.hasOwn(servers, newName), `A ${newName} entry already exists. Resolve the duplicate before migration.`);
      const env = Object.fromEntries(Object.entries(entry.env ?? {}).filter(([key]) =>
        !/^(GEMINI_|GOOGLE_API_KEY$|OPENAI_API_KEY$|CODEX_API_KEY$)/.test(key)));
      for (const suffix of ["ALLOWED_ROOTS", "TIMEOUT_SEC", "MAX_FILES", "MAX_FILE_BYTES", "MAX_TOTAL_BYTES"]) {
        const from = `CROSS_REVIEW_${suffix}`;
        const to = `AGENT_GATEWAY_${suffix}`;
        if (Object.hasOwn(env, from)) {
          env[to] ??= env[from];
          delete env[from];
        }
      }
      if (entry.env?.GEMINI_ENV_FILE) {
        env.AGENT_GATEWAY_DENIED_PATHS = [env.AGENT_GATEWAY_DENIED_PATHS, entry.env.GEMINI_ENV_FILE].filter(Boolean).join(path.delimiter);
      }
      const direct = entry.command === "cross-review-mcp" || entry.command.startsWith(`${oldDir}${path.sep}`);
      const args = direct ? [entryPoint] : entry.args.map((arg) =>
        arg.startsWith(`${oldDir}${path.sep}`) || /^\.?\/?cross-review-mcp\//.test(arg) ? entryPoint : arg);
      servers[newName] = { ...entry, command: direct ? process.execPath : entry.command, args, env };
      delete servers[name];
      count++;
    }
    for (const key of ["enabledMcpjsonServers", "disabledMcpjsonServers"]) {
      if (Array.isArray(record[key])) {
        record[key] = [...new Set(record[key].map((name) => oldNames.includes(name) ? newName : name))];
      }
    }
  }
  return count;
}

async function main() {
  const argv = process.argv.slice(2);
  assert(argv.every((arg) => arg !== "--help"), "Usage: npm run migrate:mcp -- [--dry-run] [CONFIG.json ...]");
  const dryRun = argv.includes("--dry-run");
  const repo = path.resolve(import.meta.dirname, "../..");
  const files = argv.filter((arg) => arg !== "--dry-run").map((arg) => path.resolve(arg));
  if (files.length === 0) {
    files.push(
      path.join(os.homedir(), ".claude.json"),
      path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      path.join(repo, ".mcp.json"),
    );
  }
  if (!dryRun) await fs.access(path.join(repo, newName, "dist", "index.js"));
  const changes = [];
  for (const file of new Set(files)) {
    const original = await fs.readFile(file, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (original === undefined) continue;
    const parsed = JSON.parse(original);
    const entries = migrateConfig(parsed, { repo, scope: path.dirname(file) });
    if (entries) changes.push({ file, original, parsed, entries });
  }
  for (const { file, original, parsed, entries } of changes) {
    if (!dryRun) {
      const { mode } = await fs.lstat(file);
      const suffix = randomUUID();
      const temporary = `${file}.${suffix}.tmp`;
      const backup = `${file}.agent-gateway-${suffix}.bak`;
      try {
        assert((await fs.lstat(file)).isFile(), `Expected a regular config file: ${file}`);
        await fs.writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { flag: "wx", mode: mode & 0o777 });
        assert.equal(await fs.readFile(file, "utf8") === original, true, `Config changed during migration: ${file}`);
        await fs.copyFile(file, backup, constants.COPYFILE_EXCL);
        await fs.rename(temporary, file);
        console.log(`Backup: ${backup}`);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }
    console.log(`${dryRun ? "Would migrate" : "Migrated"} ${entries} registration(s) in ${file}`);
  }
  if (changes.length === 0) console.log("No matching cross-review registrations.");
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    // JSON parse errors can include a portion of the config, which may contain credentials.
    console.error(error instanceof SyntaxError ? "A configuration file contains invalid JSON." : error.message);
    process.exitCode = 1;
  });
}
