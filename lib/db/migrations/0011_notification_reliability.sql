BEGIN;

ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'en';

ALTER TABLE notification_deliveries
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

CREATE INDEX IF NOT EXISTS notification_deliveries_pending_due_idx
  ON notification_deliveries(status, next_attempt_at, notification_id)
  WHERE status = 'pending';

ALTER TABLE notification_preferences DROP CONSTRAINT IF EXISTS notification_preferences_frequency_check;
ALTER TABLE notification_preferences
  ADD CONSTRAINT notification_preferences_frequency_check
  CHECK (frequency IN ('immediate', 'daily', 'weekly'));

ALTER TABLE notification_preferences DROP CONSTRAINT IF EXISTS notification_preferences_locale_check;
ALTER TABLE notification_preferences
  ADD CONSTRAINT notification_preferences_locale_check
  CHECK (locale IN ('en', 'ru', 'kk'));

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN (
    'deadline_reminder', 'deadline_changed', 'reopened', 'task_due',
    'interview_reminder', 'new_matching', 'application_status'
  ));

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_category_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_category_check
  CHECK (category IN ('deadlines', 'applications', 'tasks', 'opportunities'));

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_status_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('pending', 'delivered', 'failed'));

ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_channel_check;
ALTER TABLE notification_deliveries
  ADD CONSTRAINT notification_deliveries_channel_check
  CHECK (channel IN ('in_app', 'email'));

ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_status_check;
ALTER TABLE notification_deliveries
  ADD CONSTRAINT notification_deliveries_status_check
  CHECK (status IN ('pending', 'delivered', 'failed', 'skipped'));

COMMIT;
