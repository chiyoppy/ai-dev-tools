#!/usr/bin/env node
// Stand-in for the Antigravity CLI (agy). Behaviour is picked by the script's file name.
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-agy-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);
const MODELS = ["gemini-4-neon-low", "gemini-4-neon-high", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"];
const get = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

if (args[0] === "--version") {
  process.stdout.write("1.6.0\n");
  process.exit(0);
}

if (args[0] === "models") {
  if (mode === "nologin") process.exit(1);
  process.stdout.write(`${MODELS.join("\n")}\n`);
  process.exit(0);
}

const raw = fs.readFileSync(0, "utf8");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const result = (r) => emit({ event: "result", result: r });

if (mode === "nologin") {
  process.stderr.write("Error: authentication required\n");
  process.exit(1);
}

const problems = [];
let stdin = "";
try {
  const msg = JSON.parse(raw.trim());
  if (msg.event !== "user") problems.push("stdin message has no user event");
  stdin = msg.message.content;
} catch {
  problems.push("stdin is not one stream-json message");
}
if (!args.includes("-p=")) problems.push("not headless");
const write = get("--mode") === "accept-edits";
if (!write && get("--mode") !== "plan") problems.push("not plan mode");
if (get("--input-format") !== "stream-json" || get("--output-format") !== "stream-json") problems.push("not stream-json");
if (args.includes("--disable-slash-commands")) problems.push("--disable-slash-commands turns plan mode off");
if (args.includes("--dangerously-skip-permissions")) problems.push("permissions skipped");
const settings = JSON.parse(get("--settings") ?? "{}");
const deny = settings.permissions?.deny ?? [];
const allow = settings.permissions?.allow ?? [];
// A write task may run commands only inside the terminal sandbox, and never leave it.
const commands = write && allow.includes("command(*)");
if (allow.length && !commands) problems.push("unexpected allow rules");
if (commands && !(args.includes("--sandbox") && settings.enableTerminalSandbox === true)) problems.push("commands allowed without the terminal sandbox");
const required = write
  ? [commands ? "unsandboxed(*)" : "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", `read_file(${process.env.HOME}/.ssh)`, `write_file(${process.env.HOME}/.ssh)`]
  : ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)"];
for (const d of required) if (!deny.includes(d)) problems.push(`missing deny ${d}`);
if (write && (deny.includes("write_file(*)") || deny.includes("read_file(*)"))) problems.push("write task cannot read or write files");
if (write && !fs.existsSync(path.join(process.cwd(), ".git"))) problems.push("write task is not running in a checkout");
if (!write && fs.readdirSync(process.cwd()).some((name) => !name.endsWith(".schema.json"))) problems.push("read-only task is not in an empty scratch directory");
const model = get("--model");
// As the real agy: the model must be one it lists, and --effort must match the id's suffix.
if (!MODELS.includes(model)) problems.push(`model ${model} not recognized`);
else if (!model.endsWith(`-${get("--effort")}`)) problems.push(`effort ${get("--effort")} does not match ${model}`);
if (process.env.GEMINI_API_KEY) problems.push("Gemini key passed to agy");
if (process.env.OPENAI_API_KEY) problems.push("OpenAI key leaked into agy env");
const isReview = !stdin.includes("Task:\n");
if (isReview && !stdin.includes('"ReviewModelOutput"')) problems.push("schema not in prompt");
const schemaFile = get("--json-schema");
if (schemaFile && !fs.readFileSync(schemaFile, "utf8").includes("findings")) problems.push("bad schema file");
emit({ event: "init", conversation_id: "conv-test", init: { cwd: process.cwd(), permission_mode: "request-review" } });
if (problems.length) {
  result({ status: "ERROR", error: problems.join("; "), finished_reason: "error" });
  process.exit(1);
}

if (mode === "denied") {
  process.stderr.write('jetski: no output produced — a tool required the "command" permission\n');
  result({ conversation_id: "conv-test", status: "SUCCESS", response: "", num_turns: 1, denied_actions: [{ action: "command", display_name: "Bash" }] });
  process.exit(0);
}

if (!isReview) {
  if (write) fs.writeFileSync(path.join(process.cwd(), "changed-by-agy.txt"), "delegated\n");
  const told = stdin.includes("Shell commands are not available") ? "no commands" : "commands";
  result({ status: "SUCCESS", response: write ? `Edited by ${model} (${commands ? "commands in sandbox" : "edits only"}; told: ${told}).` : `Delegated analysis by ${model}.` });
  process.exit(0);
}
const file = /FILE: (\S+)/.exec(stdin)?.[1] ?? "";
const body = {
  summary: "Gemini via agy summary",
  verdict: "request_changes",
  findings: [
    { severity: "medium", file, line: 4, title: "Shared bug", message: "seen too", suggestion: null },
    { severity: "info", file, line: null, title: "Gemini only", message: "only gemini", suggestion: null },
  ],
};
emit({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "{" } });
const r = { conversation_id: "conv-test", status: "SUCCESS", duration_seconds: 1.2, num_turns: 1 };
if (mode === "text") {
  // Two turns joined, as agy does when it re-asks for the schema.
  r.response = JSON.stringify({ draft: true }) + "\n" + JSON.stringify(body) + "\n";
  r.num_turns = 2;
} else {
  r.response = JSON.stringify(body);
  if (schemaFile) r.structured_output = body;
}
result(r);
