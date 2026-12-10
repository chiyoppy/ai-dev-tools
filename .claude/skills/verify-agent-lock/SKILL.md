---
name: verify-agent-lock
description: Model-check the cross-process agent lock of agent-gateway-mcp (src/agentLock.ts) with TLA+ and TLC, to prove that two gateway processes never hold one agent's lock at the same time, whatever the order of file system calls and whichever process dies. Use before and after any change to agentLock.ts, to how registry.ts takes the lock, or to how runner.ts starts and stops the CLI, and when asked whether concurrent workspace-write delegations are safe.
---

# Verify the agent lock

## What is verified

`AgentLock` in `agent-gateway-mcp/src/agentLock.ts` lets one task per agent run at a time across every gateway process on the machine (each Claude Code session and Claude Desktop starts its own). The lock is a directory, `<AGENT_GATEWAY_LOCK_DIR>/<agent>.lock`, with a `pid` file in it. A waiting process that finds the owner's pid dead takes the marker `<agent>.lock.recover`, checks the pid again, and removes the lock.

The model is `model/AgentLock.tla`. Three rules are written against it.

| Rule | In plain words | Harm if it breaks | Status |
| --- | --- | --- | --- |
| `OneLockHolder` | No two living gateway processes hold the lock for one agent at the same time. | Two Codex runs with `workspace-write` edit the same checkout at once and overwrite each other's files. | Gate. Holds. |
| `OneWriterAtATime` | No two CLIs run a task for one agent at the same time. | The same as above. | Open finding F1. |
| `NoStuckLock` | A lock that nobody holds can always be taken again without deleting it by hand. | Every later write delegation to that agent waits 30 minutes and then fails, until someone deletes the directory. | Open finding F2. |

TLA+ with TLC is the tool because the question is whether file system calls from several processes can interleave badly, and whether a process dying between two calls leaves a bad state. Tests cannot enumerate those orders. TLC checks every one of them for the model's size.

## When a change touches the verified code

Coverage, confirmed at sync commit `b72a9054b954f06baf14e1705c9b59c93c734c93`:

| Code | Model |
| --- | --- |
| `agentLock.ts` `acquireLock`: `fs.mkdir(lockPath)` | `MkdirLock` |
| `agentLock.ts` `acquireLock`: `fs.writeFile(pid)` (create, then write) | `CreatePidFile`, `WritePid` |
| `agentLock.ts` `AgentLock.run`: `task()` and the `finally` that calls `release` | `StartTask`, `TaskEnds` |
| `agentLock.ts` `removeLock` called as `release` (`fs.rm` recursive: unlink, then rmdir) | `ReleaseUnlinkPid`, `ReleaseRmdir` |
| `agentLock.ts` `ownerExited` | `OwnerExited` |
| `agentLock.ts` `recoverAbandonedLock`: first check, `fs.mkdir(recoveryPath)`, second check, `fs.rm(lockPath)`, `removeLock(recoveryPath)` | `ReadOwner`, `MkdirMarker`, `RereadOwner`, `RecoverUnlinkPid`, `RecoverRmdir`, `RmMarker` |
| `registry.ts` `AgentRegistry.execute`: `required` is true for `workspace-write` | The model has only required tasks |
| `runner.ts` `runProcess`: `spawn` with `detached`, kill only on timeout or abort. `index.ts`: no signal handlers | `Crash` leaves `child` running, `OrphanExits` |

See what changed since the sync commit:

```sh
git diff b72a9054b954f06baf14e1705c9b59c93c734c93 -- agent-gateway-mcp/src/agentLock.ts agent-gateway-mcp/src/registry.ts agent-gateway-mcp/src/runner.ts agent-gateway-mcp/src/index.ts
```

Include uncommitted changes (`git diff` with no commit shows them). A change touches the verified code when it alters any call in the left column: its order, its condition, what happens on its error, or a new call that reads or writes the lock directory, the pid file or the marker. Formatting, log text and the in-process queue (`tails`, `waitForTurn`) do not.

If it does, update the model first, from the code, one action per file system call or process event, and keep the comment on each action pointing at the code. Then run the check. Do not shape the update by what makes the check pass.

## Run

```sh
.claude/skills/verify-agent-lock/check.sh            # gate: exit 0 means OneLockHolder holds
.claude/skills/verify-agent-lock/check.sh findings   # open findings: exit 12 while F1 and F2 stand
```

Each run takes about a second and explores 1,219 states. `check.sh` downloads nothing. It needs Java 11 or later and TLC 1.7.4 at `~/.cache/agent-gateway-tla/tla2tools-1.7.4.jar` (or `TLA2TOOLS` and `JAVA` set). When the jar is missing it prints the pinned URL and checksum; ask the user before downloading. `check.sh tools` prints the jar and java in use as `TLA2TOOLS=` and `JAVA=` lines, for tools that take them from the environment.

