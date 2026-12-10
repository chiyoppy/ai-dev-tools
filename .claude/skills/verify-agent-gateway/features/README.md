# Agent Gateway verification map

This directory is the maintained source for verifying what an MCP client can do with Agent Gateway MCP. Read this index before driving the server, then use the matching feature file as the recipe.

## Baseline preconditions

- `agent-gateway-mcp` is built from the current source (`npm run build`).
- A run exists from `node .claude/skills/verify-agent-gateway/scripts/drive.mjs setup`, and its `run` path is passed as `--run <run>`.
- `drive.mjs doctor --run <run>` exits 0.
- The server is started only by `drive.mjs`. Never drive the gateway registered in the user's Claude Code or Claude Desktop.

## Driving conventions

- `D` stands for `.claude/skills/verify-agent-gateway/scripts/drive.mjs`. Run from the repository root.
- Every recipe starts from a fresh `setup` unless its preconditions say otherwise. `delegate-write` leaves `changed.txt` in the checkout, and the worktree writes leave files in the worktree.
- Treat every command as literal. Keep the JSON quoting and the `{repo}`, `{file}`, `{workspace}`, `{gitrepo}`, `{worktree}` placeholders unchanged.
- Stand-in CLIs are the default. Use `--codex real` or `--agy real` only when the user asks.
- Give each call a `--label` that names the sub-feature, so the evidence file names itself.

## Proof and skip reporting

- Proof is the evidence record of the call: request, `isError`, result, server stderr and `sideEffects`.
- A refusal is proven by `isError: true`, the refusal text, and unchanged `sideEffects`.
- A write is proven by the file in `sideEffects.workspaceAfter`, not by the `status: "ok"` in the result.
- Record the sub-feature ID and the tool name used with every evidence file.
- Report a path that could not be driven with the command tried and the precondition that was unmet.
- A result from the alias `cross_review` does not prove `review`, and a stand-in result does not prove a real CLI.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph on what the client sees. It then has exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line each.
2. `How to get to it (user POV)` lists every entry point a client has.
3. `Driving it with drive.mjs` starts with `Preconditions:` and pairs each client action with an exact command and the observable result.
4. `Gotchas` lists traps that waste or invalidate a run.

Keep implementation detail out of the map. Name tool names, arguments, required state, commands and observable results.

## Features

- [Review](./review.md) covers the parallel two-agent review, the comparison, path refusal, a diff taken by reference, and partial results when one agent fails or times out.
- [Cross-check](./cross-check.md) covers verifying a claim with or without files, and choosing agents.
- [Delegate](./delegate.md) covers read-only delegation to each agent, workspace-write delegation to a listed checkout and to a linked worktree with their gates and effect on disk, and progress messages.
- [Status](./status.md) covers the agent profiles, sign-in checks, concurrency, permitted roots and where writes are allowed.
