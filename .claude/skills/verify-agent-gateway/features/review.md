# Review

Review sends the same files to Codex and Antigravity in parallel and returns each agent's findings in one schema, plus a comparison of where they agree. If one agent fails, the other's report still comes back.

## Sub-features

- `review-default` runs both agents on a path and compares their findings.
- `review-alias` gives the same result through the legacy tool name `cross_review`.
- `review-diff` reviews a diff with no paths.
- `review-refuse-secret` refuses a secret file named directly, and skips one found while walking a directory.
- `review-refuse-outside` refuses a path outside the allowed roots.
- `review-partial` keeps one agent's report when the other fails.
- `review-timeout` reports a timeout for one agent and keeps the other's report.

## How to get to it (user POV)

- Call the MCP tool `review` with `paths` (absolute files or directories), and optionally `kind`, `instructions`, `diff`, `agents`, `timeoutSec`.
- Call the legacy alias `cross_review` with the same arguments, or with `reviewers: ["codex", "gemini"]` in place of `agents`.

## Driving it with drive.mjs

Preconditions:

- Baseline from the [index](./README.md).
- `{repo}` holds `main.ts`, `.env` and `checkout/notes.txt`, as `setup` made them.

- **Default review.** Review the whole fixture repo. Run `node $D call --run <run> review '{"paths":["{repo}"]}' --label review-default`. `result.results` has `codex` and `gemini`, both `status: "ok"`, with models `gpt-6.2-sol` and `gemini-4-neon-high`. `result.files` lists `main.ts` and `checkout/notes.txt`. `result.skipped` lists `.env` with reason `secret file (.env)`. `result.comparison.agreed` has one entry (the two findings on lines 3 and 4 of `main.ts`), `codexOnly` is `Codex only`, `geminiOnly` is `Gemini only`, and `verdicts.agree` is `true`. `fixtureSecretInResult` is `false`.
- **Alias.** Run `node $D call --run <run> cross_review '{"paths":["{file}"],"reviewers":["codex","gemini"]}' --label review-alias`. Same shape as the default review. With `--env AGENT_GATEWAY_LEGACY_TOOLS=false` the call returns a tool error, because the alias is not registered.
- **Diff only.** Run `node $D call --run <run> review '{"paths":[],"diff":"--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"}' --label review-diff`. Both agents are `ok` and `result.files` is `[]`.
- **Secret named directly.** Run `node $D call --run <run> review '{"paths":["{repo}/.env"]}' --label review-refuse-secret`. `isError` is `true` and the text ends `secret file (.env)`.
- **Outside the roots.** Run `node $D call --run <run> review '{"paths":["/etc/passwd"]}' --label review-refuse-outside`. `isError` is `true` and the text says `outside the allowed directories`.
- **One agent fails.** Run `node $D call --run <run> review '{"paths":["{file}"]}' --agy nologin --label review-partial`. `codex` is `ok`, `gemini` is `status: "error"` with an error that tells the user to sign in, and `result.comparison` is `null`.
- **One agent times out.** Run `node $D call --run <run> review '{"paths":["{file}"],"timeoutSec":10}' --codex slow --label review-timeout`. After about 10 seconds, `codex` is `status: "timeout"` and `gemini` is `ok`.
- **Proof.** The evidence files for the labels above, each with an empty `sideEffects.lockDirAfter`.

## Gotchas

- `timeoutSec` below 10 is rejected by the input schema before the server runs anything.
- `result.comparison` is `null` whenever either agent is not `ok`. That is the designed result, not a failure of the comparison.
- The stand-ins always return the same two findings each. They prove routing, redaction and comparison, not review quality.
- A refused path named directly is a tool error. The same file met while walking a directory is only listed in `result.skipped`. Check the one the change is about.
- `agents` and `reviewers` together are a tool error.
