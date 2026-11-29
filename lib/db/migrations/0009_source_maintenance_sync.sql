-- Recurring source synchronization is operator work, not a student research run.
-- A nullable run_id avoids fabricating user-owned history; a linked audit table
-- preserves one durable outcome per maintenance job without changing run data.
BEGIN;

ALTER TABLE research_jobs ALTER COLUMN run_id DROP NOT NULL;

ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_kind_check;
ALTER TABLE research_jobs
  ADD CONSTRAINT research_jobs_kind_check
  CHECK (kind IN ('plan', 'source', 'maintenance')) NOT VALID;

ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_run_kind_check;
ALTER TABLE research_jobs
  ADD CONSTRAINT research_jobs_run_kind_check
  CHECK ((run_id IS NOT NULL AND kind IN ('plan', 'source')) OR (run_id IS NULL AND kind = 'maintenance')) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_active_maintenance_idx
  ON research_jobs (source_key)
  WHERE run_id IS NULL AND kind = 'maintenance' AND status IN ('queued', 'processing');

CREATE TABLE IF NOT EXISTS source_sync_audits (
  id text PRIMARY KEY,
  job_id text UNIQUE REFERENCES research_jobs(id) ON DELETE SET NULL,
  source_key text NOT NULL,
  status text NOT NULL DEFAULT 'scheduled',
  trigger_kind text NOT NULL DEFAULT 'schedule',
  attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  total integer NOT NULL DEFAULT 0,
  inserted integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  matched_existing integer NOT NULL DEFAULT 0,
  protected_official integer NOT NULL DEFAULT 0,
  public_sources integer NOT NULL DEFAULT 0,
  private_sources integer NOT NULL DEFAULT 0,
  error text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'source_sync_audits_status_check') THEN
    ALTER TABLE source_sync_audits
      ADD CONSTRAINT source_sync_audits_status_check
      CHECK (status IN ('scheduled', 'running', 'completed', 'partial', 'failed', 'cancelled')) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS source_sync_audits_source_finished_idx
  ON source_sync_audits (source_key, finished_at);
CREATE INDEX IF NOT EXISTS source_sync_audits_status_idx
  ON source_sync_audits (status);

COMMIT;
