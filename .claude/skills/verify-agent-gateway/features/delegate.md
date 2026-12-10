# Delegate

Delegate hands one self-contained task to one agent. It is read-only unless the client asks for `workspace-write`, which only Codex supports and only in a checkout the server was explicitly allowed to write to.

## Sub-features

- `delegate-read` runs a read-only task on the default agent (Codex) with context files.
- `delegate-read-agent` runs a read-only task on `antigravity` and on `antigravity-opus`.
- `delegate-write` lets Codex change files in the writable checkout.
- `delegate-write-not-enabled` refuses a write when no writable root is configured.
- `delegate-write-wrong-root` refuses a write to a directory that is allowed for reading but is not a writable root.
- `delegate-write-wrong-agent` refuses a write by an Antigravity profile.
- `delegate-refuse-secret` refuses a secret file given as context.

## How to get to it (user POV)

- Call the MCP tool `delegate` with `task`, and optionally `agent` (`codex`, `antigravity`, `antigravity-opus`), `paths`, `timeoutSec`.
- For a write, add `permission: "workspace-write"` and `workspace` (an absolute path equal to one entry of `AGENT_GATEWAY_WRITABLE_ROOTS`).

## Driving it with drive.mjs

Preconditions:

- Baseline from the [index](./README.md).
- `{workspace}` holds only `notes.txt`. Run `setup` again if `changed.txt` is already there.

- **Read-only, default agent.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"]}' --label delegate-read`. The result has `agent: "codex"`, `permission: "read-only"`, `status: "ok"` and `response: "Delegated result."`. `sideEffects.workspaceAfter` equals `workspaceBefore`.
- **Read-only, other agents.** Run `node $D call --run <run> delegate '{"task":"Summarize the file.","paths":["{file}"],"agent":"antigravity-opus"}' --label delegate-read-opus`, and the same with `"agent":"antigravity"`. The result names the agent, with `model: "claude-opus-5-5-high"` and `response: "Delegated analysis by claude-opus-5-5-high."` for Opus and `gemini-4-neon-high` for Antigravity.
- **Write refused by default.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}"}' --label delegate-write-not-enabled`. `isError` is `true` with `The workspace must match an explicitly configured writable root.` and `workspaceAfter` equals `workspaceBefore`.
- **Write to the wrong root.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{repo}"}' --writable --label delegate-write-wrong-root`. Same refusal: `{repo}` is readable but only `{workspace}` is writable.
- **Write by the wrong agent.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}","agent":"antigravity"}' --writable --label delegate-write-wrong-agent`. `isError` is `true` with `antigravity does not support workspace-write`.
- **Secret as context.** Run `node $D call --run <run> delegate '{"task":"Inspect.","paths":["{repo}/.env"]}' --label delegate-refuse-secret`. `isError` is `true` and the text ends `secret file (.env)`.
- **Write.** Run `node $D call --run <run> delegate '{"task":"Write a test artifact.","permission":"workspace-write","workspace":"{workspace}"}' --writable --label delegate-write`. The result has `permission: "workspace-write"` and `status: "ok"`. `sideEffects.workspaceAfter` gains `changed.txt (10 bytes)`.
- **Proof.** The evidence files for the labels above. For `delegate-write`, the before and after listings of the checkout, and an empty `lockDirAfter`.

## Gotchas

- Run the refusals before `delegate-write`, or the unchanged-listing check cannot tell a refusal from a write.
- A failure inside the agent (a timeout, a lock that could not be taken) comes back as a normal result with `status: "timeout"` or `"error"`, not as `isError`. Read `result.status`.
- `workspace` with `permission: "read-only"` is a tool error. Read-only context goes in `paths`.
- With a writable workspace, `paths` must be inside that workspace. `{file}` is outside it and is refused.
- The Codex stand-in writes `changed.txt` whatever the task says. It proves the gateway granted the write and passed the workspace, not that Codex's sandbox confines a real agent. Only a `--codex real` run, on the user's request, covers the sandbox.
- A write task that times out can leave partial changes on disk. Check `workspaceAfter` even when `status` is `timeout`.
