-- Finalized chain watermarks for dedicated paired positions, not delivery offsets.
-- Grant SELECT, INSERT and UPDATE only to the private worker.
BEGIN;
CREATE TABLE hedge_bet.paired_chain_cursors (
  genesis text COLLATE "C" NOT NULL,
  owner text COLLATE "C" NOT NULL,
  id text COLLATE "C" NOT NULL,
  anchor text COLLATE "C" NOT NULL CHECK (anchor ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  anchor_slot bigint NOT NULL CHECK (anchor_slot BETWEEN 0 AND 9007199254740991),
  through_slot bigint NOT NULL CHECK (through_slot BETWEEN anchor_slot AND 9007199254740991),
  PRIMARY KEY(genesis, owner, id),
  FOREIGN KEY(genesis, owner, id) REFERENCES hedge_bet.linked_positions(genesis, owner, id) ON DELETE CASCADE
);
COMMIT;
