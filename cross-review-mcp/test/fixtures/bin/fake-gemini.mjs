#!/usr/bin/env node
// Stand-in for Gemini CLI headless mode. Behaviour is picked by the script's file name.
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-gemini-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const get = (flag) => args[args.indexOf(flag) + 1];
const key = process.env.GEMINI_API_KEY ?? "";

if (mode === "fail") {
  // Real CLIs sometimes echo request details; the server must redact the key.
  process.stderr.write(`request failed with key=${key}\n`);
  process.exit(1);
}
if (key.includes("REVOKED")) {
  // Real CLI prints the error envelope on stderr after a stack trace.
  process.stderr.write("Error: request failed\n" + JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }) + "\n");
  process.exit(1);
}
const problems = [];
if (!key) problems.push("no GEMINI_API_KEY");
if (get("--approval-mode") !== "plan") problems.push("not plan mode");
if (get("-e") !== "none") problems.push("extensions not disabled");
if (get("--output-format") !== "json") problems.push("not json output");
if (process.env.OPENAI_API_KEY) problems.push("OpenAI key leaked into gemini env");
if (!stdin.includes('"ReviewModelOutput"')) problems.push("schema not in prompt");
if (problems.length) {
  process.stdout.write(JSON.stringify({ error: { message: problems.join("; ") } }));
  process.exit(1);
}
const file = /FILE: (\S+)/.exec(stdin)[1];
const body = {
  summary: `Gemini summary (echoing ${key})`,
  verdict: "request_changes",
  findings: [
    { severity: "medium", file, line: 4, title: "Shared bug", message: "seen too", suggestion: null },
    { severity: "info", file, line: null, title: "Gemini only", message: "only gemini", suggestion: null },
  ],
};
process.stdout.write(
  JSON.stringify({ response: "Here you go:\n```json\n" + JSON.stringify(body) + "\n```", stats: { models: { "gemini-test": {} } } }),
);
