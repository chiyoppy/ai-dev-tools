import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { runCrossReview } from "../src/orchestrator.js";
import type { CrossReviewOutput } from "../src/schema.js";
import { createServer } from "../src/server.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bin");
const GEMINI_KEY = "AIzaTESTKEY-not-real-0123456789abcdefghij";
const OPENAI_KEY = "sk-test-openai-key-that-must-not-leak-000";

let tmp: string;
let root: string;
let envFile: string;
let file: string;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "srv-")));
  root = path.join(tmp, "repo");
  await fs.mkdir(root);
  file = path.join(root, "main.ts");
  await fs.writeFile(file, "line1\nline2\nconst x = undefined.y;\nline4\n");
  await fs.writeFile(path.join(root, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n");
  // Stands in for the .env that 1Password Environments mounts.
  envFile = path.join(root, "gemini.env");
  await fs.writeFile(envFile, `GEMINI_API_KEY=${GEMINI_KEY}\n`);
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function env(codex = "fake-codex.mjs", gemini = "fake-gemini.mjs"): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENAI_API_KEY: OPENAI_KEY,
    CROSS_REVIEW_ALLOWED_ROOTS: root,
    CODEX_BIN: path.join(BIN, codex),
    GEMINI_BIN: path.join(BIN, gemini),
    GEMINI_ENV_FILE: envFile,
  };
}

async function connect(e: NodeJS.ProcessEnv) {
  const { server } = await createServer({ config: loadConfig(e), env: e });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

describe("cross_review over MCP", () => {
  it("lists the tools", async () => {
    const client = await connect(env());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["cross_check", "cross_review", "cross_review_status"]);
  });

  it("runs both reviewers and compares their findings", async () => {
    const client = await connect(env());
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [root] } });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as CrossReviewOutput;

    expect(out.files).toEqual([file]); // gemini.env and id_ed25519 are excluded
    const codex = out.results.find((r) => r.reviewer === "codex")!;
    const gemini = out.results.find((r) => r.reviewer === "gemini")!;
    expect(codex.status, codex.error ?? "").toBe("ok");
    expect(gemini.status, gemini.error ?? "").toBe("ok");
    expect(gemini.model).toBe("gemini-test");

    expect(out.comparison!.agreed).toHaveLength(1);
    expect(out.comparison!.agreed[0]!.line).toBe(3);
    expect(out.comparison!.codexOnly.map((f) => f.title)).toEqual(["Codex only"]);
    expect(out.comparison!.geminiOnly.map((f) => f.title)).toEqual(["Gemini only"]);
    expect(out.comparison!.verdicts.agree).toBe(true);

    // Gemini echoed its key in the summary; it must not come back out.
    const text = JSON.stringify(res);
    expect(text).not.toContain(GEMINI_KEY);
    expect(text).not.toContain(OPENAI_KEY);
    expect(gemini.summary).toContain("[REDACTED]");
  });

  it("refuses secrets and paths outside the allowlist", async () => {
    const client = await connect(env());
    for (const p of [path.join(root, ".env"), path.join(root, "id_ed25519"), envFile, "/etc/passwd", path.join(os.homedir(), ".ssh", "id_rsa")]) {
      const res = await client.callTool({ name: "cross_review", arguments: { paths: [p] } });
      expect(res.isError, p).toBe(true);
    }
  });

  it("returns a partial result when one reviewer fails, without leaking the key", async () => {
    const client = await connect(env("fake-codex.mjs", "fake-gemini-fail.mjs"));
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [file] } });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as CrossReviewOutput;
    expect(out.results.find((r) => r.reviewer === "codex")!.status).toBe("ok");
    const gemini = out.results.find((r) => r.reviewer === "gemini")!;
    expect(gemini.status).toBe("error");
    expect(gemini.error).toContain("[REDACTED]");
    expect(out.comparison).toBeNull();
    expect(JSON.stringify(res)).not.toContain(GEMINI_KEY);
  });

  it("can ask a single reviewer", async () => {
    const client = await connect(env());
    const res = await client.callTool({ name: "cross_check", arguments: { paths: [file], claim: "Line 3 crashes.", reviewers: ["gemini"] } });
    const out = res.structuredContent as CrossReviewOutput;
    expect(out.results.find((r) => r.reviewer === "gemini")!.status).toBe("ok");
    expect(out.results.find((r) => r.reviewer === "codex")!.status).toBe("skipped");
  });

  it("reports status without key values", async () => {
    const client = await connect(env());
    const res = await client.callTool({ name: "cross_review_status", arguments: {} });
    const text = JSON.stringify(res);
    expect(text).toContain(root);
    expect(text).not.toContain(GEMINI_KEY);
  });
});

describe("timeouts", () => {
  it("marks a slow reviewer as timed out and keeps the other result", async () => {
    const e = env("fake-codex-slow.mjs");
    const { deps } = await createServer({ config: loadConfig(e), env: e });
    const started = Date.now();
    const out = await runCrossReview({ mode: "review", paths: [file], timeoutSec: 1 }, deps);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.results.find((r) => r.reviewer === "codex")!.status).toBe("timeout");
    expect(out.results.find((r) => r.reviewer === "gemini")!.status).toBe("ok");
  });
});
