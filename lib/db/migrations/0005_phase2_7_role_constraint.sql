-- Phase 2.7 source role constraint replacement (data-preserving).
--
-- Why this is a separate migration:
--   Migration 0001 created opportunity_sources_role_check with
--   ('discovery','official','supporting'). Migration 0003 wraps its replacement
--   in IF NOT EXISTS on the constraint name, so it was skipped and the live
--   constraint still rejects 'secondary' and 'corroborating'. Constraint
--   replacement is not additive: it needs an explicit DROP + ADD + VALIDATE.
--
-- Safety:
--   * No row is read into a new value, updated, or deleted. All existing values
--     remain valid, including the legacy 'supporting'.
--   * The new constraint is added NOT VALID and then VALIDATEd, so a row with an
--     unexpected role fails the migration loudly instead of being rewritten.
--   * Idempotent: a second run finds the expected definition and does nothing.
--   * Apply before any code writes 'secondary' or 'corroborating'.
--   * Preflight first: SELECT DISTINCT source_role FROM opportunity_sources;
--     every value must be inside the new set.

BEGIN;

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def
  FROM pg_constraint c
  WHERE c.conname = 'opportunity_sources_role_check'
    AND c.conrelid = 'opportunity_sources'::regclass;

  IF def IS NULL
     OR def NOT LIKE '%supporting%'
     OR def NOT LIKE '%secondary%'
     OR def NOT LIKE '%corroborating%' THEN
    IF def IS NOT NULL THEN
      ALTER TABLE opportunity_sources DROP CONSTRAINT opportunity_sources_role_check;
    END IF;
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_role_check
      CHECK (source_role IN ('discovery', 'official', 'supporting', 'secondary', 'corroborating'))
      NOT VALID;
    ALTER TABLE opportunity_sources VALIDATE CONSTRAINT opportunity_sources_role_check;
  END IF;
END $$;

COMMIT;
