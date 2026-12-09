#!/usr/bin/env node
// Stand-in for the Antigravity CLI (agy). Behaviour is picked by the script's file name.
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-agy-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);
const get = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

if (args[0] === "--version") {
  process.stdout.write("1.6.0\n");
  process.exit(0);
}

if (args[0] === "usage") {
  if (mode === "nologin") {
    process.stderr.write("Error: authentication required. Run agy to sign in.\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-09T15:17:06Z\n",
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.955, reset_time: "2026-12-16T10:17:06Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-09T15:17:06Z" },
              ],
            },
            { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }] },
          ],
        },
      },
    }),
  );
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
if (get("--mode") !== "plan") problems.push("not plan mode");
if (get("--input-format") !== "stream-json" || get("--output-format") !== "stream-json") problems.push("not stream-json");
if (args.includes("--disable-slash-commands")) problems.push("--disable-slash-commands turns plan mode off");
if (args.includes("--dangerously-skip-permissions")) problems.push("permissions skipped");
const deny = JSON.parse(get("--settings") ?? "{}").permissions?.deny ?? [];
for (const d of ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)"]) if (!deny.includes(d)) problems.push(`missing deny ${d}`);
if (get("--model") !== "gemini-4-neon-high" || get("--effort") !== "high") problems.push("not Neon/high");
if (process.env.GEMINI_API_KEY) problems.push("Gemini key passed to agy");
if (process.env.OPENAI_API_KEY) problems.push("OpenAI key leaked into agy env");
if (!stdin.includes('"ReviewModelOutput"')) problems.push("schema not in prompt");
const schemaFile = get("--json-schema");
if (schemaFile && !fs.readFileSync(schemaFile, "utf8").includes("findings")) problems.push("bad schema file");
emit({ event: "init", conversation_id: "conv-test", init: { cwd: process.cwd(), permission_mode: "request-review" } });
if (problems.length) {
  result({ status: "ERROR", error: problems.join("; "), finished_reason: "error" });
  process.exit(1);
}

const usage = { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 125 };
if (mode === "denied") {
  process.stderr.write('jetski: no output produced — a tool required the "command" permission\n');
  result({ conversation_id: "conv-test", status: "SUCCESS", response: "", num_turns: 1, usage, denied_actions: [{ action: "command", display_name: "Bash" }] });
  process.exit(0);
}

const file = /FILE: (\S+)/.exec(stdin)[1];
const body = {
  summary: "Gemini via agy summary",
  verdict: "request_changes",
  findings: [
    { severity: "medium", file, line: 4, title: "Shared bug", message: "seen too", suggestion: null },
    { severity: "info", file, line: null, title: "Gemini only", message: "only gemini", suggestion: null },
  ],
};
emit({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "{" } });
const r = { conversation_id: "conv-test", status: "SUCCESS", duration_seconds: 1.2, num_turns: 1, usage };
if (mode === "text") {
  // Two turns joined, as agy does when it re-asks for the schema.
  r.response = JSON.stringify({ draft: true }) + "\n" + JSON.stringify(body) + "\n";
  r.num_turns = 2;
} else {
  r.response = JSON.stringify(body);
  if (schemaFile) r.structured_output = body;
}
result(r);
