import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPath, collectFiles, PathAccessError, resolveRoots, secretReason } from "../src/pathGuard.js";

let tmp: string;
let root: string;
let outside: string;
const limits = { maxFiles: 50, maxFileBytes: 10_000, maxTotalBytes: 100_000 };

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pg-")));
  root = path.join(tmp, "repo");
  outside = path.join(tmp, "outside");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(path.join(root, "node_modules", "x"), { recursive: true });
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  await fs.writeFile(path.join(root, "src", "b.ts"), "const k = 'AIzaSyA1234567890abcdefghijklmnopqrstuv';\n");
  await fs.writeFile(path.join(root, ".env"), "GEMINI_API_KEY=secret\n");
  await fs.writeFile(path.join(root, ".env.local"), "X=1\n");
  await fs.writeFile(path.join(root, ".env.example"), "GEMINI_API_KEY=\n");
  await fs.writeFile(path.join(root, "server.pem"), "pem\n");
  await fs.writeFile(path.join(root, "big.txt"), "x".repeat(20_000));
  await fs.writeFile(path.join(root, "bin.dat"), Buffer.from([1, 0, 2]));
  await fs.writeFile(path.join(root, "node_modules", "x", "index.js"), "x\n");
  await fs.writeFile(path.join(root, ".git", "config"), "[remote]\n");
  await fs.writeFile(path.join(outside, "secret.ts"), "outside\n");
  await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "src", "link.ts"));
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("secretReason", () => {
  it.each([
    "/home/u/.env",
    "/home/u/proj/.env.production",
    "/home/u/.ssh/config",
    "/home/u/.ssh",
    "/home/u/.aws/credentials",
    "/home/u/.codex/auth.json",
    "/home/u/.config/gcloud/application_default_credentials.json",
    "/home/u/proj/id_ed25519",
    "/home/u/proj/key.pem",
    "/home/u/proj/.npmrc",
    "/home/u/proj/.git/config",
    "/home/u/proj/service-account-prod.json",
    "/home/u/proj/terraform.tfstate",
  ])("refuses %s", (p) => {
    expect(secretReason(p)).not.toBeNull();
  });

  it.each(["/home/u/proj/src/index.ts", "/home/u/proj/.env.example", "/home/u/proj/gcloud/deploy.ts", "/home/u/proj/README.md"])(
    "allows %s",
    (p) => {
      expect(secretReason(p)).toBeNull();
    },
  );
});

describe("checkPath", () => {
  it("accepts a file inside the root", async () => {
    const roots = await resolveRoots([root]);
    await expect(checkPath(path.join(root, "src", "a.ts"), roots)).resolves.toBe(path.join(root, "src", "a.ts"));
  });

  it("refuses relative paths", async () => {
    await expect(checkPath("src/a.ts", [root])).rejects.toBeInstanceOf(PathAccessError);
  });

  it("refuses paths outside the allowlist", async () => {
    await expect(checkPath(path.join(outside, "secret.ts"), [root])).rejects.toThrow(/outside the allowed/);
  });

  it("refuses ../ traversal", async () => {
    await expect(checkPath(path.join(root, "..", "outside", "secret.ts"), [root])).rejects.toThrow(/outside the allowed/);
  });

  it("refuses a symlink that points outside the allowlist", async () => {
    await expect(checkPath(path.join(root, "src", "link.ts"), [root])).rejects.toThrow(/outside the allowed/);
  });

  it("refuses .env even inside the root", async () => {
    await expect(checkPath(path.join(root, ".env"), [root])).rejects.toThrow(/secret file/);
  });

  it("refuses extra denied files", async () => {
    await fs.writeFile(path.join(root, "op.env.txt"), "x");
    await expect(checkPath(path.join(root, "op.env.txt"), [root], [path.join(root, "op.env.txt")])).rejects.toThrow(/secret/);
    await fs.rm(path.join(root, "op.env.txt"));
  });

  it("refuses everything when no roots are configured", async () => {
    await expect(checkPath(path.join(root, "src", "a.ts"), [])).rejects.toThrow(/none configured/);
  });
});

describe("collectFiles", () => {
  it("walks a directory, skipping secrets, noise, binaries and big files", async () => {
    const { files, skipped } = await collectFiles([root], [root], limits);
    const names = files.map((f) => path.relative(root, f.path)).sort();
    expect(names).toEqual([".env.example", "src/a.ts", "src/b.ts"]);
    const reasons = Object.fromEntries(skipped.map((s) => [path.relative(root, s.path), s.reason]));
    expect(reasons[".env"]).toMatch(/secret/);
    expect(reasons[".env.local"]).toMatch(/secret/);
    expect(reasons["server.pem"]).toMatch(/secret/);
    expect(reasons["big.txt"]).toMatch(/larger than/);
    expect(reasons["bin.dat"]).toMatch(/binary/);
    expect(reasons["src/link.ts"]).toMatch(/outside/);
    expect(Object.keys(reasons).some((k) => k.startsWith("node_modules") || k.startsWith(".git"))).toBe(false);
  });

  it("redacts secret-shaped strings in file contents", async () => {
    const { files } = await collectFiles([path.join(root, "src", "b.ts")], [root], limits);
    expect(files[0]!.content).not.toContain("AIza");
    expect(files[0]!.content).toContain("[REDACTED]");
  });

  it("enforces the file limit", async () => {
    const { files, skipped } = await collectFiles([root], [root], { ...limits, maxFiles: 1 });
    expect(files).toHaveLength(1);
    expect(skipped.some((s) => /file limit/.test(s.reason))).toBe(true);
  });
});

describe(".claude directories", () => {
  it("reads project skills and worktrees but not settings or the home directory's .claude", () => {
    for (const allowed of [
      "/work/app/.claude/skills/verify-app/SKILL.md",
      "/work/app/.claude/worktrees/arena-1/src/a.ts",
      "/work/app/.claude/worktrees/arena-1/.claude/skills/verify-app/SKILL.md",
      "/work/app/.claude/rules/style.md",
    ]) expect(secretReason(allowed), allowed).toBeNull();
    for (const refused of [
      "/work/app/.claude",
      "/work/app/.claude/settings.json",
      "/work/app/.claude/settings.local.json",
      "/work/app/.claude/worktrees/arena-1/.claude/settings.local.json",
      "/work/app/.claude/worktrees/arena-1/.env",
      path.join(os.homedir(), ".claude", "skills", "x", "SKILL.md"),
      path.join(os.homedir(), ".claude", "rules", "pstack-models.md"),
    ]) expect(secretReason(refused), refused).not.toBeNull();
  });

  it("does not walk into .claude from a repository root, and reads a skill asked for by name", async () => {
    const skill = path.join(root, ".claude", "skills", "verify-x", "SKILL.md");
    const copy = path.join(root, ".claude", "worktrees", "w1", "src", "a.ts");
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.mkdir(path.dirname(copy), { recursive: true });
    await fs.writeFile(skill, "skill\n");
    await fs.writeFile(copy, "copy\n");
    try {
      const walked = await collectFiles([root], [root], limits);
      expect(walked.files.some((f) => f.path.includes(`${path.sep}.claude${path.sep}`))).toBe(false);
      const named = await collectFiles([path.dirname(skill), path.join(root, ".claude", "worktrees", "w1")], [root], limits);
      expect(named.files.map((f) => f.path).sort()).toEqual([skill, copy].sort());
    } finally {
      await fs.rm(path.join(root, ".claude"), { recursive: true, force: true });
    }
  });
});
