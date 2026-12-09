import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("Gemini backend config", () => {
  it("defaults to agy", () => {
    expect(loadConfig({ HOME: "/nonexistent" }).geminiBackend).toBe("agy");
  });

  it("uses Gemini 4 Neon with high effort unless told otherwise", () => {
    expect(loadConfig({})).toMatchObject({ agyModel: "gemini-4-neon-high", agyEffort: "high" });
    expect(loadConfig({ AGY_MODEL: "gemini-4-hydrogen-high", AGY_EFFORT: "xhigh" })).toMatchObject({ agyModel: "gemini-4-hydrogen-high", agyEffort: "xhigh" });
    const c = loadConfig({ AGY_MODEL: "default", AGY_EFFORT: "default" });
    expect(c.agyModel).toBeUndefined();
    expect(c.agyEffort).toBeUndefined();
  });

  it("accepts gemini-cli and rejects unknown values", () => {
    expect(loadConfig({ GEMINI_BACKEND: "gemini-cli" }).geminiBackend).toBe("gemini-cli");
    expect(() => loadConfig({ GEMINI_BACKEND: "vertex" })).toThrow(/GEMINI_BACKEND/);
    expect(() => loadConfig({ AGY_EFFORT: "turbo" })).toThrow(/AGY_EFFORT/);
  });

  it("finds agy in ~/.local/bin when AGY_BIN is not set", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "home-"));
    try {
      expect(loadConfig({ HOME: home }).agyBin).toBe("agy");
      await fs.mkdir(path.join(home, ".local", "bin"), { recursive: true });
      await fs.writeFile(path.join(home, ".local", "bin", "agy"), "");
      expect(loadConfig({ HOME: home }).agyBin).toBe(path.join(home, ".local", "bin", "agy"));
      expect(loadConfig({ HOME: home, AGY_BIN: "~/x/agy" }).agyBin).toBe(path.join(os.homedir(), "x", "agy"));
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
