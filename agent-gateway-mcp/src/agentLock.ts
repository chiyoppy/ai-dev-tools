import fs from "node:fs/promises";
import path from "node:path";

/**
 * Runs at most one task per agent at a time, and makes later tasks wait instead of
 * failing. Same approach as the Gemini key reader this server used to have:
 *  - in this process, callers for the same agent queue up in order;
 *  - across processes (e.g. two Claude sessions), an mkdir-based lock per agent,
 *    best effort: a lock whose owner has exited, or that is older than staleMs, is
 *    taken over, and a caller that has waited waitMs goes ahead without the lock
 *    rather than failing.
 * Waiting does not count against the task's own timeout.
 */
export class AgentLock {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly lockDir: string, private readonly staleMs: number) {}

  async run<T>(id: string, waitMs: number, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(id) ?? Promise.resolve();
    let done!: () => void;
    const current = new Promise<void>((resolve) => (done = resolve));
    const tail = previous.then(() => current);
    this.tails.set(id, tail);
    try {
      await previous;
      const release = await acquireLock(path.join(this.lockDir, `${id}.lock`), waitMs, this.staleMs);
      try {
        return await task();
      } finally {
        await release();
      }
    } finally {
      done();
      if (this.tails.get(id) === tail) this.tails.delete(id);
    }
  }
}

async function acquireLock(lockPath: string, waitMs: number, staleMs: number): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs;
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    return async () => {};
  }
  for (;;) {
    try {
      await fs.mkdir(lockPath);
      await fs.writeFile(path.join(lockPath, "pid"), String(process.pid)).catch(() => {});
      return async () => {
        await fs.rm(lockPath, { recursive: true, force: true }).catch(() => {});
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return async () => {};
    }
    try {
      if (await isStale(lockPath, staleMs)) {
        await fs.rm(lockPath, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // released between mkdir and the check
    }
    if (Date.now() > deadline) return async () => {};
    await sleep(100 + Math.random() * 150);
  }
}

async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  const st = await fs.stat(lockPath);
  if (Date.now() - st.mtimeMs > staleMs) return true;
  const pid = Number(await fs.readFile(path.join(lockPath, "pid"), "utf8").catch(() => ""));
  if (!Number.isSafeInteger(pid) || pid <= 0) return false; // owner is still writing its pid
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
