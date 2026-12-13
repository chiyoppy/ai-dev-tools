# Other-vendor models go through Agent Gateway MCP

This machine has the `agent-gateway-mcp` MCP server. It runs Codex (OpenAI), Antigravity (`agy`: Gemini, and Claude Opus on the Google plan) and a local model (Qwen in Ollama on this machine) with fixed permissions, a path allowlist and secret filtering. Its tools are `review`, `cross_check`, `delegate` and `status`.

Never start `codex` or `agy` from Bash to get a review, a second opinion or delegated work. Use the gateway tools. A hook may refuse the direct command. Running `codex login`, `agy models` and other commands that do no model work is fine.

## The local model runs only on request

The agent `local` is a Qwen model that Ollama runs on this machine. Use it only when the user explicitly asks for the local model ("ローカルモデルで", "Qwen で", "local model"). Never pick it on your own, not as a fallback seat and not as an extra reviewer.

- A review or a check of an analysis: `review` or `cross_check` with `agents: ["local"]`. Add `codex` or `antigravity` only if the user wants them too.
- Anything else, coding included: `delegate` with `agent: "local"`. It is read-only unless you pass `permission: "workspace-write"` and a worktree, as for the other agents.
- It is slow (minutes for a review, longer for an edit) and weaker than the other agents. Give it small, self-contained tasks, and check its work before you use it.
- If `status` says Ollama is not running, tell the user to start it (`ollama serve`). Do not switch to another agent without saying so.
- Its vendor is Alibaba. Work it made is reviewed by `codex` and `antigravity`. Its own review does not replace theirs unless the user says so.

## Which model runs split-off work

You are the orchestrator. Before you hand work to anyone else (an `Agent` subagent, a pstack panel seat, a review, a delegated implementation), read `~/.claude/rules/agent-gateway-models.md` and use the seats in the row that fits the work. The user edits that file to swap models, so do not fall back to your own habit when a row exists.

- A `claude ...` seat is an `Agent` subagent with that model.
- A `codex ...` or `antigravity ...` seat is a gateway call: `delegate` for work, `review` or `cross_check` for a review. Pass the seat's model as `model` (`delegate`) or in `models` (`review`, `cross_check`), and its effort as `effort`. Leave them out when the seat names no model.
- If the user names a model for one task, that wins over the file for that task.
- If a seat cannot run (the agent is not ready in `status`, the model is not offered, write delegation is not available for a task that must edit), say so and use the next seat in the row. Do not silently replace it with the session model.

## The reviewer is never the author's vendor

Design and implementation are reviewed by a model of a different vendor from the one that made them. This is the point of the whole setup; do not trade it away for speed.

- Track who made each piece of work: you, a `claude ...` seat, `codex`, or `antigravity` with the model it ran. Anthropic is one vendor: you, every Claude subagent, and a Claude model run through `antigravity` all count as the author's vendor for Claude-made work.
- Work you or a Claude seat made goes to `review` or `cross_check` with `codex` and `antigravity` on a Gemini model. Your own read of it, or a Claude subagent's, does not count as the review.
- Work `codex` made is reviewed with `agents: ["antigravity"]` (Gemini) and by you or a Claude seat. Work Gemini made is reviewed with `agents: ["codex"]` and by you or a Claude seat. Never send work back to the vendor that wrote it for its review.
- In a panel (`arena`, `interrogate`), a seat does not judge or review its own vendor's candidate.
- If no other-vendor reviewer can run, say that the work was not independently reviewed. Do not call it reviewed.
- In your report, name the author and the reviewer of each piece of work with their models.

## pstack seats

In Claude Code, pstack runs a non-Claude model slug on the session model, and `setup-pstack` writes such a seat as `inherit-parent` in `~/.claude/rules/pstack-models.md`. In a panel role that seat only repeats the parent model. Replace it as below, with the agents and models that `agent-gateway-models.md` gives for the role. Claude seats (`fable`, `opus`, `sonnet`, `haiku`) stay `Agent` subagents exactly as the skill says. Do not edit `pstack-models.md` for this.

| pstack role | What to do in place of the `inherit-parent` or non-Claude seat |
| --- | --- |
| `interrogate reviewers` | One `delegate` to `codex` with `permission: "workspace-write"` in its own worktree, given the scope, the intent and the adversary brief from the skill. Optionally a second one to `antigravity`. If write delegation is not available (see below), call `review` with `diffRef` and the intent in `instructions`, and treat every finding as unproven: keep one only after you reproduce it with a run. |
| `arena runners` | One `delegate` with `permission: "workspace-write"` per outside seat (`codex`, then `antigravity`), each in its own worktree, with the same task every candidate gets. |
| `arena cross-judge pool` | The judge must come from another vendor, so use a read-only `delegate` to `codex` or `antigravity` with the candidate paths in `paths` and the rubric in `task`. Do not skip the judge because no other-vendor subagent exists. |
| A second opinion (poteto-mode: "the same prompt on another vendor's model") | `cross_check` with your analysis as `claim` and the evidence in `paths` or `diffRef`. |
| `swarm workers` and every other role | As `agent-gateway-models.md` says for the role. A gateway seat is one `delegate` per worker; an agent runs only as many at once as `status` shows, so keep large fan-outs on Claude seats unless the file says otherwise. |

Say in your report which seats ran through the gateway, on which agent and model.

## Calling the gateway

- Pass context by reference. Give file and directory paths in `paths`, and a diff as `diffRef` (`repo`, `base`, optional `head`), not as pasted text. The gateway reads the files itself. `diffRef` without `head` covers tracked changes from the merge base through the working tree; pass new untracked files in `paths`.
- Paths must be inside the allowed roots that `status` lists. Put candidate outputs and anything else a gateway agent must read in a worktree or directory under those roots, not under `/tmp`.
- Write delegation needs a linked git worktree. Create one yourself (`git worktree add`, or the worktree an `Agent` call with `isolation: "worktree"` made), install dependencies in it if the task needs them (the agents have no network), then pass its root as `workspace`. The gateway refuses a main checkout. The agent does not commit; read `changes` in the result and the diff in the worktree, then verify and merge it yourself. Remove the worktree when you are done.
- Write delegation is available when `status` shows a non-empty `worktreeRepos` that contains the repository. `antigravity` can write too unless its `permissions` in `status` lack `workspace-write`.
- A gateway call can take minutes. Tasks for one agent queue beyond its concurrency limit, which `status` shows.
- The project's own `verify-*` skill says how to launch the app and prove a change. The gateway does not replace it.
