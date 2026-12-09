#!/usr/bin/env node
// Stand-in for `codex exec`. Behaviour is picked by the script's file name.
import fs from "node:fs";
import path from "node:path";

const mode = path.basename(process.argv[1]).replace(/^fake-codex-?/, "").replace(/\.mjs$/, "") || "ok";
const args = process.argv.slice(2);

if (args.at(-1) === "app-server") {
  appServer();
} else {
  exec();
}

// Stand-in for `codex app-server`: JSONL JSON-RPC on stdio, like the real one.
function appServer() {
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  let initialized = false;
  let buf = "";
  process.stdin.on("data", (b) => {
    buf += b.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if ("jsonrpc" in msg) process.exit(3);
      if (msg.method === "initialize") {
        if (!msg.params?.clientInfo?.name) return send({ id: msg.id, error: { code: -32600, message: "clientInfo required" } });
        send({ id: msg.id, result: { userAgent: "fake" } });
      } else if (msg.method === "initialized") {
        initialized = true;
        send({ method: "account/updated", params: {} }); // unrelated notification
      } else if (msg.method === "account/rateLimits/read") {
        if (!initialized) return send({ id: msg.id, error: { code: -32002, message: "Not initialized" } });
        if (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) {
          return send({ id: msg.id, error: { code: -1, message: "key leaked into codex env" } });
        }
        if (!args.includes('sandbox_mode="read-only"')) return send({ id: msg.id, error: { code: -1, message: "not read-only" } });
        if (mode === "nologin") {
          return send({ id: msg.id, error: { code: -32600, message: "codex account authentication required to read rate limits (token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4eHh4eHgifQ.c2lnbmF0dXJlLXZhbHVl)" } });
        }
        const snap = {
          limitId: "codex",
          limitName: null,
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1765280000 },
          secondary: { usedPercent: 10.5, windowDurationMins: 10080, resetsAt: 1765800000 },
          credits: { hasCredits: true, unlimited: false, balance: "12.50" },
          planType: "plus",
        };
        send({ id: msg.id, result: { rateLimits: snap, rateLimitsByLimitId: { codex: snap } } });
      }
    }
  });
}

function exec() {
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
}
