import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("gateway config", () => {
  it("defaults to Sol Medium and Neon High, with write access denied", () => {
    expect(loadConfig({})).toMatchObject({
      codexModel: "gpt-6.2-sol", codexEffort: "medium",
      agyModel: "gemini-4-neon-high", agyEffort: "high", writableRoots: [],
    });
  });

  it("honors explicit profiles and prioritizes renamed settings", () => {
    expect(loadConfig({
      AGENT_GATEWAY_ALLOWED_ROOTS: "/new",
      CROSS_REVIEW_ALLOWED_ROOTS: "/old",
      CROSS_REVIEW_MAX_FILES: "9",
      AGY_MODEL: "default",
      AGY_EFFORT: "default",
      AGENT_GATEWAY_LEGACY_TOOLS: "false",
    })).toMatchObject({
      allowedRoots: ["/new"], maxFiles: 9, agyModel: undefined, agyEffort: undefined, legacyTools: false,
    });
    expect(() => loadConfig({ AGY_EFFORT: "bad" })).toThrow("AGY_EFFORT");
  });
});
