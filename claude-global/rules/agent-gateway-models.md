# Which model runs split-off work

This file is yours to edit. `setup.sh` creates it once and never overwrites it. It says which model runs each kind of work that the orchestrator (the session model) hands to someone else. Change a row to swap the model; nothing else needs to change.

Each seat is one of:

- `claude <model> [effort]`: an `Agent` subagent on a Claude model of your Claude plan (`fable`, `opus`, `sonnet`, `haiku`).
- `codex [model] [effort]`: Codex CLI on your ChatGPT plan, through `delegate`, `review` or `cross_check` of `agent-gateway-mcp`.
- `antigravity [model]`: Antigravity CLI on your Google plan, through the same tools. The model can be any id that the gateway's `status` lists under `models` for that agent (Gemini or Claude on the Google plan).

Without a model the agent's default from `status` is used.

| Work | Seats |
| --- | --- |
| Implementation handed off (one task, one worktree) | `codex` |
| Parallel candidates (`arena runners`) | `claude fable high`, `claude opus high`, `codex`, `antigravity` |
| Judge of candidates (`arena cross-judge pool`) | `codex` or `antigravity` (a vendor other than the leading candidate's) |
| Adversarial review (`interrogate reviewers`) | `claude fable high`, `claude opus high`, `codex` |
| Code review and second opinion (`review`, `cross_check`) | `codex`, `antigravity` |
| Many parallel workers (`swarm workers`) | `claude opus high` |
| Research and exploration (read-only) | `claude opus high` |
| Anything else split off | `claude opus high` |
