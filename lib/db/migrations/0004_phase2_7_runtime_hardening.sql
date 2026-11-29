-- Phase 2.7 runtime hardening (additive only).
--
-- Scope:
--   1. Document-level publisher identity and declared origin, so independence is
--      a stored fact instead of a value recomputed from whichever page arrived
--      last.
--   2. Document-level program cycle state, so per-fact authority can be decided
--      after extraction.
--   3. Indexes for copy-cluster publisher lookups and for current-claim
--      corroboration counting.
--
-- Safety:
--   * Additive only: no DROP, TRUNCATE, DELETE, or UPDATE of existing rows.
--   * Every new column is nullable. Existing documents keep NULL and are never
--     given an invented publisher key, origin, or cycle state.
--   * The cycle CHECK is added NOT VALID and only accepts NULL or the three
--     documented states, so legacy rows (all NULL) validate trivially.
--   * Apply after 0003 and 0003_backfill. Idempotent: re-running is a no-op.

BEGIN;

ALTER TABLE source_documents
  ADD COLUMN IF NOT EXISTS publisher_key text,
  ADD COLUMN IF NOT EXISTS publisher_name text,
  ADD COLUMN IF NOT EXISTS declared_origin_url text,
  ADD COLUMN IF NOT EXISTS declared_origin_publisher_key text,
  ADD COLUMN IF NOT EXISTS cycle_state text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'source_documents_cycle_state_check'
      AND conrelid = 'source_documents'::regclass
  ) THEN
    ALTER TABLE source_documents
      ADD CONSTRAINT source_documents_cycle_state_check
      CHECK (cycle_state IS NULL OR cycle_state IN ('current', 'undated', 'unknown')) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS source_documents_cluster_publisher_idx
  ON source_documents (copy_cluster_id, publisher_key);
CREATE INDEX IF NOT EXISTS source_documents_publisher_idx
  ON source_documents (publisher_key);

CREATE INDEX IF NOT EXISTS fact_claims_opportunity_fact_value_idx
  ON fact_claims (opportunity_id, fact_key, value_hash)
  WHERE superseded_at IS NULL AND claim_status IN ('stated', 'derived');

COMMIT;
