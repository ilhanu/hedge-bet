#!/usr/bin/env bash
# One interactive action; a fresh approval is required for every transaction.
set -euo pipefail
case "${1-}:$#" in
  provision:1|buy:4|sell:3) ;;
  *) echo 'Usage: bash scripts/attend-devnet-test.sh provision | buy PROVISION_SIGNATURE GROSS_MUSDC_RAW MIN_YES_RAW | sell ORIGINAL_BUY_SIGNATURE MIN_MUSDC_RAW' >&2; exit 2 ;;
esac
if [[ ! -t 0 || ! -t 1 ]]; then
  echo 'Run from an attended terminal; piped approval is not accepted.' >&2
  exit 2
fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
umask 077
cli=scripts/devnet-test-provision-intent.cjs
if [[ $1 == provision ]]; then
  preflight=$(node "$cli" provision-preflight)
  disposition=$(node -e 'const r=JSON.parse(process.argv[1]);
    if(r.state==="no-local-blocker") console.log(r.state);
    else if(["check-original","verified-original"].includes(r.state) &&
      /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(r.signature)) console.log(r.state+" "+r.signature);
    else process.exit(1);' "$preflight")
  read -r state signature <<<"$disposition"
  case "$state" in
    check-original)
      printf 'Original provisioning unresolved. Check it without sending: node %s provision-watch %s\n' "$cli" "$signature" >&2
      exit 1 ;;
    verified-original)
      printf 'Original pool verified. To review a 1 mUSDC buy: bash scripts/attend-devnet-test.sh buy %s 1000000 1000000\n' "$signature"
      exit 0 ;;
    no-local-blocker) ;;
    *) exit 1 ;;
  esac
else
  preflight=$(node "$cli" swap-preflight "$1" "$2")
  disposition=$(node -e 'const r=JSON.parse(process.argv[1]);
    if(["no-local-blocker","verified-test-buy-required"].includes(r.state)) console.log(r.state);
    else if(["check-original","verified-original"].includes(r.state) &&
      /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(r.signature)) console.log(r.state+" "+r.signature);
    else process.exit(1);' "$preflight")
  read -r state signature <<<"$disposition"
  case "$state" in
    check-original)
      printf 'Original swap unresolved. Check it without sending: node %s swap-watch %s\n' "$cli" "$signature" >&2
      exit 1 ;;
    verified-original)
      printf 'Original swap already verified. To review its receipt: node %s swap-watch %s\n' "$cli" "$signature"
      if [[ $1 == buy ]]; then
        printf 'To review a full early sell: bash scripts/attend-devnet-test.sh sell %s MIN_MUSDC_RAW\n' "$signature"
      fi
      exit 0 ;;
    verified-test-buy-required)
      echo 'The original finalized test buy is required before reviewing a sell.' >&2
      exit 1 ;;
    no-local-blocker) ;;
    *) exit 1 ;;
  esac
fi
dir=$(mktemp -d .lab/attended-test.XXXXXX)
if [[ $1 == provision ]]; then
  node scripts/probe-devnet-factory.cjs --provision-review >"$dir/review.json"
  sign=(); submit=submit; kind=provision; follow=provision-watch
else
  node "$cli" "$1-review" "${@:2}" >"$dir/review.json"
  sign=(--swap); submit=swap-submit; kind=swap; follow=swap-watch
fi
# Display the actual simulated review, without the serialized packet.
node -e 'const {messageBase64, ...review}=require(process.argv[1]);
  console.log(JSON.stringify(review,null,2));
  console.log("Review expires no later than " + new Date(review.reviewExpiresAtMs).toISOString());' "$PWD/$dir/review.json"
read -r expected remaining < <(node -e 'const r=require(process.argv[1]);
  console.log(r.reviewHash, Math.max(0, (r.reviewExpiresAtMs-Date.now())/1000).toFixed(3));' "$PWD/$dir/review.json")
if [[ $remaining == 0.000 ]]; then echo 'Review already expired; nothing signed.' >&2; exit 1; fi
printf 'To approve this exact devnet transaction, paste its reviewHash and press Enter: '
if ! IFS= read -r -t "$remaining" approved || [[ ! $approved =~ ^[0-9a-f]{64}$ || $approved != "$expected" ]]; then
  printf '\nExact approval not received. Nothing signed.\n' >&2
  exit 1
fi
node scripts/sign-devnet-test-provision.cjs "${sign[@]}" "$dir/review.json" "$approved" "$dir"
# Print recovery instructions before the sole attempt, in case this shell exits.
printf 'If submission output is lost: node %s recover %s %s\n' "$cli" "$kind" "$approved"
printf 'Once the original signature is known: node %s %s ORIGINAL_SIGNATURE\n' "$cli" "$follow"
node "$cli" "$submit" "$dir/review.json" "$approved" "$dir/$kind-$approved.packet" || {
  status=$?
  # The CLI already printed the blocking original signature and watch command.
  if [[ $status == 3 ]]; then exit 3; fi
  echo "Submission command did not finish cleanly; checking the saved original only." >&2
}
# Observe the durable original for either action. Never derive it from
# the RPC acknowledgment or from a new review.
recovery=$(node "$cli" recover "$kind" "$approved") || exit 1
original=$(node -e 'const r=JSON.parse(process.argv[1]);
  if(r.state!=="recorded" || !r.signature) process.exit(1);
  console.log(r.signature);' "$recovery") || exit 1
if ! node -e 'if(!JSON.parse(process.argv[1]).attemptArmed) process.exit(1)' "$recovery"; then
  printf 'No local send attempt was armed. Check the original signature: node %s %s %s\n' "$cli" "$follow" "$original" >&2
  exit 1
fi
node "$cli" "$follow" "$original"
if [[ $kind == provision ]]; then
  printf 'Pool verified. To review a 1 mUSDC buy: bash scripts/attend-devnet-test.sh buy %s 1000000 1000000\n' "$original"
elif [[ $1 == buy ]]; then
  printf 'Buy verified. To review a full early sell: bash scripts/attend-devnet-test.sh sell %s MIN_MUSDC_RAW\n' "$original"
fi
