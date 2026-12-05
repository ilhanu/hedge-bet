-- Apply as the migration owner, not the API or worker role.
BEGIN;
CREATE SCHEMA hedge_bet;
CREATE TABLE hedge_bet.linked_positions (
  genesis text COLLATE "C" NOT NULL,
  owner text COLLATE "C" NOT NULL,
  id text COLLATE "C" NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,100}$'),
  entry text COLLATE "C" NOT NULL,
  slot bigint NOT NULL CHECK (slot BETWEEN 0 AND 9007199254740991),
  -- Preserve the canonical byte representation used for checksums.
  evidence text NOT NULL CHECK (octet_length(evidence) <= 4194304),
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  conflict_slot bigint CHECK (conflict_slot BETWEEN slot AND 9007199254740991),
  conflict_sha256 text CHECK (conflict_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK ((conflict_slot IS NULL) = (conflict_sha256 IS NULL)),
  PRIMARY KEY(genesis, owner, id),
  UNIQUE(genesis, entry)
);
COMMIT;
