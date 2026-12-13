#!/usr/bin/env bash
# Sets up this machine to use the tools in this repository from Claude Code, in any project:
#   1. checks what must already be installed (Node.js, git, Claude Code, Codex CLI, Antigravity CLI)
#   2. builds agent-gateway-mcp
#   3. registers it in Claude Code for your user (all projects), keeping settings you already have
#   4. installs the routing rule and the hook into ~/.claude
#   5. checks pstack (optional)
#   6. starts the registered server once and shows what it reports
# Safe to run again: it changes only what differs, and backs up what it replaces.
#
#   ./setup.sh [--dry-run] [--projects-root DIR] [--no-hook] [--agy-write on|off] [--skip-build]
#
#   --dry-run            show what would change; write nothing
#   --projects-root DIR  directory that holds your repositories. Agents may read it, and may
#                        write to git worktrees of repositories in it. Default: the value
#                        already registered, or ~/Projects
#   --no-hook            do not install (and remove, if installed) the hook that refuses
#                        direct `codex exec` / `agy -p` from Claude Code
#   --agy-write on|off   let Antigravity agents edit files in a worktree. Allowed unless turned off;
#                        `off` makes them read-only. See agent-gateway-mcp/README.md.
#   --skip-build         use the existing agent-gateway-mcp/dist as it is
#
# CLAUDE_BIN, CODEX_BIN and AGY_BIN override where the CLIs are looked for.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
gateway="$repo/agent-gateway-mcp"
name=agent-gateway-mcp
dry_run=0
skip_build=0
hook=1
projects_root=
agy_write=

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
say() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf '\nsetup: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) dry_run=1 ;;
    --no-hook) hook=0 ;;
    --skip-build) skip_build=1 ;;
    --projects-root) [ $# -ge 2 ] || die "--projects-root needs a directory"; projects_root=$2; shift ;;
    --agy-write) [ $# -ge 2 ] || die "--agy-write needs on or off"; agy_write=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done
case $agy_write in ''|on|off) ;; *) die "--agy-write needs on or off" ;; esac
if [ -n "$projects_root" ]; then
  [ -d "$projects_root" ] || die "--projects-root $projects_root is not a directory"
  projects_root=$(cd "$projects_root" && pwd -P)
fi

find_bin() { # find_bin NAME OVERRIDE [FALLBACK_PATH...]: prints an absolute path or nothing
  local name=$1 override=$2 candidate
  shift 2
  if [ -n "$override" ]; then
    case $override in "~/"*) override="$HOME/${override#"~/"}" ;; esac
    [ -x "$override" ] && printf '%s\n' "$override"
    return 0
  fi
  if candidate=$(command -v "$name" 2>/dev/null); then printf '%s\n' "$candidate"; return 0; fi
  for candidate in "$@"; do
    if [ -x "$candidate" ]; then printf '%s\n' "$candidate"; return 0; fi
  done
}

# ---------------------------------------------------------------- 1. prerequisites
say "1/6 Checking what must already be installed"
missing=0
need() { printf '   MISSING  %s\n            %s\n' "$1" "$2"; missing=1; }

node=$(command -v node || true)
if [ -z "$node" ]; then
  need "Node.js 20.11 or later" "Install it (for example: brew install node), then run this again."
elif ! "$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=11)?0:1)'; then
  need "Node.js 20.11 or later (found $("$node" -v))" "Update Node.js, then run this again."
else
  note "node     $node ($("$node" -v))"
fi
git=$(command -v git || true)
if [ -n "$git" ]; then note "git      $git"; else need "git" "Install git (for example: xcode-select --install)."; fi
claude=$(find_bin claude "${CLAUDE_BIN:-}" "$HOME/.local/bin/claude" "$HOME/.claude/local/claude")
if [ -n "$claude" ]; then note "claude   $claude"; else need "Claude Code (claude)" "Install Claude Code: https://claude.com/claude-code"; fi
codex=$(find_bin codex "${CODEX_BIN:-}" /opt/homebrew/bin/codex /usr/local/bin/codex)
if [ -n "$codex" ]; then note "codex    $codex"; else need "Codex CLI (codex)" "Install it (for example: brew install codex), then sign in with: codex login"; fi
agy=$(find_bin agy "${AGY_BIN:-}" "$HOME/.local/bin/agy")
if [ -n "$agy" ]; then note "agy      $agy"; else need "Antigravity CLI (agy)" "Install it from https://antigravity.google, then run agy once and sign in with Google."; fi
[ "$missing" -eq 0 ] || die "Install what is marked MISSING above and run ./setup.sh again. Nothing was changed."

# ---------------------------------------------------------------- 2. build
say "2/6 Building agent-gateway-mcp"
if [ "$skip_build" -eq 1 ]; then
  [ -f "$gateway/dist/index.js" ] || die "--skip-build was given but $gateway/dist/index.js does not exist"
  note "skipped; using the existing $gateway/dist"
