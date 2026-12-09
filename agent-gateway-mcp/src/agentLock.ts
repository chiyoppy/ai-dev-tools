import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

interface LockOptions {
  signal?: AbortSignal;
  required?: boolean;
}

/** Queues tasks in arrival order per process and coordinates across processes. */
export class AgentLock {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly lockDir: string) {}

  async run<T>(id: string, waitMs: number, task: () => Promise<T>, options: LockOptions = {}): Promise<T> {
    const { signal } = options;
    signal?.throwIfAborted();
    const previous = this.tails.get(id) ?? Promise.resolve();
    let done!: () => void;
    const current = new Promise<void>((resolve) => (done = resolve));
    const tail = previous.then(() => current);
    this.tails.set(id, tail);
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    });

    try {
      await waitForTurn(previous, signal);
      const release = await acquireLock(path.join(this.lockDir, `${id}.lock`), waitMs, options);
      try {
        signal?.throwIfAborted();
        return await task();
      } finally {
        await release?.();
      }
    } finally {
      done();
    }
  }
}

async function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([previous, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function acquireLock(lockPath: string, waitMs: number, { required, signal }: LockOptions): Promise<(() => Promise<void>) | undefined> {
  const deadline = Date.now() + waitMs;
  const unavailable = (reason: string, cause?: unknown) => {
    if (required) throw new Error(`Agent lock ${reason}. Retry once the lock is available.`, { cause });
    return undefined;
  };
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (error) {
    return unavailable("directory is unavailable", error);
  }
  for (;;) {
    signal?.throwIfAborted();
    let owned = false;
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      owned = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return unavailable("could not be acquired", error);
      }
    }
    if (owned) {
      try {
        await fs.writeFile(path.join(lockPath, "pid"), String(process.pid));
      } catch (error) {
        await removeLock(lockPath);
        return unavailable("owner could not be recorded", error);
      }
      return () => removeLock(lockPath);
    }

    if (await recoverAbandonedLock(lockPath)) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return unavailable("wait timed out");
    await sleep(Math.min(remaining, 100 + Math.random() * 150), undefined, { signal });
  }
}

async function recoverAbandonedLock(lockPath: string): Promise<boolean> {
  if (!(await ownerExited(lockPath))) return false;

  // Only one waiter may recheck and remove an abandoned lock.
  const recoveryPath = `${lockPath}.recover`;
  try {
    await fs.mkdir(recoveryPath, { mode: 0o700 });
  } catch {
    return false;
  }
  try {
    if (!(await ownerExited(lockPath))) return false;
    await fs.rm(lockPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    await removeLock(recoveryPath);
  }
}

async function ownerExited(lockPath: string): Promise<boolean> {
  const pid = Number(await fs.readFile(path.join(lockPath, "pid"), "utf8").catch(() => ""));
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function removeLock(lockPath: string): Promise<void> {
  await fs.rm(lockPath, { recursive: true, force: true }).catch(() => {});
}
