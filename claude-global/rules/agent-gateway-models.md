# Which model runs split-off work

This file is yours to edit. `setup.sh` creates it once and never overwrites it. It says which model runs each kind of work that the orchestrator (the session model) hands to someone else. Change a row to swap the model; nothing else needs to change.

Each seat is one of:

- `claude <model> [effort]`: an `Agent` subagent on a Claude model of your Claude plan (`fable`, `opus`, `sonnet`, `haiku`).
- `codex [model] [effort]`: Codex CLI on your ChatGPT plan, through `delegate`, `review` or `cross_check` of `agent-gateway-mcp`.
- `antigravity [model]`: Antigravity CLI on your Google plan, through the same tools. The model can be any id that the gateway's `status` lists under `models` for that agent (Gemini or Claude on the Google plan).

- `openai-api [model]`, `gemini-api [model]`, `claude-api [model]`: the vendor's API, billed to an API key, through the same tools (read-only work only: review, second opinion, research). Usable only when `status` shows the agent with `connection.ok: true`; otherwise skip the seat.
- `local [model]`: a model in Ollama on this machine, through the same tools. It runs only when you ask for it in the conversation, so it has no row here by default.

Without a model the agent's default from `status` is used.

| Work | Seats |
| --- | --- |
| Implementation handed off (one task, one worktree) | `claude opus high` |
| Parallel candidates (`arena runners`) | `claude fable high`, `claude opus high`, `codex`, `antigravity` |
| Judge of candidates (`arena cross-judge pool`) | `codex` or `antigravity` (a vendor other than the leading candidate's) |
| Adversarial review (`interrogate reviewers`) | `claude fable high`, `claude opus high`, `codex` |
| Code review and second opinion (`review`, `cross_check`) | `codex`, `antigravity` (see the rule below) |
| Many parallel workers (`swarm workers`) | `claude opus high` |
| Research and exploration (read-only) | `claude opus high` |
| Anything else split off | `claude opus high` |

## The reviewer is never the author's vendor

Whoever designed or implemented a piece of work does not review it, and neither does another model of the same vendor. Vendors here are Anthropic (every `claude ...` seat, the orchestrator itself, a Claude model run through `antigravity`, and `claude-api`), OpenAI (`codex` and `openai-api`) and Google (Gemini through `antigravity`, and `gemini-api`).

- Work made by a Claude seat or by the orchestrator is reviewed by `codex` and by Gemini through `antigravity`.
- Work made by `codex` is reviewed by Gemini through `antigravity` and by a Claude seat.
- Work made by Gemini through `antigravity` is reviewed by `codex` and by a Claude seat.

A review seat of the author's vendor is skipped for that piece of work. If that leaves no reviewer, the work is reported as not reviewed.
