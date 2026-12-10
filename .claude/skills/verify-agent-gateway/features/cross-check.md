# Cross-check

Cross-check gives Codex and Antigravity an analysis the client already made (a diagnosis, a review, a proposed fix) and returns each agent's independent verdict in the same shape as a review.

## Sub-features

- `check-claim-only` verifies a claim with no files and no diff.
- `check-with-files` verifies a claim against files.
- `check-one-agent` asks a single agent and reports the other as skipped.
- `check-empty-claim` rejects an empty claim.

## How to get to it (user POV)

- Call the MCP tool `cross_check` with `claim`, and optionally `paths`, `diff` or `diffRef`, `question`, `agents`, `timeoutSec`.

## Driving it with drive.mjs

Preconditions:

- Baseline from the [index](./README.md).

- **Claim only.** Run `node $D call --run <run> cross_check '{"claim":"The crash comes from undefined.y on line 3."}' --label check-claim-only`. Both agents are `status: "ok"` and `result.files` is `[]`.
- **With files.** Run `node $D call --run <run> cross_check '{"claim":"The crash comes from undefined.y on line 3.","paths":["{file}"],"question":"Is line 3 the only cause?"}' --label check-with-files`. Both agents are `ok` and `result.files` is `main.ts`.
- **One agent.** Run `node $D call --run <run> cross_check '{"claim":"The crash comes from undefined.y on line 3.","agents":["antigravity"]}' --label check-one-agent`. `gemini` is `ok`, `codex` is `status: "skipped"`, and `result.comparison` is `null`.
- **Empty claim.** Run `node $D call --run <run> cross_check '{"claim":"  "}' --label check-empty-claim`. `isError` is `true` with an input validation message, and the server log shows no `cross_check:` line.
- **Proof.** The evidence files for the labels above. For `check-one-agent`, the `serverStderr` line `cross_check: 0 file(s), agents=antigravity` shows that only one agent ran.

## Gotchas

- `antigravity-opus` is not a valid value for `agents`. It is a delegate-only profile, and asking for it here is a tool error.
- A claim with paths that are all refused is a tool error, not a claim-only check.
- The stand-ins ignore the claim text. They prove that the claim was accepted and routed, not that it was judged.
