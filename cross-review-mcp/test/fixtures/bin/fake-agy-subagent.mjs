#!/usr/bin/env node
// Stand-in for agy when it runs a subagent task. Echoes back what it was given.
import fs from "node:fs";

const args = process.argv.slice(2);
const get = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const msg = JSON.parse(fs.readFileSync(0, "utf8").trim());
const task = msg.message.content;

if (task.includes("FAIL_PLEASE")) {
  emit({ event: "result", result: { status: "ERROR", error: "invalid model selection" } });
  process.exit(1);
}
const deny = JSON.parse(get("--settings")).permissions.deny;
emit({
  event: "result",
  result: {
    conversation_id: "conv-sub",
    status: "SUCCESS",
    duration_seconds: 2.5,
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    response: JSON.stringify({
      cwd: process.cwd(),
      mode: get("--mode"),
      model: get("--model"),
      effort: get("--effort"),
      headless: args.includes("-p="),
      deny,
      hasKey: Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY),
      task,
    }),
  },
});
