import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiProvider, ApiRequest } from "../src/adapters/api.js";
import { loadConfig } from "../src/config.js";
import { buildConsensus } from "../src/orchestrator.js";
import type { ApiProviders } from "../src/registry.js";
import { createServer } from "../src/server.js";
import type { CrossReviewOutput, ReviewerResult } from "../src/schema.js";

const bin = new URL("./fixtures/bin/", import.meta.url).pathname;
const openaiKey = "sk-proj-test-openai-key-000000000000";
const anthropicKey = "sk-ant-test-anthropic-key-0000000000";
let tmp: string;
let root: string;
let file: string;
const clients: Client[] = [];

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gateway-api-test-")));
  root = path.join(tmp, "repo");
  await fs.mkdir(root, { recursive: true });
  file = path.join(root, "main.ts");
  await fs.writeFile(file, "line1\nline2\nconst x = undefined.y;\n");
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await fs.rm(tmp, { recursive: true, force: true });
});

/** A stand-in vendor API that records each request and answers like a model would. */
function fake(answer: (request: ApiRequest) => Promise<string> | string) {
  const requests: ApiRequest[] = [];
  const keys: string[] = [];
  const factory = (key: string): ApiProvider => {
    keys.push(key);
    return { complete: async (request) => { requests.push(request); return answer(request); } };
  };
  return { factory, requests, keys };
}

const report = (title: string, line = 3, verdict = "request_changes") => (request: ApiRequest) => {
  const reviewed = /FILE: (\S+)/.exec(request.prompt)?.[1] ?? "";
  return JSON.stringify({
    summary: `Reviewed by ${request.model}.`,
    verdict,
    findings: [{ severity: "high", file: reviewed, line, title, message: "x is read from undefined", suggestion: null }],
  });
};

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AGENT_GATEWAY_ALLOWED_ROOTS: root,
    CODEX_BIN: path.join(bin, "fake-codex.mjs"),
    AGY_BIN: path.join(bin, "fake-agy.mjs"),
    AGENT_GATEWAY_LOCK_DIR: path.join(tmp, "locks"),
    OPENAI_API_KEY: openaiKey,
    ANTHROPIC_API_KEY: anthropicKey,
    ...extra,
  };
}

