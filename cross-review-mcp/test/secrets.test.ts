import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseModelOutput } from "../src/parse.js";
import { Redactor, readEnvFile, redactSecretPatterns } from "../src/secrets.js";

describe("Redactor", () => {
  it("removes registered values and env secrets", () => {
    const r = new Redactor();
    r.addFromEnv({ MY_API_KEY: "supersecretvalue", PATH: "/usr/bin", SHORT_TOKEN: "abc" });
    r.add("another-secret-123");
    expect(r.redact("k=supersecretvalue p=/usr/bin x=another-secret-123 abc")).toBe(
      "k=[REDACTED] p=/usr/bin x=[REDACTED] abc",
    );
  });

  it("redacts deeply", () => {
    const r = new Redactor();
    r.add("deep-secret-value");
    expect(r.redactDeep({ a: ["deep-secret-value"], b: { c: "x deep-secret-value" }, n: 1 })).toEqual({
      a: ["[REDACTED]"],
      b: { c: "x [REDACTED]" },
      n: 1,
    });
  });

  it("redacts known key shapes", () => {
    const text = [
      "AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "sk-proj-abcdefghijklmnopqrstuvwxyz012345",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const out = redactSecretPatterns(text);
    expect(out).not.toMatch(/AIza|sk-proj|ghp_|BEGIN OPENSSH/);
  });
});

describe("readEnvFile", () => {
  it("parses a dotenv file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "env-"));
    const file = path.join(dir, ".env");
    await fs.writeFile(file, 'GEMINI_API_KEY="abc123"\n# comment\nOTHER=x\n');
    await expect(readEnvFile(file)).resolves.toEqual({ GEMINI_API_KEY: "abc123", OTHER: "x" });
    await fs.rm(dir, { recursive: true });
  });
});

describe("parseModelOutput", () => {
  const body = { summary: "s", verdict: "approve", findings: [] };

  it("accepts plain JSON", () => {
    expect(parseModelOutput(JSON.stringify(body))).toEqual(body);
  });

  it("accepts fenced JSON with prose", () => {
    expect(parseModelOutput("Sure!\n```json\n" + JSON.stringify(body) + "\n```\nDone.")).toEqual(body);
  });

  it("rejects output that does not match the schema", () => {
    expect(() => parseModelOutput(JSON.stringify({ ...body, verdict: "lgtm" }))).toThrow(/schema/);
  });

  it("rejects non-JSON", () => {
    expect(() => parseModelOutput("no json here")).toThrow(/JSON/);
  });
});
