---
name: verify-agent-gateway
description: Drive the Agent Gateway MCP server (agent-gateway-mcp) over stdio the way Claude Code does, call its review, cross_check, delegate and status tools, and capture the exchanges as evidence. Use to prove that a change to agent-gateway-mcp works in the real server, not only in vitest, or when asked to verify, demo or reproduce gateway behavior.
---

# Verify Agent Gateway MCP

Agent Gateway MCP is a local stdio MCP server. Its users are MCP clients such as Claude Code and Claude Desktop, which start `node agent-gateway-mcp/dist/index.js` and call four tools: `review`, `cross_check`, `delegate` and `status` (plus the aliases `cross_review` and `cross_review_status` while `AGENT_GATEWAY_LEGACY_TOOLS` is on). The server in turn starts the Codex CLI and the Antigravity CLI (`agy`).

`scripts/drive.mjs` is the harness. It starts the built server as a child process, speaks MCP to it over stdio with the SDK client, and writes every exchange to an evidence file. Each command starts its own server and stops it when the call returns, so there is no long-lived instance.

Run every command from the repository root. `D` below stands for `.claude/skills/verify-agent-gateway/scripts/drive.mjs`.

## Launch

```sh
(cd agent-gateway-mcp && npm ci && npm run build)   # npm ci only when node_modules is missing
node $D setup                                       # prints the run's paths as JSON
```

`setup` creates a run directory under the system temp directory and prints it as `run`. Pass that path to every later command as `--run <run>`. Shell variables do not survive between tool calls, so paste the path. The run holds:

- `scratch/repo/`, the first allowed root. It has `main.ts` (a three-line file with a bug on line 3 and a fixture secret on line 4), `.env` (must always be refused) and `checkout/` (the workspace for write delegation).
- `scratch/git/`, the second allowed root. `app/` is a git repository with one commit on `main` and an uncommitted change to `app.ts` and to `prod.env` (must always be left out of a diff). `app-worktree/` is a linked worktree of it on the branch `delegated`, the workspace for worktree delegation. `setup` needs `git` on `PATH`.
- `scratch/locks/`, this run's `AGENT_GATEWAY_LOCK_DIR`.
- `evidence/`, where proof files go.

The build is ready when `npm run build` exits 0. The server is ready when it prints `[agent-gateway] ready` on stderr; the harness waits for the MCP handshake, which comes after that line. Rebuild after every change to `agent-gateway-mcp/src`, because the server runs `dist`.

Two runs can go side by side: each has its own allowed root and lock directory. Never point a run at `~/.cache/agent-gateway-mcp`, the lock directory of the user's registered server.

## Doctor

```sh
node $D doctor --run <run>
```

Exit 0 and `"ok": true` mean the instance is worth driving. It changes nothing except to add `evidence/NN-doctor.json`. It checks the Node version, that `dist` is at least as new as every file in `src`, that the server reports the version in `package.json`, that the four tools are registered, that the allowed roots are this run's `scratch/repo` and `scratch/git`, and what `status` says about each agent. Run it first, and again whenever a result looks wrong. A stale `dist` is the usual cause of a change that seems to have no effect.

## Drive

```sh
node $D call --run <run> <tool> '<json arguments>' [--label NAME] [server flags]
node $D tools --run <run>
```

In the JSON, `{repo}`, `{file}`, `{workspace}`, `{gitrepo}`, `{worktree}` and `{run}` expand to this run's paths (`{file}` is `main.ts`, `{workspace}` is `checkout/`, `{gitrepo}` is `git/app/`, `{worktree}` is `git/app-worktree/`). The command prints the evidence record and exits 0 when the server answered, including when the answer is a tool error (`"isError": true`). It exits 1 only when the MCP call itself failed, such as a client timeout (`--timeout MS`, default 120000).

Server flags choose what the server is started with:

| Flag | Effect |
| --- | --- |
| `--codex ok\|slow\|nologin` | Which Codex stand-in runs. `slow` never answers, `nologin` fails `login status`. Default `ok`. |
| `--agy ok\|nologin\|denied\|text` | Which Antigravity stand-in runs. `text` needs `--env AGY_JSON_SCHEMA=0`. Default `ok`. |
| `--writable` | Sets `AGENT_GATEWAY_WRITABLE_ROOTS` to `{workspace}`. |
| `--worktrees` | Sets `AGENT_GATEWAY_WORKTREE_REPOS` to `scratch/git/`, so `{worktree}` becomes writable. Without this flag and `--writable`, every write delegation is refused. |
| `--env KEY=VALUE` | Any other server setting from the README table. Repeatable. |
| `--codex real`, `--agy real` | Start the installed CLI. See below. |

The stand-ins are the fixtures in `agent-gateway-mcp/test/fixtures/bin/`. They sit at the one boundary the gateway does not own, the external CLIs. They are strict: each exits with an error that names the problem if the gateway passes the wrong flags, leaves a tool enabled in read-only mode, leaks an API key into the child environment, or lets a secret reach the prompt. An `ok` result from a stand-in is therefore also proof of the command line and prompt the gateway built. It is not proof of how Codex or Antigravity behave.

`--codex real` and `--agy real` start the user's installed CLIs with the user's sign-in. That sends the fixture files to OpenAI or Google and spends subscription usage. Use it only when the user asks for a run against the real CLIs, and say in the report which calls were real. `status` with real CLIs sends no file content.

The recipes are in [features/](features/README.md), one file per tool.

## Evidence

Each `call`, `tools` and `doctor` writes `evidence/NN-<label>.json` in the run directory, numbered in the order they ran. A `call` record holds the server command and environment, the request, `isError`, the result, the server's stderr log, the time taken, `progress` (the progress messages the server sent during the call), and `sideEffects`: the file listings of `checkout/` and of the worktree before and after, and of the lock directory after.

A proof needs all of these:

- The call went through the built server with `drive.mjs call`. Calling `runCrossReview` or `runDelegate` from a script, or a vitest test, is not this proof.
- The record shows the request and the result, not only the result.
- For write delegation, `sideEffects.workspaceAfter` (or `worktreeAfter` for a worktree) shows the file, and for a refusal it shows that nothing changed.
- For anything about secrets, `fixtureSecretInResult` is `false` and the stand-ins returned `ok`.
- `sideEffects.lockDirAfter` is empty after every call. A leftover `codex.lock` means the server did not release its lock.
- The report says which CLIs were stand-ins and which were real.

Give the evidence file paths in the report.

## Cleanup

```sh
node $D cleanup --run <run>
```

This removes `scratch/` (the fixture repo, the checkout and the locks) and keeps `evidence/`. It refuses a directory that `setup` did not create. There are no processes to stop: each server exits when its command returns, and a server whose `drive.mjs` was interrupted exits when its stdin closes. Never kill `node` or the gateway by process name, because the user's registered gateway is a process of the same name.

Evidence stays in `<run>/evidence/` until the system clears its temp directory. Copy it somewhere durable if the user wants to keep it.

## Helpers

`scripts/drive.mjs` is the only helper. It is executable, needs no install beyond `agent-gateway-mcp/node_modules`, and its usage is the header comment of the file.
