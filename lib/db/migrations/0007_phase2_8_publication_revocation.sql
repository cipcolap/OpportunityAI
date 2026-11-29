-- MVP P0.3 §1: audited publication revocation.
--
-- Justification: a revocation must be its own audit record, with a reason, an
-- initiator and a time, and it must be queryable as such. The 0003 vocabulary
-- for source_events.event_type has no type that means "this publication was
-- taken back down", and none of its ten types can be reinterpreted as one
-- without overloading an existing meaning. This migration only widens that CHECK
-- list by two values; it changes no column, no data, no index and no other
-- constraint, so every existing row still satisfies it.
--
-- Applied here only to the verified disposable test database. Applying it to any
-- other database is an operator action. The application code detects whether the
-- widened vocabulary is present and, where it is not, records the same audit
-- payload on a `visibility_changed` event instead of losing the revocation.

BEGIN;

ALTER TABLE source_events DROP CONSTRAINT IF EXISTS source_events_type_check;

ALTER TABLE source_events
  ADD CONSTRAINT source_events_type_check
  CHECK (event_type IN (
    'discovered', 'retrieved', 'role_assigned', 'visibility_changed',
    'content_changed', 'unavailable', 'recovered', 'reverified',
    'claim_superseded', 'independence_updated',
    'publication_revoked', 'publication_reapproved'
  )) NOT VALID;

COMMIT;
