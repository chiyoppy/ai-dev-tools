#!/usr/bin/env node
// Claude Code PreToolUse hook for Bash. Refuses a command that starts model work in the
// Codex or Antigravity CLI directly, so that such work goes through agent-gateway-mcp
// (fixed permissions, path allowlist, secret filtering). Exit 2 blocks the tool call and
// shows stderr to Claude. Anything this hook cannot read is allowed.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** A reason to refuse the shell command, or null. */
export function refusal(command) {
  if (typeof command !== "string") return null;
  // Split on shell separators so that each simple command is checked by its own first words.
  for (const part of command.split(/&&|\|\||[;|&\n()]|\$\(|`/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    // Skip leading VAR=value assignments and wrappers.
    while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || ["command", "exec", "env", "nohup", "time", "npx"].includes(words[0]))) {
      words.shift();
    }
    const name = (words[0] ?? "").split("/").pop();
    const rest = words.slice(1);
    if (name === "codex" && rest.some((word) => ["exec", "e", "review"].includes(word))) {
      return "Direct `codex exec` is not allowed here.";
    }
    if (name === "agy" && rest.some((word) => word === "-p" || word.startsWith("-p=") || word === "--print" || word.startsWith("--print="))) {
      return "Direct headless `agy -p` is not allowed here.";
    }
  }
  return null;
}

function main() {
  let command;
  try {
    command = JSON.parse(fs.readFileSync(0, "utf8"))?.tool_input?.command;
  } catch {
    return;
  }
  const reason = refusal(command);
  if (!reason) return;
  process.stderr.write(
    `${reason} Use the agent-gateway-mcp tools instead: review, cross_check or delegate ` +
    "(see ~/.claude/rules/agent-gateway-routing.md). If the user asked for the direct CLI, tell them to run it themselves.\n",
  );
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
