BEGIN;

ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS funding_preference text NOT NULL DEFAULT 'no_preference';

ALTER TABLE user_profiles DROP CONSTRAINT IF EXISTS user_profiles_funding_preference_check;
ALTER TABLE user_profiles
  ADD CONSTRAINT user_profiles_funding_preference_check
  CHECK (funding_preference IN (
    'no_preference', 'fully_funded', 'partially_funded', 'tuition_free', 'paid', 'funding_required'
  ));

COMMIT;
