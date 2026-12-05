-- Private worker queue. Grant SELECT, INSERT, UPDATE, DELETE on this table to
-- the worker only (and USAGE on position_inbox_seq_seq for the identity).
BEGIN;
CREATE TABLE hedge_bet.position_inbox (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sha text COLLATE "C" NOT NULL UNIQUE CHECK (sha ~ '^[0-9a-f]{64}$'),
  evidence text CHECK (octet_length(evidence) <= 4194304),
  reason text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  retry_at bigint NOT NULL DEFAULT 0 CHECK (retry_at BETWEEN 0 AND 9007199254740991),
  CHECK ((evidence IS NULL) = (reason IS NOT NULL))
);
CREATE INDEX position_inbox_ready ON hedge_bet.position_inbox (seq) WHERE evidence IS NOT NULL;
COMMIT;
