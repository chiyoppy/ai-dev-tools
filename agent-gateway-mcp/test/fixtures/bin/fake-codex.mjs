#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-codex-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);

if (args.join(" ") === "login status") {
  if (mode === "nologin") process.exit(1);
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}

const stdin = fs.readFileSync(0, "utf8");
const get = (flag) => args[args.indexOf(flag) + 1];
const has = (flag) => args.includes(flag);

if (mode === "slow") {
  setTimeout(() => {}, 60_000);
} else {
  const problems = [];
  const write = has('default_permissions="agent_gateway"');
  if (args[0] !== "exec") problems.push("not exec");
  if (!write && get("--sandbox") !== "read-only") problems.push("sandbox is not read-only");
  // Write tasks of the local agent: Codex is the harness and Ollama on this machine the model.
  const local = has('model_provider="agent_gateway_local"');
  if (local && !args.some((arg) => /^model_providers\.agent_gateway_local=.*base_url="http:\/\/127\.0\.0\.1:\d+\/v1"/.test(arg))) problems.push("local provider is not on this machine");
  if (local && Object.keys(process.env).some((key) => /^https?_proxy$/i.test(key))) problems.push("a proxy could receive the local prompt");
  for (const arg of [
    ...(local ? ["analytics.enabled=false"] : ['forced_login_method="chatgpt"', 'model_provider="openai"']), 'approval_policy="never"',
    'web_search="disabled"', 'mcp_servers={}', "--ignore-user-config", "--ignore-rules",
  ]) if (!has(arg)) problems.push(`missing ${arg}`);
  if (!write && (!has("shell_tool") || !has("unified_exec") || has("--add-dir"))) problems.push("read tools enabled");
  if (write && (!has("--add-dir") || get("--add-dir") === process.cwd())) problems.push("missing explicit workspace");
  if (write && !has("permissions.agent_gateway.network={enabled=false}")) problems.push("network not blocked");
  if (write && !args.some((arg) => arg.startsWith("permissions.agent_gateway.filesystem=")
    && arg.includes('"**/.env"="deny"') && arg.includes('"**/.git"="deny"') && !arg.includes('":root"'))) {
    problems.push("workspace filesystem policy missing");
  }
  // The default is Sol at medium effort; a caller may pick another model and effort for one task.
  const model = get("--model");
  const effort = /model_reasoning_effort="(\w+)"/.exec(args.join(" "))?.[1];
  const picked = model !== "gpt-6.2-sol" || effort !== "medium";
  if (!(local ? ["qwen3.8:27b"] : ["gpt-6.2-sol", "gpt-6.2-luna"]).includes(model)) problems.push(`unknown model ${model}`);
  if (!effort) problems.push("missing model_reasoning_effort");
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.GEMINI_API_KEY) problems.push("API key leaked into codex env");
  if (stdin.includes("BEGIN OPENSSH PRIVATE KEY") || stdin.includes("synthetic-secret-from-env")) problems.push("secret reached prompt");
  if (has("--output-schema") && !fs.existsSync(get("--output-schema"))) problems.push("schema file missing");
  if (problems.length) {
    process.stderr.write(problems.join("; "));
    process.exit(2);
  }
  if (!has("--output-schema")) {
    if (write) fs.writeFileSync(path.join(get("--add-dir"), "changed.txt"), "delegated\n");
    fs.writeFileSync(get("--output-last-message"), picked ? `Delegated result by ${model} (${effort}).` : "Delegated result.");
    process.exit(0);
  }

  const file = /FILE: (\S+)/.exec(stdin)?.[1] ?? "";
  const out = {
    summary: "Codex summary",
    verdict: "request_changes",
    findings: [
      { severity: "high", file, line: 3, title: "Shared bug", message: "both see it", suggestion: null },
      { severity: "low", file, line: 40, title: "Codex only", message: "only codex", suggestion: "fix" },
    ],
  };
  fs.writeFileSync(get("--output-last-message"), JSON.stringify(out));
}
