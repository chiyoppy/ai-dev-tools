import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "../..");
const bin = path.join(repo, "agent-gateway-mcp", "test", "fixtures", "bin");
const entryPoint = path.join(repo, "agent-gateway-mcp", "dist", "index.js");

let home: string;
let projects: string;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gateway-setup-")));
  projects = path.join(home, "Projects");
  await fs.mkdir(projects);
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const setup = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => exec("bash", [path.join(repo, "setup.sh"), "--skip-build", ...args], {
  env: {
    PATH: process.env.PATH, HOME: home,
    CLAUDE_BIN: path.join(bin, "fake-claude.mjs"), CODEX_BIN: path.join(bin, "fake-codex.mjs"), AGY_BIN: path.join(bin, "fake-agy.mjs"),
    AGENT_GATEWAY_LOCK_DIR: path.join(home, "locks"),
    ...extra,
  },
});
const registration = async () => JSON.parse(await fs.readFile(path.join(home, ".claude.json"), "utf8")).mcpServers["agent-gateway-mcp"];

// setup.sh starts the built server for its last step.
it.skipIf(!(await fs.access(entryPoint).then(() => true, () => false)))(
  "sets up a new machine, changes nothing on a second run, and keeps existing settings on an update",
  async () => {
    const dry = await setup(["--dry-run"]);
    expect(dry.stdout).toContain("nothing was changed");
    await expect(fs.access(path.join(home, ".claude.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(home, ".claude"))).rejects.toMatchObject({ code: "ENOENT" });

    const first = await setup();
    expect(first.stdout).toContain("all agents are ready");
    expect(first.stdout).toContain("pstack is not installed");
    expect(await registration()).toEqual({
      type: "stdio", command: process.execPath, args: [entryPoint],
      env: {
        AGENT_GATEWAY_ALLOWED_ROOTS: projects, AGENT_GATEWAY_WORKTREE_REPOS: projects, AGENT_GATEWAY_MAX_CONCURRENCY: "2",
        CODEX_BIN: path.join(bin, "fake-codex.mjs"), AGY_BIN: path.join(bin, "fake-agy.mjs"),
      },
    });
    await fs.access(path.join(home, ".claude", "rules", "agent-gateway-routing.md"));
    await fs.access(path.join(home, ".claude", "hooks", "deny-direct-agent-cli.mjs"));

    const second = await setup();
    expect(second.stdout).toContain("nothing to change");
    expect(second.stdout).not.toContain("previous registration saved");

    // Settings the user already has survive; an option replaces only what it names.
    const config = JSON.parse(await fs.readFile(path.join(home, ".claude.json"), "utf8"));
    config.mcpServers["agent-gateway-mcp"].env.CODEX_MODEL = "gpt-6.2-sol";
    config.mcpServers["agent-gateway-mcp"].env.AGENT_GATEWAY_MAX_CONCURRENCY = "3";
    await fs.writeFile(path.join(home, ".claude.json"), JSON.stringify(config));
    const other = path.join(home, "Work");
    await fs.mkdir(other);
    const third = await setup(["--projects-root", other, "--agy-write", "off", "--no-hook"]);
    expect(third.stdout).toContain("previous registration saved");
    expect((await registration()).env).toMatchObject({
      CODEX_MODEL: "gpt-6.2-sol", AGENT_GATEWAY_MAX_CONCURRENCY: "3", AGENT_GATEWAY_ALLOWED_ROOTS: other,
      AGENT_GATEWAY_WORKTREE_REPOS: other, AGY_WORKSPACE_WRITE: "0",
    });
    expect(third.stdout).toContain("agy may write:    no");
    expect(third.stdout).toMatch(/antigravity\s+ok\s+gemini-4-neon-high, read-only, up to 3 at once/);
    expect(JSON.parse(await fs.readFile(path.join(home, ".claude", "settings.json"), "utf8")).hooks.PreToolUse).toEqual([]);
  },
  60_000,
);

it("stops before changing anything when a CLI is missing", async () => {
  const result = await setup([], { AGY_BIN: path.join(home, "no-such-agy") }).catch((error) => error);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("MISSING  Antigravity CLI");
  await expect(fs.access(path.join(home, ".claude.json"))).rejects.toMatchObject({ code: "ENOENT" });
});
