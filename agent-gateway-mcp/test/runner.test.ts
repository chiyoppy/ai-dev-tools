import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { runProcess } from "../src/runner.js";

it("terminates a running CLI when the request is cancelled", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-runner-"));
  const controller = new AbortController();
  const running = runProcess({
    bin: process.execPath,
    args: ["-e", `const fs = require("node:fs");
      process.on("SIGTERM", () => { fs.writeFileSync("terminated", ""); process.exit(0); });
      fs.writeFileSync("started", "");
      setTimeout(() => fs.writeFileSync("completed", ""), 4_000);`],
    cwd: dir,
    env: process.env,
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  try {
    const deadline = Date.now() + 3_000;
    while (!(await fs.stat(path.join(dir, "started")).catch(() => undefined))) {
      if (Date.now() > deadline) throw new Error("Test CLI did not start");
      await sleep(20);
    }
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    await fs.access(path.join(dir, "terminated"));
    await expect(fs.access(path.join(dir, "completed"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controller.abort();
    await running.catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});
