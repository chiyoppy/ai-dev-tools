# Other-vendor models go through Agent Gateway MCP

This machine has the `agent-gateway-mcp` MCP server. It runs Codex (OpenAI) and Antigravity (`agy`: Gemini, and Claude Opus on the Google plan) with fixed permissions, a path allowlist and secret filtering. Its tools are `review`, `cross_check`, `delegate` and `status`.

Never start `codex` or `agy` from Bash to get a review, a second opinion or delegated work. Use the gateway tools. A hook may refuse the direct command. Running `codex login`, `agy models` and other commands that do no model work is fine.

## pstack seats

In Claude Code, pstack runs a non-Claude model slug on the session model, and `setup-pstack` writes such a seat as `inherit-parent` in `~/.claude/rules/pstack-models.md`. In a panel role that seat only repeats the parent model. Replace it as below. Claude seats (`fable`, `opus`, `sonnet`, `haiku`) stay `Agent` subagents exactly as the skill says. Do not edit `pstack-models.md` for this.

| pstack role | What to do in place of the `inherit-parent` or non-Claude seat |
| --- | --- |
| `interrogate reviewers` | One `delegate` to `codex` with `permission: "workspace-write"` in its own worktree, given the scope, the intent and the adversary brief from the skill. Optionally a second one to `antigravity`. Antigravity cannot run commands, so it writes the repro and you run it. If write delegation is not available (see below), call `review` with `diffRef` and the intent in `instructions`, and treat every finding as unproven: keep one only after you reproduce it with a run. |
| `arena runners` | One `delegate` with `permission: "workspace-write"` per outside seat (`codex`, then `antigravity`), each in its own worktree, with the same task every candidate gets. Antigravity cannot run commands, so you run its checks. |
| `arena cross-judge pool` | The judge must come from another vendor, so use a read-only `delegate` to `codex` or `antigravity` with the candidate paths in `paths` and the rubric in `task`. Do not skip the judge because no other-vendor subagent exists. |
| A second opinion (poteto-mode: "the same prompt on another vendor's model") | `cross_check` with your analysis as `claim` and the evidence in `paths` or `diffRef`. |
| `swarm workers` and every other role | Unchanged. Use `delegate` with `agent: "antigravity-opus"` only when the user asks for agy, Antigravity or Opus through agy. |

Say in your report which seats ran through the gateway, on which agent and model.

## Calling the gateway

- Pass context by reference. Give file and directory paths in `paths`, and a diff as `diffRef` (`repo`, `base`, optional `head`), not as pasted text. The gateway reads the files itself. `diffRef` without `head` covers tracked changes from the merge base through the working tree; pass new untracked files in `paths`.
- Paths must be inside the allowed roots that `status` lists. Put candidate outputs and anything else a gateway agent must read in a worktree or directory under those roots, not under `/tmp`.
- Write delegation needs a linked git worktree. Create one yourself (`git worktree add`, or the worktree an `Agent` call with `isolation: "worktree"` made), install dependencies in it if the task needs them (the agents have no network), then pass its root as `workspace`. The gateway refuses a main checkout. The agent does not commit; read `changes` in the result and the diff in the worktree, then verify and merge it yourself. Remove the worktree when you are done.
- Write delegation is available when `status` shows a non-empty `worktreeRepos` that contains the repository. `antigravity` can write too unless its `permissions` in `status` lack `workspace-write`.
- A gateway call can take minutes. Tasks for one agent queue beyond its concurrency limit, which `status` shows.
- The project's own `verify-*` skill says how to launch the app and prove a change. The gateway does not replace it.
