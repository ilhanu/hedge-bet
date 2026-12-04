#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
D=$(mktemp -d .lab/fixtures/seed.XXXXXX)
solana-test-validator --ledger "$D/ledger" --bind-address 127.0.0.1 --rpc-port 19799 --faucet-port 19798 --dynamic-port-range 19810-19840 --mint CFupopDymBDnia6zh8vRxY6oKJp8WPaKahv4ooFebyEw --bpf-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s .lab/fixtures/metadata.so --bpf-program EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy .lab/fixtures/ember.so --bpf-program EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih .lab/fixtures/phoenix.so --bpf-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y .lab/fixtures/pm-amm.so > "$D/log" 2>&1 &
P=$!
trap 'kill "$P" 2>/dev/null || true; wait "$P" 2>/dev/null || true' EXIT
for i in {1..20};do kill -0 "$P"; G=$(solana genesis-hash -u http://127.0.0.1:19799 2>/dev/null) && break; sleep 1; done
test -n "$G"; kill -0 "$P"
LOCAL_GENESIS="$G" timeout 120 node scripts/seed-local-rise.cjs
LOCAL_GENESIS="$G" LOCAL_MARKET_FILE="$D/market" timeout 60 node scripts/seed-local-pm.cjs
LOCAL_GENESIS="$G" LOCAL_INTENT_DB="$D/intents" LOCAL_MARKET="$(cat "$D/market")" timeout 120 node scripts/verify-local-pair.cjs | tee "$D/paired-evidence.jsonl"
printf 'Local paired receipts: %s\n' "$D/paired-evidence.jsonl"
