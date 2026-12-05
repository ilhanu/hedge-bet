#!/usr/bin/env bash
# Requires the original private linked-validator fixture and a local Docker host.
set -euo pipefail
cd "$(dirname "$0")/.."
fixture=${1:?pass the archived linked-validator fixture directory}
# Reject an unfinished or incomplete archive before starting the database.
for artifact in position-evidence.json intents/intents.sqlite; do
    if [[ ! -f "$fixture/$artifact" || ! -r "$fixture/$artifact" || ! -s "$fixture/$artifact" ]]; then
        printf 'Archived fixture requires a readable, nonempty %s\n' "$artifact" >&2
        exit 2
    fi
done
export HEDGE_POSTGRES_TEST_FIXTURE="$fixture" HEDGE_LINKED_TEST_FIXTURE="$fixture"
export PGPASSWORD
PGPASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
export POSTGRES_PASSWORD="$PGPASSWORD"
cid="$(docker run --rm -d -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:16-alpine)"
trap 'docker stop --time 2 "$cid" >/dev/null' EXIT
unset POSTGRES_PASSWORD
export HEDGE_POSTGRES_TEST_CONTAINER="$cid"
export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=postgres
export PGPORT
PGPORT="$(docker port "$cid" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')"
test -n "$PGPORT"
unset PGOPTIONS PGSERVICE
for ((i=0;i<30;i++)); do
    if docker exec "$cid" pg_isready -h 127.0.0.1 -q; then break; fi
    sleep 1
done
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres < db/001-linked-position-projection.sql
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres < db/002-position-inbox.sql
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres < db/003-position-indexer-cursors.sql
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres < db/004-paired-chain-cursors.sql
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres < db/005-position-inbox-admission-time.sql
docker exec -i "$cid" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
CREATE ROLE hedge_reader;
CREATE ROLE hedge_worker;
GRANT USAGE ON SCHEMA hedge_bet TO hedge_reader, hedge_worker;
GRANT SELECT ON hedge_bet.linked_positions TO hedge_reader, hedge_worker;
GRANT INSERT, UPDATE ON hedge_bet.linked_positions TO hedge_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON hedge_bet.position_inbox TO hedge_worker;
GRANT USAGE ON SEQUENCE hedge_bet.position_inbox_seq_seq TO hedge_worker;
GRANT SELECT, INSERT, UPDATE ON hedge_bet.position_indexer_cursors TO hedge_worker;
GRANT SELECT, INSERT, UPDATE ON hedge_bet.paired_chain_cursors TO hedge_worker;
SQL
npm test