elif [ "$dry_run" -eq 1 ]; then
  note "would run: npm ci && npm run build   (in $gateway)"
else
  (cd "$gateway" && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent)
  note "built $gateway/dist"
fi

# ---------------------------------------------------------------- 3. register in Claude Code
say "3/6 Registering $name in Claude Code (user scope: every project)"
plan_args=(plan --node "$node")
[ -n "$projects_root" ] && plan_args+=(--projects-root "$projects_root")
[ -n "$agy_write" ] && plan_args+=(--agy-write "$agy_write")
# Tell the server where the CLIs are only when the registration does not already say so:
# Claude Code starts MCP servers with a short PATH, so a bare name may not resolve there.
plan=$("$node" "$gateway/scripts/mcp-entry.mjs" "${plan_args[@]}")
field() { printf '%s' "$plan" | "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v=JSON.parse(s);for(const k of process.argv.slice(1))v=v?.[k];process.stdout.write(v===undefined||v===null?"":typeof v==="string"?v:JSON.stringify(v))})' "$@"; }
if [ -z "$(field entry env CODEX_BIN)" ] || [ -n "${CODEX_BIN:-}" ]; then plan_args+=(--codex "$codex"); fi
if [ -z "$(field entry env AGY_BIN)" ] || [ -n "${AGY_BIN:-}" ]; then plan_args+=(--agy "$agy"); fi
plan=$("$node" "$gateway/scripts/mcp-entry.mjs" "${plan_args[@]}")

note "reads:            $(field entry env AGENT_GATEWAY_ALLOWED_ROOTS)"
note "worktree writes:  $(field entry env AGENT_GATEWAY_WORKTREE_REPOS)"
note "at once per agent: $(field entry env AGENT_GATEWAY_MAX_CONCURRENCY)"
case $(field entry env AGY_WORKSPACE_WRITE) in 0|false|no|off) agy_may_write=no ;; *) agy_may_write=yes ;; esac
note "agy may write:    $agy_may_write"
if [ "$(field changed)" = false ]; then
  note "already registered with these settings; nothing to change"
elif [ "$dry_run" -eq 1 ]; then
  note "would $([ "$(field exists)" = true ] && echo update || echo add) the registration:"
  note "$(field entry)"
else
  if [ "$(field exists)" = true ]; then
    backup_dir="$HOME/.config/agent-gateway/backup"
    mkdir -p "$backup_dir"
    backup="$backup_dir/registration-$(date +%Y%m%dT%H%M%S).json"
    (umask 077 && field previous > "$backup")
    note "previous registration saved to $backup"
    "$claude" mcp remove "$name" --scope user >/dev/null
  fi
  "$claude" mcp add-json "$name" "$(field entry)" --scope user >/dev/null
  note "registered. Restart Claude Code sessions that are already open."
fi

# ---------------------------------------------------------------- 4. rule and hook
say "4/6 Installing the routing rule$([ "$hook" -eq 1 ] && echo ' and the hook') into ~/.claude"
global_args=(--node "$node")
[ "$dry_run" -eq 1 ] && global_args+=(--dry-run)
[ "$hook" -eq 0 ] && global_args+=(--no-hook)
"$node" "$gateway/scripts/install-global.mjs" "${global_args[@]}" | sed 's/^/   /'

# ---------------------------------------------------------------- 5. pstack
say "5/6 Checking pstack (optional)"
if grep -qs '"pstack@' "$HOME/.claude/plugins/installed_plugins.json" || ls -d "$HOME"/.claude/plugins/cache/*/pstack >/dev/null 2>&1; then
  note "pstack plugin is installed"
else
  note "pstack is not installed. It is optional; everything else works without it. To add it, in Claude Code run:"
  note "  /plugin marketplace add cursor/plugins"
  note "  /plugin install pstack@cursor-plugins     (choose user scope)"
fi
if [ -f "$HOME/.claude/rules/pstack-models.md" ]; then
  note "pstack model roles are configured (~/.claude/rules/pstack-models.md)"
else
  note "pstack model roles are not configured (only needed with pstack: /pstack:setup-pstack)"
fi

# ---------------------------------------------------------------- 6. check
say "6/6 Asking the registered server for its status"
if [ "$dry_run" -eq 1 ]; then
  note "skipped on a dry run"
else
  set +e
  (cd "$gateway" && "$node" scripts/mcp-entry.mjs check)
  status=$?
  set -e
  case $status in
    0) note "all agents are ready" ;;
    3) note "Not everything is ready. Sign in where it says so above (codex login, or run agy once), then run ./setup.sh again." ;;
    *) die "the registered server did not answer. Try: (cd agent-gateway-mcp && npm run build) and run ./setup.sh again." ;;
  esac
fi

say "Done$([ "$dry_run" -eq 1 ] && echo ' (dry run: nothing was changed)')"
note "How to use it day to day: README.md"
