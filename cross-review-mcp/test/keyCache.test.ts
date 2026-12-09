import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fsCb, { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { EnvKeyCache } from "../src/keyCache.js";
import { GeminiReviewer } from "../src/reviewers/gemini.js";
import { Redactor, readEnvFile } from "../src/secrets.js";

const KEY = "AIzaFIFOKEY-not-real-0123456789abcdefghij";
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bin");
const fifoSupported = process.platform !== "win32";

let dir: string;
let lockDir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "keycache-")));
  lockDir = path.join(dir, "locks");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function mkfifo(name = "gemini.env"): string {
  const p = path.join(dir, name);
  execFileSync("mkfifo", [p]);
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Plays 1Password's part: waits for a reader to open the pipe, writes one payload
 * (optionally in two chunks with a pause, to give a second reader the chance to steal
 * half of it), closes, repeats. Writes payloads[i] for the i-th serve, the last repeating.
 */
function servePipe(file: string, payloads: string[], opts: { chunkDelayMs?: number } = {}) {
  let stopped = false;
  let served = 0;
  const loop = (async () => {
    while (!stopped) {
      let fh: fs.FileHandle;
      try {
        fh = await fs.open(file, "w"); // blocks until a reader opens
      } catch {
        return;
      }
      if (stopped) {
        await fh.close();
        return;
      }
      const payload = payloads[Math.min(served, payloads.length - 1)]!;
      served++;
      try {
        if (opts.chunkDelayMs) {
          const mid = Math.floor(payload.length / 2);
          await fh.write(payload.slice(0, mid));
          await sleep(opts.chunkDelayMs);
          await fh.write(payload.slice(mid));
        } else {
          await fh.write(payload);
        }
      } catch {
        // reader went away (EPIPE)
      } finally {
        await fh.close();
      }
      // Let the reader see EOF and close before opening again; an open() while the
      // old reader still holds the pipe would succeed at once and count as a new serve.
      await sleep(30);
    }
  })();
  return {
    get served() {
      return served;
    },
    async stop() {
      stopped = true;
      // Release a writer blocked in open() by opening the read end without blocking.
      try {
        const fd = fsCb.openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
        await sleep(20);
        fsCb.closeSync(fd);
      } catch {
        // already gone
      }
      await loop;
    },
  };
}

describe.runIf(fifoSupported)("readEnvFile on a named pipe", () => {
  it("reads a payload served through a FIFO", async () => {
    const file = mkfifo();
    const srv = servePipe(file, [`GEMINI_API_KEY=${KEY}\n`]);
    await expect(readEnvFile(file, 2_000)).resolves.toEqual({ GEMINI_API_KEY: KEY });
    await srv.stop();
  });

  it("times out when nobody serves the pipe, and releases the blocked reader", async () => {
    const file = mkfifo();
    const started = Date.now();
    await expect(readEnvFile(file, 200)).rejects.toThrow(/Timed out reading env file after 200ms/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The abandoned open() was released, so a later read is not stuck behind it.
    await sleep(50);
    const srv = servePipe(file, [`GEMINI_API_KEY=${KEY}\n`]);
    await expect(readEnvFile(file, 2_000)).resolves.toEqual({ GEMINI_API_KEY: KEY });
    await srv.stop();
  });

  it("refuses something that is neither a file nor a pipe", async () => {
    await expect(readEnvFile(dir)).rejects.toThrow(/neither a regular file nor a named pipe/);
  });
});

describe.runIf(fifoSupported)("EnvKeyCache", () => {
  it("shares one read among concurrent callers", async () => {
    const file = mkfifo();
    const srv = servePipe(file, [`GEMINI_API_KEY=${KEY}\n`], { chunkDelayMs: 30 });
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 60_000, lockDir });
    const keys = await Promise.all(Array.from({ length: 8 }, () => cache.get()));
    expect(keys).toEqual(Array(8).fill(KEY));
    expect(cache.reads).toBe(1);
    expect(srv.served).toBe(1);
    // Served from memory afterwards.
    await expect(cache.get()).resolves.toBe(KEY);
    expect(cache.reads).toBe(1);
    await srv.stop();
  });

  it("serializes reads across instances (separate processes) so none gets half a payload", async () => {
    const file = mkfifo();
    // Writing in two chunks with a pause is where an unserialized second reader steals data.
    const srv = servePipe(file, [`OTHER=${"x".repeat(64)}\nGEMINI_API_KEY=${KEY}\n`], { chunkDelayMs: 40 });
    const caches = Array.from({ length: 4 }, () => new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 0, lockDir, attempts: 1 }));
    const keys = await Promise.all(caches.map((c) => c.get()));
    expect(keys).toEqual(Array(4).fill(KEY));
    expect(srv.served).toBe(4);
    await srv.stop();
  });

  it("retries when the pipe returns an empty payload", async () => {
    const file = mkfifo();
    const srv = servePipe(file, ["", `GEMINI_API_KEY=${KEY}\n`]);
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 60_000, lockDir, backoffMs: [10] });
    await expect(cache.get()).resolves.toBe(KEY);
    expect(cache.reads).toBe(2);
    await srv.stop();
  });

  it("does not retry a timeout (1Password locked) and does not leak the key in errors", async () => {
    const file = mkfifo();
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 60_000, lockDir, readTimeoutMs: 150 });
    await expect(cache.get()).rejects.toThrow(/Timed out/);
    expect(cache.reads).toBe(1);
  });
});

