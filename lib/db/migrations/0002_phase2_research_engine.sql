-- Phase 2 research engine migration (manual; not run by this repository).
--
-- Purpose:
--   1. Persist research runs and an asynchronous PostgreSQL-backed job queue.
--   2. Store discovered candidates separately from verified opportunity records.
--   3. Extend research run counters and lifecycle timestamps.
--   4. Keep source health for the source registry (no secrets are stored here).
--
-- Safety:
--   * Additive only: no rows are deleted, truncated, or rewritten.
--   * Every column is added with a non-volatile default, so existing rows stay valid.
--   * CHECK constraints are added NOT VALID so existing rows are not mass-validated.
--   * Apply after 0001_phase1_isolation.sql and before deploying Phase 2 code.
--   * Run only against a verified target. Never on production without explicit approval.
--
-- Rollback (only if this migration must be undone):
--   DROP TABLE IF EXISTS research_candidates;
--   DROP TABLE IF EXISTS research_jobs;
--   DROP TABLE IF EXISTS source_registry;
--   DROP INDEX IF EXISTS agent_runs_user_created_idx;
--   ALTER TABLE agent_runs
--     DROP COLUMN IF EXISTS filters,
--     DROP COLUMN IF EXISTS planned_queries,
--     DROP COLUMN IF EXISTS queued_at,
--     DROP COLUMN IF EXISTS cancelled_at,
--     DROP COLUMN IF EXISTS total_sources,
--     DROP COLUMN IF EXISTS completed_sources,
--     DROP COLUMN IF EXISTS failed_sources,
--     DROP COLUMN IF EXISTS discovered_candidates,
--     DROP COLUMN IF EXISTS persisted_opportunities,
--     DROP COLUMN IF EXISTS error_summary;
--   Dropping the new tables discards queued work and candidate history. Drain the
--   queue and export what you need before rolling back; never delete user data.

BEGIN;

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS planned_queries jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS queued_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS total_sources integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS completed_sources integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failed_sources integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discovered_candidates integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS persisted_opportunities integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS error_summary text;

CREATE INDEX IF NOT EXISTS agent_runs_user_created_idx
  ON agent_runs (user_id, created_at);

CREATE TABLE IF NOT EXISTS research_jobs (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  kind text NOT NULL,
  source_key text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  started_at timestamptz,
  finished_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_run_kind_source_idx
  ON research_jobs (run_id, kind, source_key);
CREATE INDEX IF NOT EXISTS research_jobs_status_available_idx
  ON research_jobs (status, available_at);
CREATE INDEX IF NOT EXISTS research_jobs_run_id_idx
  ON research_jobs (run_id);

CREATE TABLE IF NOT EXISTS research_candidates (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  source_key text NOT NULL,
  title text NOT NULL,
  snippet text NOT NULL DEFAULT '',
  discovery_url text NOT NULL,
  canonical_url text NOT NULL,
  domain text NOT NULL,
  status text NOT NULL DEFAULT 'discovered',
  dedupe_decision text NOT NULL DEFAULT 'distinct',
  opportunity_id text REFERENCES opportunities(id) ON DELETE SET NULL,
  raw_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS research_candidates_run_canonical_idx
  ON research_candidates (run_id, canonical_url);
CREATE INDEX IF NOT EXISTS research_candidates_run_id_idx
  ON research_candidates (run_id);
CREATE INDEX IF NOT EXISTS research_candidates_opportunity_id_idx
  ON research_candidates (opportunity_id);

CREATE TABLE IF NOT EXISTS source_registry (
  source_key text PRIMARY KEY,
  name text NOT NULL,
  source_type text NOT NULL,
  base_url text NOT NULL,
  adapter_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'unknown',
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  rate_limit jsonb NOT NULL DEFAULT '{}'::jsonb,
  timeout_ms integer NOT NULL DEFAULT 8000,
  terms_status text NOT NULL DEFAULT 'unknown',
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'research_jobs_status_check') THEN
    ALTER TABLE research_jobs
      ADD CONSTRAINT research_jobs_status_check
      CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'cancelled')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'research_jobs_kind_check') THEN
    ALTER TABLE research_jobs
      ADD CONSTRAINT research_jobs_kind_check
      CHECK (kind IN ('plan', 'source')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'research_candidates_status_check') THEN
    ALTER TABLE research_candidates
      ADD CONSTRAINT research_candidates_status_check
      CHECK (status IN ('discovered', 'fetched', 'persisted', 'directory', 'fetch_failed', 'persist_failed', 'skipped')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'research_candidates_dedupe_check') THEN
    ALTER TABLE research_candidates
      ADD CONSTRAINT research_candidates_dedupe_check
      CHECK (dedupe_decision IN ('exact_duplicate', 'probable_duplicate', 'possible_duplicate', 'distinct')) NOT VALID;
  END IF;
END $$;

COMMIT;
