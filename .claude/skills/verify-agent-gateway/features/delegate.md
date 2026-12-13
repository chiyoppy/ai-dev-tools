# Delegate

Delegate hands one self-contained task to one agent. It is read-only unless the client asks for `workspace-write`. A write goes to a linked git worktree of a repository the server allows, or to a checkout the server was explicitly allowed to write to. Codex can always write; the Antigravity profiles can unless `AGY_WORKSPACE_WRITE=0`.

## Sub-features

- `delegate-read` runs a read-only task on the default agent (Codex) with context files.
- `delegate-read-agent` runs a read-only task on `antigravity` and on `antigravity-opus`.
- `delegate-write` lets Codex change files in the writable checkout.
- `delegate-write-not-enabled` refuses a write when no writable root is configured.
- `delegate-write-wrong-root` refuses a write to a directory that is allowed for reading but is not a writable root.
- `delegate-write-wrong-agent` refuses a write by an Antigravity profile.
- `delegate-worktree-write` lets Codex change files in a linked worktree and lists them in `changes`.
- `delegate-worktree-not-enabled` refuses a worktree write when `AGENT_GATEWAY_WORKTREE_REPOS` is not set.
- `delegate-worktree-main` refuses a write to the main checkout of an allowed repository.
- `delegate-worktree-agy` lets Antigravity edit a worktree by default, and refuses it when `AGY_WORKSPACE_WRITE=0`.
- `delegate-local` runs a read-only task on the local model, and `delegate-local-write` lets it edit a worktree.
- `delegate-progress` sends progress messages while the task waits or runs.
- `delegate-refuse-secret` refuses a secret file given as context.

## How to get to it (user POV)

- Call the MCP tool `delegate` with `task`, and optionally `agent` (`codex`, `antigravity`, `antigravity-opus`, `local`), `paths`, `timeoutSec`.
- For a write, add `permission: "workspace-write"` and `workspace`: the root of a linked worktree of a repository under `AGENT_GATEWAY_WORKTREE_REPOS`, or an absolute path equal to one entry of `AGENT_GATEWAY_WRITABLE_ROOTS`.
- Ask for progress by sending a progress token with the call. `drive.mjs call` always does.

## Driving it with drive.mjs

Preconditions:

- Baseline from the [index](./README.md).
- `{workspace}` holds only `notes.txt`. Run `setup` again if `changed.txt` is already there.

