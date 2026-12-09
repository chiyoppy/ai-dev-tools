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
    GEMINI_BACKEND: "gemini-cli",
  };
}

function agyEnv(agy = "fake-agy.mjs", extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const e = env();
  delete e.GEMINI_BACKEND;
  return { ...e, AGY_BIN: path.join(BIN, agy), GEMINI_API_KEY: GEMINI_KEY, ...extra };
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
    expect(tools.map((t) => t.name).sort()).toEqual(["agy_subagent", "cross_check", "cross_review", "cross_review_quota", "cross_review_status"]);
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

describe("cross_review_quota", () => {
  it("reports Codex limits and Gemini local usage after a review", async () => {
    const client = await connect(env());
    await client.callTool({ name: "cross_review", arguments: { paths: [file] } });
    const res = await client.callTool({ name: "cross_review_quota", arguments: {} });
    expect(res.isError).toBeFalsy();
    const text = (res.content as { text: string }[])[0]!.text;
    const report = JSON.parse(text);

    expect(report.codex.available).toBe(true);
    expect(report.codex.planType).toBe("plus");
    expect(report.codex.limits[0].primary).toMatchObject({ usedPercent: 42, remainingPercent: 58, window: "5h" });
    expect(report.codex.limits[0].secondary).toMatchObject({ remainingPercent: 89.5, window: "7d" });
    expect(report.codex.credits).toEqual({ hasCredits: true, unlimited: false, balance: "12.50" });

    expect(report.gemini.remainingKnown).toBe(false);
    expect(report.gemini.remaining).toBeNull();
    expect(report.gemini.localUsage.requestsToday).toBe(1);
    expect(report.gemini.localUsage.byModelToday["gemini-test"].requests).toBe(1);

    expect(text).not.toContain(GEMINI_KEY);
    expect(text).not.toContain(OPENAI_KEY);
  });

  it("reports Codex as unavailable with a login hint and no token", async () => {
    const client = await connect(env("fake-codex-nologin.mjs"));
    const res = await client.callTool({ name: "cross_review_quota", arguments: {} });
    const text = (res.content as { text: string }[])[0]!.text;
    const report = JSON.parse(text);
    expect(report.codex.available).toBe(false);
    expect(report.codex.reason).toContain("codex login");
    expect(text).not.toContain("eyJhbGci");
  });

  it("reports Codex as unavailable when the CLI is missing", async () => {
    const client = await connect({ ...env(), CODEX_BIN: "/nonexistent/codex" });
    const res = await client.callTool({ name: "cross_review_quota", arguments: {} });
    const report = JSON.parse((res.content as { text: string }[])[0]!.text);
    expect(report.codex).toMatchObject({ available: false });
    expect(report.codex.reason).toContain("Command not found");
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

describe("Gemini via agy (default backend)", () => {
  it("runs agy headless in plan mode and compares findings", async () => {
    const client = await connect(agyEnv());
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [file] } });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as CrossReviewOutput;
    const gemini = out.results.find((r) => r.reviewer === "gemini")!;
    expect(gemini.status, gemini.error ?? "").toBe("ok");
    expect(gemini.summary).toBe("Gemini via agy summary");
    expect(out.comparison!.agreed).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain(GEMINI_KEY);
  });

  it("parses the reply text when agy gives no structured output", async () => {
    const client = await connect(agyEnv("fake-agy-text.mjs", { AGY_JSON_SCHEMA: "0" }));
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [file], reviewers: ["gemini"] } });
    const gemini = (res.structuredContent as CrossReviewOutput).results.find((r) => r.reviewer === "gemini")!;
    expect(gemini.status, gemini.error ?? "").toBe("ok");
    expect(gemini.findings).toHaveLength(2);
  });

  it("reports a sign-in hint when agy is not signed in", async () => {
    const client = await connect(agyEnv("fake-agy-nologin.mjs"));
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [file], reviewers: ["gemini"] } });
    const gemini = (res.structuredContent as CrossReviewOutput).results.find((r) => r.reviewer === "gemini")!;
    expect(gemini.status).toBe("error");
    expect(gemini.error).toContain("sign in");

    const st = await client.callTool({ name: "cross_review_status", arguments: {} });
    const status = JSON.parse((st.content as { text: string }[])[0]!.text);
    expect(status.geminiBackend).toBe("agy");
    expect(status.reviewers.gemini.ok).toBe(false);
  });

  it("status and quota use agy usage", async () => {
    const client = await connect(agyEnv());
    await client.callTool({ name: "cross_review", arguments: { paths: [file], reviewers: ["gemini"] } });
    const st = await client.callTool({ name: "cross_review_status", arguments: {} });
    const status = JSON.parse((st.content as { text: string }[])[0]!.text);
    expect(status.reviewers.gemini).toMatchObject({ ok: true });
    expect(status.reviewers.gemini.detail).toContain("1.6.0");

    const q = await client.callTool({ name: "cross_review_quota", arguments: {} });
    const report = JSON.parse((q.content as { text: string }[])[0]!.text);
    expect(report.gemini.backend).toBe("agy");
    expect(report.gemini.available).toBe(true);
    expect(report.gemini.limits).toEqual([
      { group: "Gemini Models", id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingPercent: 95.5, resetsAt: "2026-12-16T10:17:06Z" },
      { group: "Gemini Models", id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingPercent: 80, resetsAt: "2026-12-09T15:17:06Z" },
      { group: "Claude and GPT models", id: "3p-weekly", name: null, window: "weekly", remainingPercent: 100, resetsAt: null },
    ]);
    expect(report.gemini.localUsage.requestsToday).toBe(1);
    expect(report.gemini.localUsage.tokensToday).toBe(125);
  });
});

describe("agy edge cases", () => {
  it("treats an empty SUCCESS response (denied tool) as an error", async () => {
    const client = await connect(agyEnv("fake-agy-denied.mjs"));
    const res = await client.callTool({ name: "cross_review", arguments: { paths: [file], reviewers: ["gemini"] } });
    const gemini = (res.structuredContent as CrossReviewOutput).results.find((r) => r.reviewer === "gemini")!;
    expect(gemini.status).toBe("error");
    expect(gemini.error).toContain("empty response");
    expect(gemini.error).toContain("command");
  });
});
