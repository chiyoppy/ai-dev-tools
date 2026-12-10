import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentLock } from "../src/agentLock.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-lock-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function tracker() {
  let running = 0;
  let peak = 0;
  const order: number[] = [];
  const started: number[] = [];
  const task = (n: number, ms = 30) => async () => {
    running++;
    started.push(n);
    peak = Math.max(peak, running);
    await sleep(ms);
    order.push(n);
    running--;
    return n;
  };
  return { task, order, started, peak: () => peak };
}

describe("AgentLock", () => {
  it("runs one task per agent at a time in arrival order, and others in parallel", async () => {
    const lock = new AgentLock(dir);
    const t = tracker();
    const other = tracker();
    const results = await Promise.all([
      lock.run("codex", 5_000, t.task(1)),
      lock.run("codex", 5_000, t.task(2)),
      lock.run("codex", 5_000, t.task(3)),
      lock.run("antigravity", 5_000, other.task(9)),
    ]);
    expect(results).toEqual([1, 2, 3, 9]);
    expect(t.order).toEqual([1, 2, 3]);
    expect(t.peak()).toBe(1);
  });

  it("keeps the queue moving when a task fails", async () => {
    const lock = new AgentLock(dir);
    const failed = lock.run("codex", 5_000, async () => { throw new Error("boom"); });
    const next = lock.run("codex", 5_000, async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
  });

  it("serializes across instances (separate processes) through the lock directory", async () => {
    const t = tracker();
    await Promise.all([
      new AgentLock(dir).run("codex", 5_000, t.task(1, 60)),
      new AgentLock(dir).run("codex", 5_000, t.task(2, 60)),
    ]);
    expect(t.peak()).toBe(1);
  });

  it("takes over a lock whose owner has exited", async () => {
    await fs.mkdir(path.join(dir, "codex.lock"));
    await fs.writeFile(path.join(dir, "codex.lock", "pid"), "999999999");
    const started = Date.now();
    await expect(new AgentLock(dir).run("codex", 5_000, async () => "ok")).resolves.toBe("ok");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("goes ahead without the lock after waiting waitMs", async () => {
    await fs.mkdir(path.join(dir, "codex.lock"));
    await fs.writeFile(path.join(dir, "codex.lock", "pid"), String(process.pid));
    await expect(new AgentLock(dir).run("codex", 300, async () => "ok")).resolves.toBe("ok");
  });

  it("fails closed for required locks that are busy or unavailable", async () => {
    const lockPath = path.join(dir, "codex.lock");
    await fs.mkdir(lockPath);
    await fs.writeFile(path.join(lockPath, "pid"), String(process.pid));
    const task = () => { throw new Error("Task must not start"); };

    await expect(new AgentLock(dir).run("codex", 25, task, { required: true }))
      .rejects.toThrow("Agent lock wait timed out");
    const unavailable = path.join(dir, "file");
    await fs.writeFile(unavailable, "occupied");
    await expect(new AgentLock(unavailable).run("codex", 25, task, { required: true }))
      .rejects.toThrow("Agent lock directory is unavailable");
  });

  it("removes a cancelled waiter without letting the next task overtake the active one", async () => {
    const lock = new AgentLock(dir);
    const controller = new AbortController();
    const t = tracker();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const running = lock.run("codex", 1_000, () => barrier);
    const cancelled = lock.run("codex", 1_000, t.task(1), { signal: controller.signal });
    const rejected = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    const next = lock.run("codex", 1_000, t.task(2));
    await sleep(50);
    expect(t.order).toEqual([]);
    release();
    await Promise.all([running, next]);
    expect(t.order).toEqual([2]);
  });

  it("runs up to `slots` tasks at once, in arrival order, in one process and across processes", async () => {
    const lock = new AgentLock(dir);
    const t = tracker();
    await Promise.all([1, 2, 3, 4, 5].map((n) => lock.run("codex", 5_000, t.task(n, 40), { slots: 2 })));
    expect(t.peak()).toBe(2);
    // The first two are admitted together and take their slots in either order; the rest follow in arrival order.
    expect(t.started.slice(0, 2).sort()).toEqual([1, 2]);
    expect(t.started.slice(2)).toEqual([3, 4, 5]);

    const across = tracker();
    await Promise.all([1, 2, 3].map((n) => new AgentLock(dir).run("codex", 5_000, across.task(n, 80), { slots: 2 })));
    expect(across.peak()).toBe(2);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".lock"))).toEqual([]);
  });

  it("uses a second slot while the first is held, and takes over a slot whose owner has exited", async () => {
    await fs.mkdir(path.join(dir, "codex.lock"));
    await fs.writeFile(path.join(dir, "codex.lock", "pid"), String(process.pid));
    await fs.mkdir(path.join(dir, "codex.1.lock"));
    await fs.writeFile(path.join(dir, "codex.1.lock", "pid"), "999999999");
    const task = async () => (await fs.readdir(dir)).sort();
    await expect(new AgentLock(dir).run("codex", 5_000, task, { slots: 2, required: true })).resolves.toEqual(["codex.1.lock", "codex.lock"]);
    await expect(new AgentLock(dir).run("codex", 25, task, { slots: 1, required: true })).rejects.toThrow("Agent lock wait timed out");
  });
});