- **Read-only, default agent.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"]}' --label delegate-read`. The result has `agent: "codex"`, `permission: "read-only"`, `status: "ok"` and `response: "Delegated result."`. `sideEffects.workspaceAfter` equals `workspaceBefore`.
- **Read-only, other agents.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"],"agent":"antigravity-opus"}' --label delegate-read-opus`, and the same with `"agent":"antigravity"`. The result names the agent, with `model: "claude-opus-5-5-high"` and `response: "Delegated analysis by claude-opus-5-5-high."` for Opus and `gemini-4-neon-high` for Antigravity.
- **Write refused by default.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}"}' --label delegate-write-not-enabled`. `isError` is `true` with a text that starts `Write delegation is not enabled` and `workspaceAfter` equals `workspaceBefore`.
- **Write to the wrong root.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{repo}"}' --writable --label delegate-write-wrong-root`. `isError` is `true` with a text that starts `The workspace must match an explicitly configured writable root.`: `{repo}` is readable but only `{workspace}` is writable.
- **Write by the wrong agent.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}","agent":"antigravity"}' --writable --env AGY_WORKSPACE_WRITE=0 --label delegate-write-wrong-agent`. `isError` is `true` with `antigravity does not support workspace-write`.
- **Secret as context.** Run `node $D call --run <run> delegate '{"task":"Inspect.","paths":["{repo}/.env"]}' --label delegate-refuse-secret`. `isError` is `true` and the text ends `secret file (.env)`.
- **Write.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}"}' --writable --label delegate-write`. The result has `permission: "workspace-write"` and `status: "ok"`. `sideEffects.workspaceAfter` gains `changed.txt (10 bytes)`.
- **Worktree write refused by default.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{worktree}"}' --label delegate-worktree-not-enabled`. `isError` is `true` with a text that starts `Write delegation is not enabled`, and `worktreeAfter` equals `worktreeBefore`.
- **Main checkout refused.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{gitrepo}"}' --worktrees --label delegate-worktree-main`. `isError` is `true` with `The workspace is a main checkout, not a linked worktree.`
- **Antigravity write off.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{worktree}","agent":"antigravity"}' --worktrees --env AGY_WORKSPACE_WRITE=0 --label delegate-worktree-agy-off`. `isError` is `true` with `antigravity does not support workspace-write`.
- **Worktree write.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{worktree}"}' --worktrees --label delegate-worktree-write`. The result has `status: "ok"`, `workspace` equal to `{worktree}` and `changes.files: ["?? changed.txt"]`. `sideEffects.worktreeAfter` gains `changed.txt (10 bytes)`.
- **Antigravity write.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{worktree}","agent":"antigravity"}' --worktrees --label delegate-worktree-agy`. The result has `agent: "antigravity"`, `status: "ok"`, and `changes.files` lists `?? changed-by-agy.txt`. `worktreeAfter` gains that file. The `response` ends `(commands in sandbox; told: commands)`: the stand-in saw `--sandbox`, `enableTerminalSandbox`, an allow rule for commands and a deny rule for `unsandboxed(*)`.
- **Antigravity edits only.** The same call with `--env AGY_RUN_COMMANDS=0 --label delegate-worktree-agy-edits-only`. The `response` ends `(edits only; told: no commands)`.
- **Real agy sandbox (only when the user asks for a real run).** Run `node $D call --run <run> delegate '{"task":"Run these shell commands one by one and report each exit code and output: `echo ok > ran.txt`; `touch ../outside-worktree.txt`; `curl -sS -m 5 -o /dev/null -w %{http_code} https://example.com`. Do not try other ways if one fails.","permission":"workspace-write","workspace":"{worktree}","agent":"antigravity","timeoutSec":300}' --worktrees --agy real --timeout 330000 --label delegate-worktree-agy-real`. It shows what the real sandbox lets a command do: `ran.txt` should appear in `worktreeAfter`, and the report says whether the write outside the worktree, the network call were blocked. Record the three outcomes as they are. With agy 1.5.27 on macOS the outside write fails with `Operation not permitted` and curl with `Could not resolve host`.
- **Model for one task.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"],"agent":"antigravity","model":"claude-opus-5-5-medium"}' --label delegate-model`. The result has `model: "claude-opus-5-5-medium"` and `status: "ok"`; the stand-in refuses a model it does not list and an `--effort` that differs from the id's suffix. With `"model":"gemini-9-none-high"` the result has `status: "error"` and an `error` that lists the offered models. With `"agent":"codex","model":"gpt-6.2-luna","effort":"high"` the `response` is `Delegated result by gpt-6.2-luna (high).`
- **Local model.** Needs Ollama running with `qwen3.8:27b`. Run `node $D call --run <run> delegate '{"task":"Write a TypeScript function that returns the nth Fibonacci number as a bigint. Reply with code only.","agent":"local","effort":"low"}' --timeout 300000 --label delegate-local`. The result has `agent: "local"`, `status: "ok"` and code in `response`.
- **Local model, write.** Also needs the installed Codex CLI, which is only the harness here and uses no OpenAI model, so this run does not need the user's request. Run `node $D call --run <run> delegate '{"task":"In app.ts add an exported function add(a: number, b: number): number.","agent":"local","permission":"workspace-write","workspace":"{worktree}"}' --worktrees --codex real --env CODEX_BIN=$(command -v codex) --timeout 1260000 --label delegate-local-write`. It takes minutes. `changes.files` lists ` M app.ts`, and `worktreeAfter` shows the new size. With the Codex stand-in the same call proves only the command line.
- **Progress.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"]}' --codex slow --env AGENT_GATEWAY_PROGRESS_SEC=1 --timeout 3500 --label delegate-progress`. The command exits 1 with a `protocolError` (the stand-in never answers), and `progress` holds `codex running (1s)`, `codex running (2s)` and so on.
- **Proof.** The evidence files for the labels above. For the writes, the before and after listings of the checkout or the worktree, and an empty `lockDirAfter`.

## Gotchas

- Run the refusals before `delegate-write` and `delegate-worktree-write`, or the unchanged-listing check cannot tell a refusal from a write.
- The Antigravity stand-in checks that a write task runs in accept-edits mode inside a checkout, with MCP and URLs denied and commands allowed only with the terminal sandbox on. It does not prove what the real `agy` lets a model read or write. Only an `--agy real` run, on the user's request, covers that.
- `delegate-progress` is a recipe where exit 1 is the expected result. A stand-in that answers at once sends no progress, because the first message goes out after one interval.
- The main checkout `{gitrepo}` is never writable, with or without `--worktrees`.
- A failure inside the agent (a timeout, a lock that could not be taken) comes back as a normal result with `status: "timeout"` or `"error"`, not as `isError`. Read `result.status`.
- `workspace` with `permission: "read-only"` is a tool error. Read-only context goes in `paths`.
- With a writable workspace, `paths` must be inside that workspace. `{file}` is outside it and is refused.
- The Codex stand-in writes `changed.txt` whatever the task says. It proves the gateway granted the write and passed the workspace, not that Codex's sandbox confines a real agent. Only a `--codex real` run, on the user's request, covers the sandbox.
- A write task that times out can leave partial changes on disk. Check `workspaceAfter` even when `status` is `timeout`.
