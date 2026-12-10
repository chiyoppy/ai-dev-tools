#!/bin/sh
# Model-checks the agent lock (model/AgentLock.tla) with TLC.
#   check.sh            gate: AgentLock.cfg must pass (exit 0)
#   check.sh findings   AgentLockFindings.cfg: the known open findings (exit 12 while they stand)
#   check.sh tools      print the TLC jar and the java binary in use, as TLA2TOOLS= and JAVA=
# It downloads nothing. It needs TLC 1.7.4 and Java 11 or later:
#   jar:  $TLA2TOOLS, else ${XDG_CACHE_HOME:-$HOME/.cache}/agent-gateway-tla/tla2tools-1.7.4.jar
#   java: $JAVA, else a working `java` on PATH, else Homebrew's openjdk
set -eu
here=$(cd "$(dirname "$0")" && pwd)
TLC_URL=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
TLC_SHA=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

jar=${TLA2TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/agent-gateway-tla/tla2tools-1.7.4.jar}
if [ ! -f "$jar" ]; then
  echo "check.sh: TLC not found at $jar" >&2
  echo "  Ask the user before downloading. Then save $TLC_URL there" >&2
  echo "  and confirm that shasum -a 256 prints $TLC_SHA" >&2
  exit 2
fi
if [ -z "${TLA2TOOLS:-}" ] && [ "$(shasum -a 256 "$jar" | cut -d' ' -f1)" != "$TLC_SHA" ]; then
  echo "check.sh: $jar is not TLC 1.7.4 (checksum mismatch)" >&2
  exit 2
fi

java=${JAVA:-}
if [ -z "$java" ] && java -version >/dev/null 2>&1; then java=$(command -v java); fi
if [ -z "$java" ] && [ -x /opt/homebrew/opt/openjdk/bin/java ]; then java=/opt/homebrew/opt/openjdk/bin/java; fi
if [ -z "$java" ] && [ -x /usr/local/opt/openjdk/bin/java ]; then java=/usr/local/opt/openjdk/bin/java; fi
if [ -z "$java" ]; then
  echo "check.sh: no Java found. Install Java 11 or later (brew install openjdk) or set JAVA to a java binary." >&2
  exit 2
fi

case ${1:-gate} in
  tools) echo "TLA2TOOLS=$jar"; echo "JAVA=$java"; exit 0 ;;
  gate) cfg=AgentLock.cfg ;;
  findings) cfg=AgentLockFindings.cfg ;;
  *) echo "usage: check.sh [gate|findings|tools]" >&2; exit 2 ;;
esac

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-lock-tlc.XXXXXX")
trap 'command rm -rf "$work"' EXIT
cp "$here/model/AgentLock.tla" "$here/model/$cfg" "$work/"
cd "$work"
"$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -config "$cfg" AgentLock.tla
