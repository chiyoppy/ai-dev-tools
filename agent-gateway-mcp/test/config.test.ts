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

  it("defaults the Opus delegate profile to claude-opus-5-5-high and rejects a mismatched effort", () => {
    expect(loadConfig({})).toMatchObject({ agyOpusModel: "claude-opus-5-5-high", agyOpusEffort: "high" });
    expect(loadConfig({ AGY_OPUS_MODEL: "claude-opus-5-5-medium", AGY_OPUS_EFFORT: "medium" }))
      .toMatchObject({ agyOpusModel: "claude-opus-5-5-medium", agyOpusEffort: "medium" });
    expect(() => loadConfig({ AGY_OPUS_EFFORT: "medium" })).toThrow("AGY_OPUS_MODEL");
  });
});
