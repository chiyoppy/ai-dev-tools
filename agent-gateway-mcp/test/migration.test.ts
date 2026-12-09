import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const gateway = path.resolve(import.meta.dirname, "..");
const script = path.join(gateway, "scripts", "migrate-mcp.mjs");

it("migrates the real file format, backs it up and is safe to run again", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gateway-migration-")));
  try {
    // Give the migration script a fixture checkout to validate without a prebuilt dist.
    const checkout = path.join(temp, "checkout");
    const target = path.join(checkout, "agent-gateway-mcp");
    await fs.mkdir(path.join(target, "scripts"), { recursive: true });
    await fs.mkdir(path.join(target, "dist"));
    const fixtureScript = path.join(target, "scripts", "migrate-mcp.mjs");
    await fs.copyFile(script, fixtureScript);
    await fs.writeFile(path.join(target, "dist", "index.js"), "");
    const config = path.join(temp, ".claude.json");
    const original = JSON.stringify({
      mcpServers: {
        "cross-review": {
          command: process.execPath,
          args: [path.join(checkout, "cross-review-mcp", "dist", "index.js")],
          env: {
            CROSS_REVIEW_ALLOWED_ROOTS: checkout, CODEX_MODEL: "gpt-6.2-sol",
            GEMINI_API_KEY: "placeholder", GEMINI_ENV_FILE: "/custom/previous-auth",
          },
        },
        unrelated: { command: "keep" },
      },
    });
    await fs.writeFile(config, original, { mode: 0o600 });

    const dryRun = await exec(process.execPath, [fixtureScript, "--dry-run", config]);
    expect(dryRun.stdout).toContain("Would migrate 1");
    expect(await fs.readFile(config, "utf8")).toBe(original);

    const applied = await exec(process.execPath, [fixtureScript, config]);
    expect(applied.stdout).toContain("Migrated 1");
    expect(JSON.parse(await fs.readFile(config, "utf8")).mcpServers).toEqual({
      "agent-gateway-mcp": {
        command: process.execPath,
        args: [path.join(target, "dist", "index.js")],
        env: {
          AGENT_GATEWAY_ALLOWED_ROOTS: checkout, CODEX_MODEL: "gpt-6.2-sol",
          AGENT_GATEWAY_DENIED_PATHS: "/custom/previous-auth",
        },
      },
      unrelated: { command: "keep" },
    });
    expect((await fs.stat(config)).mode & 0o777).toBe(0o600);
    const backup = (await fs.readdir(temp)).find((entry) => entry.endsWith(".bak"))!;
    expect(await fs.readFile(path.join(temp, backup), "utf8")).toBe(original);
    const repeated = await exec(process.execPath, [fixtureScript, config]);
    expect(repeated.stdout).toContain("No matching cross-review registrations");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