async function connect(apiProviders: ApiProviders, options = env()) {
  const { server } = await createServer({ config: loadConfig(options), env: options, apiProviders });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("API agents", () => {
  it("stay out of the default review and join when listed, with the schema enforced", async () => {
    const claude = fake(report("Undefined access"));
    const openai = fake(report("Undefined read", 4, "comment"));
    const client = await connect({ "claude-api": claude.factory, "openai-api": openai.factory });

    const plain = (await client.callTool({ name: "review", arguments: { paths: [file] } })).structuredContent as CrossReviewOutput;
    expect(plain.results.map((result) => result.reviewer)).toEqual(["codex", "gemini"]);
    expect(claude.requests).toHaveLength(0);

    const response = await client.callTool({
      name: "review",
      arguments: { paths: [file], agents: ["codex", "claude-api", "openai-api"], models: { "claude-api": "claude-sonnet-5-5" } },
    });
    const out = response.structuredContent as CrossReviewOutput;
    expect(out.results.map(({ reviewer, status, model }) => [reviewer, status, model])).toEqual([
      ["codex", "ok", "gpt-6.2-sol"],
      ["openai-api", "ok", "gpt-6.3-astra"],
      ["claude-api", "ok", "claude-sonnet-5-5"],
      ["gemini", "skipped", null],
    ]);
    expect(claude.keys).toEqual([anthropicKey]);
    expect(claude.requests[0]).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
    expect(claude.requests[0]!.schema).toMatchObject({ type: "object", required: ["summary", "verdict", "findings"] });
    expect(claude.requests[0]!.schema).not.toHaveProperty("$schema");
    // The schema is enforced by the API, so it is not repeated in the prompt.
    expect(claude.requests[0]!.prompt).not.toContain('"additionalProperties"');
    expect(openai.requests[0]).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });

    // Without gemini there is no pairwise comparison; consensus covers any reviewers.
    expect(out.comparison).toBeNull();
    const shared = out.consensus!.issues[0]!;
    expect(shared.reviewers.sort()).toEqual(["claude-api", "codex", "openai-api"]);
    expect(shared.findings).toHaveLength(3);
    expect(out.consensus!.verdicts).toEqual({ "codex": "request_changes", "openai-api": "comment", "claude-api": "request_changes" });
    expect(out.consensus!.agree).toBe(false);
    expect(JSON.stringify(response)).not.toContain(anthropicKey);
  });

  it("report a missing API key as that reviewer's error and keep the others", async () => {
    const gemini = fake(report("never"));
    const client = await connect({ "gemini-api": gemini.factory }, env({ GEMINI_API_KEY: "", GOOGLE_API_KEY: undefined }));
    const out = (await client.callTool({ name: "review", arguments: { paths: [file], agents: ["codex", "gemini-api"] } })).structuredContent as CrossReviewOutput;
    expect(out.results[0]).toMatchObject({ reviewer: "codex", status: "ok" });
    expect(out.results[1]).toMatchObject({ reviewer: "gemini-api", status: "error" });
    expect(out.results[1]!.error).toContain("set GEMINI_API_KEY or GOOGLE_API_KEY");
    expect(gemini.keys).toEqual([]);

    const withGoogleKey = fake(report("ok"));
    const client2 = await connect({ "gemini-api": withGoogleKey.factory }, env({ GOOGLE_API_KEY: "AIza-google-key-for-tests" }));
    const out2 = (await client2.callTool({ name: "cross_check", arguments: { claim: "x is undefined", agents: ["gemini-api"] } })).structuredContent as CrossReviewOutput;
    expect(out2.results[0]).toMatchObject({ reviewer: "gemini-api", status: "ok", model: "gemini-4-neon" });
    expect(withGoogleKey.requests[0]).toMatchObject({ effort: "high" });
  });

  it("run read-only delegation with free text, and refuse workspace-write", async () => {
    const claude = fake((request) => `Done. Effort ${request.effort}; schema ${request.schema ? "set" : "none"}. Key ${anthropicKey}`);
    const client = await connect({ "claude-api": claude.factory });
    const response = await client.callTool({
      name: "delegate",
      arguments: { task: "Explain line 3.", agent: "claude-api", paths: [file], effort: "max" },
    });
    expect(response.structuredContent).toMatchObject({
      agent: "claude-api", permission: "read-only", model: "claude-opus-5-5", status: "ok",
      response: "Done. Effort max; schema none. Key [REDACTED]",
    });
    expect(claude.requests[0]!.prompt).toContain("const x = undefined.y;");

    const write = await client.callTool({
      name: "delegate",
      arguments: { task: "Fix it.", agent: "claude-api", permission: "workspace-write", workspace: root },
    });
    expect(write.isError).toBe(true);
    expect(JSON.stringify(write.content)).toContain("claude-api does not support workspace-write");
  });

  it("time out on the task's deadline and turn API errors into reviewer errors", async () => {
    const slow = fake((request) => new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const failing = fake(() => {
      throw Object.assign(new Error("invalid x-api-key"), { status: 401 });
    });
    const client = await connect({ "openai-api": slow.factory, "claude-api": failing.factory });
    const out = (await client.callTool({
      name: "review", arguments: { paths: [file], agents: ["openai-api", "claude-api"], timeoutSec: 10 },
    }, undefined, { timeout: 30_000 })).structuredContent as CrossReviewOutput;
    expect(out.results[0]).toMatchObject({ reviewer: "openai-api", status: "timeout" });
    expect(out.results[1]).toMatchObject({ reviewer: "claude-api", status: "error" });
    expect(out.results[1]!.error).toContain("HTTP 401");
    expect(out.results[1]!.error).toContain("(check ANTHROPIC_API_KEY)");
    expect(out.consensus).toBeNull();
  }, 30_000);

  it("can be tuned through the environment", () => {
    expect(loadConfig({})).toMatchObject({
      openaiApiModel: "gpt-6.3-astra", openaiApiEffort: "medium",
      geminiApiModel: "gemini-4-neon", geminiApiEffort: "high",
      claudeApiModel: "claude-opus-5-5", claudeApiEffort: "high",
      maxConcurrency: { api: 2 },
    });
    expect(loadConfig({ CLAUDE_API_MODEL: "claude-sonnet-5-5", CLAUDE_API_EFFORT: "default", API_MAX_CONCURRENCY: "4" }))
      .toMatchObject({ claudeApiModel: "claude-sonnet-5-5", claudeApiEffort: undefined, maxConcurrency: { api: 4 } });
    expect(() => loadConfig({ OPENAI_API_EFFORT: "extreme" })).toThrow("OPENAI_API_EFFORT");
  });
});

describe("consensus", () => {
  const result = (reviewer: ReviewerResult["reviewer"], lines: number[], verdict: ReviewerResult["verdict"] = "comment"): ReviewerResult => ({
    reviewer, status: "ok", durationMs: 1, model: null, summary: "", verdict, error: null,
    findings: lines.map((line) => ({ severity: line > 50 ? "critical" : "low", file: "/a.ts", line, title: `L${line}`, message: "", suggestion: null })),
  });

  it("needs two successful reviewers", () => {
    expect(buildConsensus([result("codex", [1]), { ...result("gemini", [1]), status: "error" }])).toBeNull();
  });

  it("lets each reviewer join an issue once and orders by agreement, then severity", () => {
    const out = buildConsensus([result("codex", [10, 11, 90]), result("claude-api", [12]), result("gemini-api", [60], "comment")])!;
    expect(out.issues.map((issue) => [issue.line, issue.reviewers])).toEqual([
      [10, ["codex", "claude-api"]], [90, ["codex"]], [60, ["gemini-api"]], [11, ["codex"]],
    ]);
    expect(out.agree).toBe(true);
  });
});