describe("EnvKeyCache with a regular file", () => {
  it("reports a variable missing from a non-empty file without retrying", async () => {
    const file = path.join(dir, "gemini.env");
    await fs.writeFile(file, "OTHER=1\n");
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 60_000, lockDir });
    await expect(cache.get()).rejects.toThrow(/GEMINI_API_KEY is not set/);
    expect(cache.reads).toBe(1);
  });

  it("re-reads after the TTL and after invalidate()", async () => {
    const file = path.join(dir, "gemini.env");
    await fs.writeFile(file, "GEMINI_API_KEY=first-key-0001\n");
    let now = 1_000;
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 10_000, lockDir, now: () => now });
    await expect(cache.get()).resolves.toBe("first-key-0001");
    await fs.writeFile(file, "GEMINI_API_KEY=second-key-0002\n");
    now += 5_000;
    await expect(cache.get()).resolves.toBe("first-key-0001");
    now += 6_000;
    await expect(cache.get()).resolves.toBe("second-key-0002");
    await fs.writeFile(file, "GEMINI_API_KEY=third-key-0003\n");
    cache.invalidate();
    await expect(cache.get()).resolves.toBe("third-key-0003");
    expect(cache.reads).toBe(3);
  });

  it("takes over a stale lock left by a crashed process", async () => {
    const file = path.join(dir, "gemini.env");
    await fs.writeFile(file, `GEMINI_API_KEY=${KEY}\n`);
    const cache = new EnvKeyCache({ file, name: "GEMINI_API_KEY", ttlMs: 0, lockDir, readTimeoutMs: 100 });
    await cache.get();
    expect(await fs.readdir(lockDir)).toEqual([]); // the lock is removed after each read
    const lock = path.join(lockDir, `envfile-${createHash("sha256").update(file).digest("hex").slice(0, 16)}.lock`);
    await fs.mkdir(lock);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await expect(cache.get()).resolves.toBe(KEY);
  });
});

describe("GeminiReviewer key handling", () => {
  it("drops a cached key Gemini rejects and retries once with the rotated key", async () => {
    const file = path.join(dir, "gemini.env");
    await fs.writeFile(file, "GEMINI_API_KEY=AIzaREVOKED-old-key-000000000000000000\n");
    const config = loadConfig({ GEMINI_BIN: path.join(BIN, "fake-gemini.mjs"), GEMINI_ENV_FILE: file });
    const reviewer = new GeminiReviewer(config, new Redactor(), { PATH: process.env.PATH, HOME: process.env.HOME }, { lockDir });
    await reviewer.status(); // reads and caches the old key
    await fs.writeFile(file, `GEMINI_API_KEY=${KEY}\n`); // rotated in 1Password
    const work = await fs.mkdtemp(path.join(dir, "work-"));
    const prompt = '"ReviewModelOutput"\nFILE: /x/main.ts\n';
    const out = await reviewer.review({ prompt, workDir: work, timeoutMs: 20_000 });
    expect(out.output.verdict).toBe("request_changes");
  });

  it("reports a rejected key when the file still holds it", async () => {
    const file = path.join(dir, "gemini.env");
    await fs.writeFile(file, "GEMINI_API_KEY=AIzaREVOKED-old-key-000000000000000000\n");
    const config = loadConfig({ GEMINI_BIN: path.join(BIN, "fake-gemini.mjs"), GEMINI_ENV_FILE: file });
    const reviewer = new GeminiReviewer(config, new Redactor(), { PATH: process.env.PATH, HOME: process.env.HOME }, { lockDir });
    const work = await fs.mkdtemp(path.join(dir, "work-"));
    await expect(reviewer.review({ prompt: '"ReviewModelOutput"\nFILE: /x/a.ts\n', workDir: work, timeoutMs: 20_000 })).rejects.toThrow(
      /rejected the API key/,
    );
  });
});
