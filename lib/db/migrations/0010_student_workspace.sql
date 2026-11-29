BEGIN;

ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS date_of_birth date,
  ADD COLUMN IF NOT EXISTS citizenship text,
  ADD COLUMN IF NOT EXISTS graduation_year integer,
  ADD COLUMN IF NOT EXISTS career_interests text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS language_proficiency jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS participation_preference text NOT NULL DEFAULT 'no_preference',
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'Asia/Almaty';

ALTER TABLE opportunities
  ADD COLUMN IF NOT EXISTS registration_open_at timestamptz,
  ADD COLUMN IF NOT EXISTS program_start_at timestamptz,
  ADD COLUMN IF NOT EXISTS program_end_at timestamptz,
  ADD COLUMN IF NOT EXISTS expected_next_cycle_at timestamptz,
  ADD COLUMN IF NOT EXISTS funding_type text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS travel_funding boolean,
  ADD COLUMN IF NOT EXISTS accommodation_funding boolean,
  ADD COLUMN IF NOT EXISTS stipend_available boolean,
  ADD COLUMN IF NOT EXISTS application_fee_amount numeric(12, 2),
  ADD COLUMN IF NOT EXISTS eligibility_model jsonb NOT NULL DEFAULT '{"evidenceIds":[]}'::jsonb,
  ADD COLUMN IF NOT EXISTS quality_status text NOT NULL DEFAULT 'unreviewed',
  ADD COLUMN IF NOT EXISTS quality_issues text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS next_verification_at timestamptz;

ALTER TABLE application_plans
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'interested',
  ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS interview_at timestamptz,
  ADD COLUMN IF NOT EXISTS result text,
  ADD COLUMN IF NOT EXISTS reminder_at timestamptz;

CREATE TABLE IF NOT EXISTS application_status_history (
  id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES application_plans(id) ON DELETE CASCADE,
  from_status text,
  to_status text NOT NULL,
  note text NOT NULL DEFAULT '',
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS application_documents (
  id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES application_plans(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  completed boolean NOT NULL DEFAULT false,
  required boolean NOT NULL DEFAULT true,
  custom boolean NOT NULL DEFAULT false,
  due_date timestamptz,
  source_evidence_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  in_app_enabled boolean NOT NULL DEFAULT true,
  email_enabled boolean NOT NULL DEFAULT false,
  frequency text NOT NULL DEFAULT 'daily',
  deadline_reminder_days integer[] NOT NULL DEFAULT ARRAY[7, 1]::integer[],
  categories text[] NOT NULL DEFAULT ARRAY['deadlines', 'applications', 'tasks', 'opportunities']::text[],
  timezone text NOT NULL DEFAULT 'Asia/Almaty',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  category text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  opportunity_id text REFERENCES opportunities(id) ON DELETE CASCADE,
  plan_id text REFERENCES application_plans(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id text PRIMARY KEY,
  notification_id text NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  provider_message_id text,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS opportunities_program_start_idx ON opportunities(program_start_at);
CREATE INDEX IF NOT EXISTS opportunities_next_verification_idx ON opportunities(next_verification_at);
CREATE INDEX IF NOT EXISTS opportunities_quality_status_idx ON opportunities(quality_status);
CREATE INDEX IF NOT EXISTS application_plans_user_status_idx ON application_plans(user_id, status);
CREATE INDEX IF NOT EXISTS application_status_history_plan_changed_idx ON application_status_history(plan_id, changed_at);
CREATE INDEX IF NOT EXISTS application_tasks_plan_status_idx ON application_tasks(plan_id, status);
CREATE INDEX IF NOT EXISTS application_tasks_due_idx ON application_tasks(due_date);
CREATE INDEX IF NOT EXISTS application_documents_plan_id_idx ON application_documents(plan_id);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_dedupe_idx ON notifications(user_id, dedupe_key);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_due_idx ON notifications(status, scheduled_for);
CREATE UNIQUE INDEX IF NOT EXISTS notification_deliveries_notification_channel_idx ON notification_deliveries(notification_id, channel);
CREATE INDEX IF NOT EXISTS notification_deliveries_status_idx ON notification_deliveries(status);

ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_kind_check;
ALTER TABLE research_jobs
  ADD CONSTRAINT research_jobs_kind_check
  CHECK (kind IN ('plan', 'source', 'maintenance', 'notification')) NOT VALID;
ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_run_kind_check;
ALTER TABLE research_jobs
  ADD CONSTRAINT research_jobs_run_kind_check
  CHECK ((run_id IS NOT NULL AND kind IN ('plan', 'source')) OR (run_id IS NULL AND kind IN ('maintenance', 'notification'))) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_active_notification_idx
  ON research_jobs(source_key)
  WHERE run_id IS NULL AND kind = 'notification' AND status IN ('queued', 'processing');

COMMIT;
