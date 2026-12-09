#!/usr/bin/env node
// Stand-in for `codex exec`. Behaviour is picked by the script's file name.
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-codex-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const get = (flag) => args[args.indexOf(flag) + 1];

if (mode === "slow") {
  setTimeout(() => {}, 60_000);
} else {
  const problems = [];
  if (args[0] !== "exec") problems.push("not exec");
  if (get("--sandbox") !== "read-only") problems.push("sandbox is not read-only");
  if (!args.includes('forced_login_method="chatgpt"')) problems.push("chatgpt login not forced");
  if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) problems.push("API key leaked into codex env");
  if (process.env.GEMINI_API_KEY) problems.push("Gemini key leaked into codex env");
  if (!stdin.includes("FILE: ")) problems.push("prompt has no files");
  if (stdin.includes("BEGIN OPENSSH PRIVATE KEY")) problems.push("private key reached the prompt");
  if (!fs.existsSync(get("--output-schema"))) problems.push("schema file missing");
  if (problems.length) {
    process.stderr.write(problems.join("; "));
    process.exit(2);
  }
  const file = /FILE: (\S+)/.exec(stdin)[1];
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