Read every result, pass or fail, with the pstack `/statechart` skill, giving it `model/AgentLock.tla`, the config that ran (`model/AgentLock.cfg` or `model/AgentLockFindings.cfg`) and the view `model/view.mjs`. It tells each broken rule as its shortest path in the view's plain words, which is what to show the user. Copy the model folder to a scratch directory outside the repository first, and write its output there.

## Read the result

- **The gate passes.** `OneLockHolder` holds for the model as it now stands. If you changed the model, show that it can still fail: in a scratch copy of this skill folder, break what the change guards (for example drop a check or swap two steps) and confirm the gate exits 12. Then discard the copy.
- **The gate fails.** Replay the path against the real code, one step per action, as a script that uses `agent-gateway-mcp/dist/agentLock.js` with a scratch lock directory. If a step cannot happen in the code, the model is wrong: fix the model and say what was wrong. If every step can happen, it is a bug in the code. Report the path in the code's words and the harm. Do not weaken `OneLockHolder`, and do not change product code unless the user asks.
- **`findings` shows the two paths below.** Nothing new. A different path, or a rule that now holds, means the change affected a finding: say which.

Never run the replay against `~/.cache/agent-gateway-mcp`, the lock directory of the user's registered gateway.

## Known findings

Both were replayed against the real code at the sync commit. Neither is fixed, because the code was not to be changed.

**F1. `OneWriterAtATime` breaks when a gateway process dies during a task.** Path: a gateway takes the lock and starts its CLI; the gateway process dies (the MCP client ends it with SIGTERM, or it crashes); the CLI keeps running, because `runProcess` starts it detached in its own process group and nothing stops it when the parent dies; a second gateway finds the lock's pid dead, removes the lock, takes it, and starts its own CLI. Two CLIs now run for one agent. With `workspace-write`, both edit the same checkout. This can happen when a user quits Claude Code while a write delegation is running and repeats the delegation from a new session. Replay: a process that holds the lock around a long child, `kill -TERM` on it, then a second process calling `AgentLock.run` with `required: true`. The child kept writing while the second task held the lock.

**F2. `NoStuckLock` breaks when a gateway process dies between two calls.** Path: a gateway creates the lock directory and dies before it writes the pid file. The directory has no pid, so `ownerExited` never reports the owner as gone and nobody removes it. The same state follows a death between the unlink and the rmdir of a release or a recovery, and a death while holding the marker leaves the marker in place, which blocks every later recovery. Each window is a few microseconds, so this is unlikely. Replay: a lock directory with no pid file, then `AgentLock.run` with `required: true` fails with `Agent lock wait timed out`. In the server the wait is `MAX_TASK_MS + 10_000`, 30 minutes.

When the code is changed to fix one of these, update the model from the new code, confirm with `check.sh findings` that the rule holds, move the rule into `model/AgentLock.cfg`, and delete the finding here.

## Bounds and assumptions

- Three gateway processes, of which any two may die, at any step. One agent id. Agents do not share lock paths, so one id is enough.
- Every task is `required` (a `workspace-write` delegation). Read-only tasks go ahead without the lock after the wait by design and are not modeled.
- Each file system call is one indivisible step: `mkdir` succeeds for exactly one caller, and a read of the pid file sees it absent, empty or complete.
- A pid is never reused by another process while its lock directory exists. If it were, a dead owner would look alive and the lock would stay stuck; it would not be taken twice.
- `process.kill(pid, 0)` failing with `EPERM` counts as alive, as in the code.

Not covered: the in-process queue in `AgentLock.run` (`tails`, `waitForTurn`, cancellation), which `agent-gateway-mcp/test/agentLock.test.ts` tests; lock wait timeouts and cancellation while waiting, which only stop a process from retrying; the error path where the pid file cannot be written; clocks; and Windows.

## Shown to fail

At the sync commit, the second `ownerExited` check in `recoverAbandonedLock` was deleted in a scratch copy of the code, and `RereadOwner` was changed to match (always go on to `recoverUnlinkPid`). The gate exited 12: one waiter removed the dead owner's lock and a new holder took it, then a second waiter, acting on its earlier check, removed the new holder's lock. All 64 vitest tests still passed on the broken code. `OneWriterAtATime` and `NoStuckLock` fail on the current code.

## Moving the sync commit

After you confirm, action by action, that the model describes the code at a new commit, and the gate passes there, replace the sync commit in this file (both places) with that commit. Do not move it for a change you did not compare. For drift that built up without this skill, use `/maintain-formal-verification-skill`.
