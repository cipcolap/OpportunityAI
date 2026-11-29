-- Phase 1 isolation and provenance migration (manual; not run by this audit).
--
-- Purpose:
--   1. Add a relational link between a research run and the opportunities it discovered.
--   2. Introduce source roles so a discovery source can never be mistaken for an official source.
--   3. Scope source URL uniqueness to an opportunity (a URL may appear in more than one record).
--   4. Link evidence rows to their source record.
--   5. Backfill both links from existing persist_source event metadata.
--
-- Safety:
--   * No rows are deleted, truncated, or rewritten destructively.
--   * Only indexes/columns/tables are added, plus nullable-column backfills.
--   * CHECK constraints are added NOT VALID so existing rows are not mass-validated.
--   * Run only against a verified target. Never on production without explicit approval.
--
-- Rollback (only if this migration must be undone):
--   DROP TABLE IF EXISTS research_run_opportunities;
--   DROP INDEX IF EXISTS opportunity_sources_opportunity_url_idx;
--   CREATE UNIQUE INDEX IF NOT EXISTS opportunity_sources_url_idx ON opportunity_sources (url);
--     (This last step fails if the new model has already stored one URL on two opportunities.
--      Reconcile those rows manually before rollback; do not delete them.)
--   DROP INDEX IF EXISTS evidence_records_source_id_idx;
--   ALTER TABLE evidence_records DROP COLUMN IF EXISTS source_id;
--   ALTER TABLE opportunity_sources DROP COLUMN IF EXISTS source_role;
--   DROP INDEX IF EXISTS saved_opportunities_opportunity_id_idx;

BEGIN;

CREATE TABLE IF NOT EXISTS research_run_opportunities (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  opportunity_id text NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  source_id text NOT NULL REFERENCES opportunity_sources(id) ON DELETE CASCADE,
  discovery_url text NOT NULL,
  retrieval_method text NOT NULL DEFAULT 'web_search',
  discovered_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS research_run_opportunities_run_opportunity_source_idx
  ON research_run_opportunities (run_id, opportunity_id, source_id);
CREATE INDEX IF NOT EXISTS research_run_opportunities_run_id_idx
  ON research_run_opportunities (run_id);
CREATE INDEX IF NOT EXISTS research_run_opportunities_opportunity_id_idx
  ON research_run_opportunities (opportunity_id);

ALTER TABLE opportunity_sources
  ADD COLUMN IF NOT EXISTS source_role text NOT NULL DEFAULT 'discovery';

DROP INDEX IF EXISTS opportunity_sources_url_idx;
CREATE UNIQUE INDEX IF NOT EXISTS opportunity_sources_opportunity_url_idx
  ON opportunity_sources (opportunity_id, url);

ALTER TABLE evidence_records
  ADD COLUMN IF NOT EXISTS source_id text REFERENCES opportunity_sources(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS evidence_records_source_id_idx
  ON evidence_records (source_id);

CREATE INDEX IF NOT EXISTS saved_opportunities_opportunity_id_idx
  ON saved_opportunities (opportunity_id);

UPDATE evidence_records AS e
SET source_id = s.id
FROM opportunity_sources AS s
WHERE e.source_id IS NULL
  AND e.opportunity_id = s.opportunity_id
  AND e.source_url = s.url;

INSERT INTO research_run_opportunities (
  id,
  run_id,
  opportunity_id,
  source_id,
  discovery_url,
  retrieval_method,
  discovered_at,
  created_at,
  updated_at
)
SELECT
  'rro_' || e.id,
  e.run_id,
  e.metadata->>'opportunityId',
  e.metadata->>'sourceId',
  COALESCE(e.metadata->>'sourceUrl', s.url),
  'web_search',
  e.created_at,
  e.created_at,
  e.created_at
FROM agent_events AS e
JOIN agent_runs AS r ON r.id = e.run_id
JOIN opportunities AS o ON o.id = e.metadata->>'opportunityId'
JOIN opportunity_sources AS s
  ON s.id = e.metadata->>'sourceId'
 AND s.opportunity_id = o.id
WHERE e.kind = 'persist_source'
  AND e.metadata ? 'opportunityId'
  AND e.metadata ? 'sourceId'
  AND e.metadata->>'opportunityId' IS NOT NULL
  AND e.metadata->>'sourceId' IS NOT NULL
ON CONFLICT DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_role_check'
  ) THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_role_check
      CHECK (source_role IN ('discovery', 'official', 'supporting')) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'evidence_records_confidence_check'
  ) THEN
    ALTER TABLE evidence_records
      ADD CONSTRAINT evidence_records_confidence_check
      CHECK (confidence >= 0 AND confidence <= 1) NOT VALID;
  END IF;
END $$;

COMMIT;
