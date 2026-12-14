# Status

Status tells the client which agents are configured, with which model and effort, whether each CLI is installed and signed in, and which directories the server may read and write.

## Sub-features

- `status-default` lists every agent profile, the defaults and the roots.
- `status-signed-out` reports a CLI that is installed but not signed in.
- `status-writable` shows the writable roots when they are configured.
- `status-worktrees` shows the worktree repositories and each agent's concurrency.
- `status-alias` gives the legacy shape through `cross_review_status`.
- `status-bad-config` refuses to start on an inconsistent Opus model and effort.

## How to get to it (user POV)

- Call the MCP tool `status` with no arguments.
- Call the legacy alias `cross_review_status` with no arguments.

## Driving it with drive.mjs

Preconditions:

- Baseline from the [index](./README.md).

- **Default.** Run `node $D call --run <run> status '{}' --label status-default`. `result.version` matches `agent-gateway-mcp/package.json`. `result.allowedRoots` is `{repo}` and the run's `scratch/git`, and `writableRoots` and `worktreeRepos` are `[]`. Each agent but `local` has `maxConcurrency: 2`. `defaultReview` is `["codex","antigravity"]` and `defaultDelegate` is `codex`. `result.agents` lists `codex` (`gpt-6.2-sol`, `medium`, `authentication: "verified"`), `antigravity` (`gemini-4-neon-high`, `high`, `"unverified"`) and `antigravity-opus` (`claude-opus-5-5-high`, `high`), each with `connection.ok: true`, and `local` (`qwen3.8:27b`, `medium`, `maxConcurrency: 1`, `optional: true`), whose `connection.ok` says whether Ollama is running on this machine. The API agents `openai-api`, `gemini-api` and `claude-api` are listed too, with `optional: true`; `connection.ok` is `true` only where an API key is set, and the harness sets a fixture value for `OPENAI_API_KEY`.
- **Signed out.** Run `node $D call --run <run> status '{}' --codex nologin --label status-signed-out`. The `codex` agent has `connection.ok: false` and `authentication: "unavailable"`, with a detail that says to run `codex login`. The other two are unchanged.
- **Writable roots.** Run `node $D call --run <run> status '{}' --writable --label status-writable`. `writableRoots` is `[{workspace}]`.
- **Worktrees and concurrency.** Run `node $D call --run <run> status '{}' --worktrees --env AGENT_GATEWAY_MAX_CONCURRENCY=3 --env CODEX_MAX_CONCURRENCY=1 --label status-worktrees`. `worktreeRepos` is the run's `scratch/git`. `codex` has `maxConcurrency: 1` and both Antigravity profiles have `3`. Their `permissions` are `["read-only", "workspace-write"]`; with `--env AGY_WORKSPACE_WRITE=0` they are `["read-only"]`.
- **Alias.** Run `node $D call --run <run> cross_review_status '{}' --label status-alias`. The result adds `geminiBackend: "agy"` and a `reviewers` object keyed `codex`, `gemini`, `openai-api`, `gemini-api`, `claude-api` and `local`.
- **Bad config.** Run `node $D call --run <run> status '{}' --env AGY_OPUS_EFFORT=low --label status-bad-config`. The command exits 1 with a `protocolError`, and `serverStderr` has `[agent-gateway] fatal: AGY_OPUS_MODEL=claude-opus-5-5-high has effort "high" but AGY_OPUS_EFFORT is "low"; make them match`.
- **Proof.** The evidence files for the labels above, with `fixtureSecretInResult: false`.

## Gotchas

- Antigravity never reports `verified`. The CLI has no sign-in check, so `unverified` with `ok: true` is the healthy state.
- With `--codex real` or `--agy real`, status reflects the user's own sign-in and installed models. Do not paste account details from it into a report.
- `status-bad-config` is the one recipe where exit 1 is the expected result.
