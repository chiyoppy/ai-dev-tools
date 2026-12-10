#!/usr/bin/env node
// Stand-in for the Claude Code CLI: only `mcp remove` and `mcp add-json` at user scope,
// which it applies to $HOME/.claude.json the way Claude Code does.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const file = path.join(process.env.HOME, ".claude.json");
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
config.mcpServers ??= {};
const scope = args.indexOf("--scope");
if (args[0] !== "mcp" || scope === -1 || args[scope + 1] !== "user") {
  process.stderr.write(`unexpected arguments: ${args.join(" ")}\n`);
  process.exit(2);
}
const rest = args.filter((_, index) => index !== scope && index !== scope + 1).slice(2);
if (args[1] === "remove") {
  if (!config.mcpServers[rest[0]]) process.exit(1);
  delete config.mcpServers[rest[0]];
} else if (args[1] === "add-json") {
  if (config.mcpServers[rest[0]]) {
    process.stderr.write("already exists\n");
    process.exit(1);
  }
  config.mcpServers[rest[0]] = JSON.parse(rest[1]);
} else {
  process.exit(2);
}
fs.writeFileSync(file, JSON.stringify(config, null, 2));
