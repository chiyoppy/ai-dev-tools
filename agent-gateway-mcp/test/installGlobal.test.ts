import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "../..");
const script = path.join(repo, "agent-gateway-mcp", "scripts", "install-global.mjs");
const hook = path.join(repo, "claude-global", "hooks", "deny-direct-agent-cli.mjs");

let home: string;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gateway-global-")));
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const install = (...args: string[]) => exec(process.execPath, [script, "--home", home, ...args]);
const settings = async () => JSON.parse(await fs.readFile(path.join(home, ".claude", "settings.json"), "utf8"));

describe("install-global", () => {
  it("installs the rule and the hook, keeps other settings, and changes nothing on a second run", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    const before = { model: "opus", hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "true" }] }] } };
    await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify(before));

    await install();
    expect(await fs.readFile(path.join(home, ".claude", "rules", "agent-gateway-routing.md"), "utf8")).toContain("agent-gateway-mcp");
    // The seat table is created once and then left to the user.
    const seats = path.join(home, ".claude", "rules", "agent-gateway-models.md");
    await fs.writeFile(seats, "mine\n");
    expect((await install()).stdout).toContain(`unchanged: ${seats}`);
    expect(await fs.readFile(seats, "utf8")).toBe("mine\n");
    const after = await settings();
    expect(after.model).toBe("opus");
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(after.hooks.PreToolUse[1]).toMatchObject({ matcher: "Bash", hooks: [{ type: "command" }] });
    expect(after.hooks.PreToolUse[1].hooks[0].command).toContain(path.join(home, ".claude", "hooks", "deny-direct-agent-cli.mjs"));
    const backups = (await fs.readdir(path.join(home, ".claude"))).filter((name) => name.endsWith(".bak"));
    expect(backups).toHaveLength(1);

    const second = await install();
    expect(second.stdout.split("\n").filter(Boolean).every((line) => line.startsWith("unchanged:"))).toBe(true);
    expect(await settings()).toEqual(after);
  });

  it("writes nothing on a dry run and removes the hook with --no-hook", async () => {
    const dry = await install("--dry-run");
    expect(dry.stdout).toContain("would be created");
    await expect(fs.access(path.join(home, ".claude"))).rejects.toMatchObject({ code: "ENOENT" });

    await install();
    await install("--no-hook");
    expect((await settings()).hooks.PreToolUse).toEqual([]);
  });

  it("leaves an invalid settings file untouched", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "{ not json");
    await expect(install()).rejects.toMatchObject({ code: 1 });
    expect(await fs.readFile(path.join(home, ".claude", "settings.json"), "utf8")).toBe("{ not json");
  });
});

describe("deny-direct-agent-cli hook", () => {
  const run = (command: unknown) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [hook], (error, _stdout, stderr) =>
      resolve({ code: error ? (error.code as number) : 0, stderr }));
    child.stdin!.end(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
  });

  it.each([
    "codex exec --model x -",
    "cd repo && /opt/homebrew/bin/codex exec 'review this'",
    "FOO=1 codex -c a=b e -",
    "cat prompt.txt | ~/.local/bin/agy -p= --mode plan",
    "agy --model gemini-4-neon-high -p 'hello'",
    "echo $(agy --print hi)",
  ])("refuses %s", async (command) => {
    const result = await run(command);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("agent-gateway-mcp");
  });

  it.each([
    "codex login status",
    "codex --version",
    "agy models",
    "agy usage --json",
    "git commit -m 'stop codex exec from running'",
    "grep -r 'agy -p' docs",
    "node drive.mjs call --codex real review '{}'",
    42,
  ])("allows %s", async (command) => {
    expect((await run(command)).code).toBe(0);
  });
});
