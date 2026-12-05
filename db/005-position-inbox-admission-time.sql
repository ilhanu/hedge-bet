-- Existing admissions have no trustworthy timestamp. Keep those unknown
-- rather than marking them as newly admitted when the migration runs.
BEGIN;
ALTER TABLE hedge_bet.position_inbox ADD COLUMN admitted_at_ms bigint
  CHECK (admitted_at_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE hedge_bet.position_inbox ALTER COLUMN admitted_at_ms
  SET DEFAULT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
COMMIT;
