#!/usr/bin/env node
// Installs the machine-wide Claude Code files of this repository:
//   <home>/.claude/rules/agent-gateway-routing.md   (routes other-vendor pstack seats to the gateway)
//   <home>/.claude/hooks/deny-direct-agent-cli.mjs  (refuses direct `codex exec` / `agy -p`)
// and registers the hook in <home>/.claude/settings.json.
// Files are copied, not linked, so switching branches in this checkout changes nothing
// until this script runs again. Anything it replaces is backed up next to the original.
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RULE = "agent-gateway-routing.md";
const MODELS = "agent-gateway-models.md";
const HOOK = "deny-direct-agent-cli.mjs";

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
}

async function readIfExists(file) {
  return fs.readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

/** Writes `content` to `file`, backing up a different existing file. Returns what happened. */
async function place(file, content, { dryRun, mode }) {
  const current = await readIfExists(file);
  if (current === content) return { file, action: "unchanged" };
  const action = current === undefined ? "created" : "updated";
  if (dryRun) return { file, action: `would be ${action}` };
  await fs.mkdir(path.dirname(file), { recursive: true });
  let backup;
  if (current !== undefined) {
    backup = `${file}.${stamp()}.bak`;
    await fs.writeFile(backup, current, { flag: "wx" });
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, content, { mode });
  await fs.rename(temporary, file);
  return { file, action, backup };
}

/** Adds the Bash PreToolUse hook to a parsed settings object. Returns true if it changed. */
export function addHook(settings, command) {
  settings.hooks ??= {};
  assert(typeof settings.hooks === "object" && !Array.isArray(settings.hooks), "settings.json: hooks is not an object");
  settings.hooks.PreToolUse ??= [];
  assert(Array.isArray(settings.hooks.PreToolUse), "settings.json: hooks.PreToolUse is not an array");
  const ours = (hook) => typeof hook?.command === "string" && hook.command.includes(HOOK);
  let found = false;
  let changed = false;
  for (const entry of settings.hooks.PreToolUse) {
    for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
      if (!ours(hook)) continue;
      found = true;
      if (hook.command !== command || hook.type !== "command") {
        hook.type = "command";
        hook.command = command;
        changed = true;
      }
    }
  }
  if (!found) {
    settings.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command }] });
    changed = true;
  }
  return changed;
}

/** Removes the hook from a parsed settings object. Returns true if it changed. */
export function removeHook(settings) {
  const list = settings.hooks?.PreToolUse;
  if (!Array.isArray(list)) return false;
  let changed = false;
  for (const entry of list) {
    if (!Array.isArray(entry?.hooks)) continue;
    const kept = entry.hooks.filter((hook) => !(typeof hook?.command === "string" && hook.command.includes(HOOK)));
    if (kept.length !== entry.hooks.length) {
      entry.hooks = kept;
      changed = true;
    }
  }
  if (changed) settings.hooks.PreToolUse = list.filter((entry) => !Array.isArray(entry?.hooks) || entry.hooks.length > 0);
  return changed;
}

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

export async function installGlobal({ home = os.homedir(), repo, node = process.execPath, hook = true, dryRun = false }) {
  const source = path.join(repo, "claude-global");
  const claude = path.join(home, ".claude");
  const results = [];
  results.push(await place(path.join(claude, "rules", RULE), await fs.readFile(path.join(source, "rules", RULE), "utf8"), { dryRun, mode: 0o644 }));

  // The seat table is the user's to edit: create it once, never replace it.
  const modelsFile = path.join(claude, "rules", MODELS);
  results.push(await readIfExists(modelsFile) === undefined
    ? await place(modelsFile, await fs.readFile(path.join(source, "rules", MODELS), "utf8"), { dryRun, mode: 0o644 })
    : { file: modelsFile, action: "unchanged" });

  const hookFile = path.join(claude, "hooks", HOOK);
  if (hook) {
    results.push(await place(hookFile, await fs.readFile(path.join(source, "hooks", HOOK), "utf8"), { dryRun, mode: 0o755 }));
  }
  const settingsFile = path.join(claude, "settings.json");
  const original = await readIfExists(settingsFile);
  const settings = original === undefined ? {} : JSON.parse(original);
  assert(settings && typeof settings === "object" && !Array.isArray(settings), "settings.json is not a JSON object");
  const changed = hook ? addHook(settings, `${quote(node)} ${quote(hookFile)}`) : removeHook(settings);
  if (changed) {
    results.push(await place(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { dryRun, mode: 0o600 }));
  } else {
    results.push({ file: settingsFile, action: "unchanged" });
  }
  return results;
}

async function main() {
  const argv = process.argv.slice(2);
  const usage = "Usage: node scripts/install-global.mjs [--dry-run] [--no-hook] [--home DIR] [--node PATH]";
  const options = { repo: path.resolve(import.meta.dirname, "../.."), dryRun: false, hook: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") options.dryRun = true;
    else if (argv[i] === "--no-hook") options.hook = false;
    else if (argv[i] === "--home" && argv[i + 1]) options.home = path.resolve(argv[++i]);
    // The path as the caller found it (e.g. /opt/homebrew/bin/node), which survives an upgrade; process.execPath is versioned.
    else if (argv[i] === "--node" && argv[i + 1]) options.node = path.resolve(argv[++i]);
    else assert.fail(usage);
  }
  for (const { file, action, backup } of await installGlobal(options)) {
    console.log(`${action}: ${file}${backup ? ` (backup: ${backup})` : ""}`);
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    // JSON parse errors can quote part of the settings file.
    console.error(error instanceof SyntaxError ? "~/.claude/settings.json contains invalid JSON. Nothing was changed there." : error.message);
    process.exitCode = 1;
  });
}
