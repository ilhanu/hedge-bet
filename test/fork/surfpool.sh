#!/usr/bin/env bash
# Local mainnet fork for test/fork. Signature verification is skipped so Phoenix onboarding
# (co-signed by Phoenix in production) can run with a placeholder onboarder signature.
set -euo pipefail
exec surfpool start --ci --no-tui --no-studio --no-deploy \
  -u "${FORK_DATASOURCE:-https://api.mainnet-beta.solana.com}" \
  -p 18899 -w 18900 --tpu-quic-port 0 \
  --block-production-mode transaction \
  --skip-signature-verification
