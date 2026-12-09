import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bin");
let tmp: string;
let root: string;

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sub-")));
  root = path.join(tmp, "repo");
  await fs.mkdir(root);
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: "/Users/someone",
    CROSS_REVIEW_ALLOWED_ROOTS: root,
    AGY_BIN: path.join(BIN, "fake-agy-subagent.mjs"),
    GEMINI_API_KEY: "AIzaTESTKEY-not-real-0123456789abcdefghij",
    OPENAI_API_KEY: "sk-test-openai-key-that-must-not-leak-000",
    ...extra,
  };
}

async function call(args: Record<string, unknown>, e = env()) {
  const { server } = await createServer({ config: loadConfig(e), env: e });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client.callTool({ name: "agy_subagent", arguments: args });
}

function parse(res: Awaited<ReturnType<typeof call>>) {
  const text = (res.content as { text: string }[])[0]!.text;
  return JSON.parse(text) as { status: string; response: string; mode: string; model: string; effort: string; conversationId: string };
}

describe("agy_subagent", () => {
  it("runs read-only on Opus 5.5 high by default", async () => {
    const res = await call({ task: "Summarize the repo", cwd: root });
    expect(res.isError).toBeFalsy();
    const out = parse(res);
    expect(out).toMatchObject({ status: "SUCCESS", mode: "plan", model: "claude-opus-5-5-high", effort: "high", conversationId: "conv-sub" });
    const seen = JSON.parse(out.response);
    expect(seen).toMatchObject({ cwd: root, mode: "plan", model: "claude-opus-5-5-high", effort: "high", headless: true, hasKey: false });
    expect(seen.deny).toEqual(expect.arrayContaining(["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "read_file(/Users/someone/.ssh)"]));
    expect(seen.task).toContain("Summarize the repo");
    expect(seen.task).toContain("read-only");
  });

  it("allows edits only when asked", async () => {
    const out = parse(await call({ task: "Fix the typo", cwd: root, allowWrites: true }));
    expect(out.mode).toBe("accept-edits");
    const seen = JSON.parse(out.response);
    expect(seen.mode).toBe("accept-edits");
    expect(seen.deny).not.toContain("write_file(*)");
    expect(seen.deny).toEqual(expect.arrayContaining(["command(*)", "write_file(/Users/someone/.ssh)"]));
  });

  it("refuses a cwd outside the allowed directories", async () => {
    const res = await call({ task: "x", cwd: tmp });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/outside the allowed directories/);
  });

  it("reports agy errors", async () => {
    const res = await call({ task: "FAIL_PLEASE", cwd: root });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/invalid model selection/);
  });

  it("takes the model and effort from the environment", async () => {
    const out = parse(await call({ task: "x", cwd: root }, env({ AGY_SUBAGENT_MODEL: "claude-sonnet-5-5-medium", AGY_SUBAGENT_EFFORT: "medium" })));
    expect(out).toMatchObject({ model: "claude-sonnet-5-5-medium", effort: "medium" });
  });

  it("rejects a model whose effort suffix conflicts with the effort", () => {
    expect(() => loadConfig(env({ AGY_SUBAGENT_MODEL: "claude-opus-5-5-medium" }))).toThrow(/make them match/);
  });
});
