#!/usr/bin/env bash
# Runs only deterministic loopback fixtures; no RPC credentials or wallet required.
set -eu
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
umask 077
mkdir -p .lab
dir=$(mktemp -d .lab/bench-qualification.XXXXXX)
printf '%s\n' "$dir"
date -u +%FT%TZ > "$dir/started"
printf '%s\n' "$$" > "$dir/runner.pid"
rc=0
node scripts/bench-quotes.cjs --qualify > "$dir/report.tmp" 2> "$dir/stderr.log" || rc=$?
if [ "$rc" -eq 0 ]; then mv -- "$dir/report.tmp" "$dir/report.json"; fi
printf '%s\n' "$rc" > "$dir/exit.tmp"
mv -- "$dir/exit.tmp" "$dir/exit-code"
exit "$rc"
