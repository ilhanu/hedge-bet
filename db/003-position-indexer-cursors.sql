-- Private exporter-delivery offsets, not finalized chain watermarks.
-- Only the private worker needs SELECT, INSERT and UPDATE.
BEGIN;
CREATE TABLE hedge_bet.position_indexer_cursors (
  source text COLLATE "C" PRIMARY KEY CHECK (source ~ '^[A-Za-z0-9_-]{1,100}$'),
  genesis text COLLATE "C" NOT NULL CHECK (genesis ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991)
);
COMMIT;
