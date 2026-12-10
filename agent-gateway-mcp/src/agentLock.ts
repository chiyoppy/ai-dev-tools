import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

interface LockOptions {
  signal?: AbortSignal;
  required?: boolean;
  /** How many tasks may hold this id at once. Default 1. */
  slots?: number;
}

interface Queue {
  active: number;
  waiters: { start: () => void; cancel: (reason: unknown) => void }[];
}

/**
 * Lets up to `slots` tasks per id run at a time: in arrival order within this process, and
 * through one lock directory per slot across processes.
 */
export class AgentLock {
  private readonly queues = new Map<string, Queue>();

  constructor(private readonly lockDir: string) {}

  async run<T>(id: string, waitMs: number, task: () => Promise<T>, options: LockOptions = {}): Promise<T> {
    const { signal } = options;
    const slots = Math.max(1, Math.floor(options.slots ?? 1));
    signal?.throwIfAborted();
    await this.enter(id, slots, signal);
    try {
      const release = await acquireLock(slotPaths(this.lockDir, id, slots), waitMs, options);
      try {
        signal?.throwIfAborted();
        return await task();
      } finally {
        await release?.();
      }
    } finally {
      this.leave(id, slots);
    }
  }

  /** Resolves when one of the id's slots in this process is free and no earlier caller is waiting. */
  private enter(id: string, slots: number, signal?: AbortSignal): Promise<void> {
    let queue = this.queues.get(id);
    if (!queue) this.queues.set(id, (queue = { active: 0, waiters: [] }));
    if (queue.active < slots && queue.waiters.length === 0) {
      queue.active++;
      return Promise.resolve();
    }
    const waiting = queue;
    return new Promise<void>((resolve, reject) => {
      const abort = () => waiter.cancel(signal!.reason);
      const waiter = {
        start: () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        },
        cancel: (reason: unknown) => {
          const index = waiting.waiters.indexOf(waiter);
          if (index !== -1) waiting.waiters.splice(index, 1);
          reject(reason);
        },
      };
      waiting.waiters.push(waiter);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private leave(id: string, slots: number): void {
    const queue = this.queues.get(id);
    if (!queue) return;
    queue.active--;
    while (queue.waiters.length > 0 && queue.active < slots) {
      queue.active++;
      queue.waiters.shift()!.start();
    }
    if (queue.active === 0 && queue.waiters.length === 0) this.queues.delete(id);
  }
}

/** Slot 0 keeps the name a single-slot lock always had, so servers of different versions still exclude each other on it. */
function slotPaths(lockDir: string, id: string, slots: number): string[] {
  return Array.from({ length: slots }, (_, slot) => path.join(lockDir, slot === 0 ? `${id}.lock` : `${id}.${slot}.lock`));
}

async function acquireLock(lockPaths: string[], waitMs: number, { required, signal }: LockOptions): Promise<(() => Promise<void>) | undefined> {
  const deadline = Date.now() + waitMs;
  const unavailable = (reason: string, cause?: unknown) => {
    if (required) throw new Error(`Agent lock ${reason}. Retry once the lock is available.`, { cause });
    return undefined;
  };
  try {
    await fs.mkdir(path.dirname(lockPaths[0]!), { recursive: true, mode: 0o700 });
  } catch (error) {
    return unavailable("directory is unavailable", error);
  }
  for (;;) {
    signal?.throwIfAborted();
    // Each slot is its own lock with the same steps: mkdir, record the owner, and on EEXIST
    // check whether the owner is gone. Take the first free one.
    for (const lockPath of lockPaths) {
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
    }

    let recovered = false;
    for (const lockPath of lockPaths) {
      if (await recoverAbandonedLock(lockPath)) {
        recovered = true;
        break;
      }
    }
    if (recovered) continue;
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
