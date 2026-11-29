-- Phase 2.6 provenance foundation migration (additive only).
--
-- Scope (day one per D6 / PHASE_2_4 section 12.2):
--   1. Immutable source document versions.
--   2. Append-only candidate discoveries.
--   3. Append-only source events.
--   4. Immutable fact claims (reconciliation tables are deliberately absent).
--   5. Opportunity identity decisions.
--   6. Nullable/defaulted compatibility columns on existing entities.
--
-- Safety:
--   * Additive only: no DROP, TRUNCATE, or DELETE.
--   * No existing primary key, foreign key, cascade, or unique constraint changes.
--   * Every new column on a populated table is nullable or has a non-volatile default.
--   * CHECK constraints on existing tables are added NOT VALID so legacy rows are
--     not scanned or rejected during the migration.
--   * Apply to the disposable test database first; never to production without
--     explicit approval. This file is intentionally not executed by the repo.
--
-- Rollback is intentionally not shipped as a destructive SQL file: this
-- migration must only ever be exercised on a disposable database, where the
-- verification checklist in docs/PHASE_2_6_REPORT.md is sufficient.

BEGIN;

CREATE TABLE IF NOT EXISTS source_documents (
  id text PRIMARY KEY,
  canonical_url text NOT NULL,
  content_hash text NOT NULL,
  content_fingerprint text,
  copy_cluster_id text,
  title text NOT NULL,
  domain text NOT NULL,
  page_kind text,
  published_at timestamptz,
  retrieved_at timestamptz NOT NULL,
  http_status integer,
  content_type text,
  content_length integer,
  text_excerpt text,
  extraction_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_documents_page_kind_check CHECK (
    page_kind IS NULL OR page_kind IN (
      'program_page', 'application_portal', 'official_pdf', 'faq',
      'news', 'blog', 'social_post', 'directory'
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS source_documents_url_hash_idx
  ON source_documents (canonical_url, content_hash);
CREATE INDEX IF NOT EXISTS source_documents_url_retrieved_idx
  ON source_documents (canonical_url, retrieved_at);
CREATE INDEX IF NOT EXISTS source_documents_content_hash_idx
  ON source_documents (content_hash);
CREATE INDEX IF NOT EXISTS source_documents_fingerprint_idx
  ON source_documents (content_fingerprint);
CREATE INDEX IF NOT EXISTS source_documents_copy_cluster_idx
  ON source_documents (copy_cluster_id);
CREATE INDEX IF NOT EXISTS source_documents_domain_retrieved_idx
  ON source_documents (domain, retrieved_at);

CREATE TABLE IF NOT EXISTS candidate_discoveries (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  candidate_id text REFERENCES research_candidates(id) ON DELETE SET NULL,
  source_key text NOT NULL,
  query text,
  discovery_url text NOT NULL,
  canonical_url text NOT NULL,
  rank integer,
  snippet text,
  observed_at timestamptz NOT NULL,
  raw_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS candidate_discoveries_run_source_url_query_idx
  ON candidate_discoveries (run_id, source_key, canonical_url, coalesce(query, ''));
CREATE INDEX IF NOT EXISTS candidate_discoveries_run_source_idx
  ON candidate_discoveries (run_id, source_key);
CREATE INDEX IF NOT EXISTS candidate_discoveries_candidate_idx
  ON candidate_discoveries (candidate_id);
CREATE INDEX IF NOT EXISTS candidate_discoveries_canonical_idx
  ON candidate_discoveries (canonical_url);
CREATE INDEX IF NOT EXISTS candidate_discoveries_observed_idx
  ON candidate_discoveries (observed_at);

CREATE TABLE IF NOT EXISTS fact_claims (
  id text PRIMARY KEY,
  opportunity_id text NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  source_id text NOT NULL REFERENCES opportunity_sources(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES source_documents(id) ON DELETE RESTRICT,
  fact_key text NOT NULL,
  original_value text,
  value_text text,
  value_json jsonb,
  normalized_value text,
  value_hash text GENERATED ALWAYS AS (md5(coalesce(normalized_value, ''))) STORED,
  unit text,
  currency text,
  quote text,
  locator jsonb,
  confidence numeric(4, 3) NOT NULL,
  claim_status text NOT NULL,
  extraction_method text NOT NULL,
  extractor_version text NOT NULL,
  extraction_model text,
  observed_at timestamptz NOT NULL,
  extracted_at timestamptz NOT NULL,
  last_confirmed_at timestamptz NOT NULL,
  superseded_at timestamptz,
  superseded_by_claim_id text REFERENCES fact_claims(id) ON DELETE SET NULL,
  rejected_at timestamptz,
  rejected_by text,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fact_claims_status_check CHECK (
    claim_status IN ('stated', 'derived', 'ambiguous', 'rejected')
  ),
  CONSTRAINT fact_claims_confidence_check CHECK (confidence >= 0 AND confidence <= 1),
  CONSTRAINT fact_claims_evidence_check CHECK (
    quote IS NOT NULL OR locator IS NOT NULL OR extraction_method = 'legacy_backfill'
  ),
  CONSTRAINT fact_claims_method_check CHECK (
    extraction_method IN (
      'structured_data', 'deterministic_rule', 'model_assisted', 'manual', 'legacy_backfill'
    )
  ),
  CONSTRAINT fact_claims_rejected_check CHECK (rejected_at IS NULL OR claim_status = 'rejected'),
  CONSTRAINT fact_claims_superseded_check CHECK (
    superseded_at IS NULL OR superseded_by_claim_id IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS fact_claims_document_source_fact_value_idx
  ON fact_claims (document_id, source_id, fact_key, value_hash)
  WHERE claim_status NOT IN ('rejected', 'ambiguous');
CREATE INDEX IF NOT EXISTS fact_claims_opportunity_fact_observed_idx
  ON fact_claims (opportunity_id, fact_key, observed_at);
CREATE INDEX IF NOT EXISTS fact_claims_source_fact_idx
  ON fact_claims (source_id, fact_key);
CREATE INDEX IF NOT EXISTS fact_claims_document_idx
  ON fact_claims (document_id);
CREATE INDEX IF NOT EXISTS fact_claims_superseded_idx
  ON fact_claims (superseded_at);
CREATE INDEX IF NOT EXISTS fact_claims_status_idx
  ON fact_claims (claim_status);
CREATE INDEX IF NOT EXISTS fact_claims_value_hash_idx
  ON fact_claims (value_hash);

CREATE TABLE IF NOT EXISTS source_events (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES opportunity_sources(id) ON DELETE CASCADE,
  document_id text REFERENCES source_documents(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  role_before text,
  role_after text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS source_events_source_occurred_idx
  ON source_events (source_id, occurred_at);
CREATE INDEX IF NOT EXISTS source_events_type_occurred_idx
  ON source_events (event_type, occurred_at);

CREATE TABLE IF NOT EXISTS opportunity_identity_decisions (
  id text PRIMARY KEY,
  run_id text REFERENCES agent_runs(id) ON DELETE SET NULL,
  candidate_id text REFERENCES research_candidates(id) ON DELETE SET NULL,
  source_key text,
  discovery_url text,
  canonical_url text NOT NULL,
  matched_opportunity_id text REFERENCES opportunities(id) ON DELETE SET NULL,
  created_opportunity_id text REFERENCES opportunities(id) ON DELETE SET NULL,
  decision text NOT NULL,
  signals jsonb NOT NULL DEFAULT '{}'::jsonb,
  normalized_title text,
  normalized_organizer text,
  decided_by text NOT NULL,
  policy_version text NOT NULL,
  decided_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS opportunity_identity_decisions_created_idx
  ON opportunity_identity_decisions (created_opportunity_id);
CREATE INDEX IF NOT EXISTS opportunity_identity_decisions_matched_idx
  ON opportunity_identity_decisions (matched_opportunity_id);
CREATE INDEX IF NOT EXISTS opportunity_identity_decisions_canonical_idx
  ON opportunity_identity_decisions (canonical_url);
CREATE INDEX IF NOT EXISTS opportunity_identity_decisions_decided_idx
  ON opportunity_identity_decisions (decided_at);

ALTER TABLE opportunities
  ADD COLUMN IF NOT EXISTS provenance_status text NOT NULL DEFAULT 'discovery_only',
  ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;

ALTER TABLE opportunity_sources
  ADD COLUMN IF NOT EXISTS document_id text REFERENCES source_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS authority text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS authority_reason text,
  ADD COLUMN IF NOT EXISTS independence_group text,
  ADD COLUMN IF NOT EXISTS independence_status text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS independence_basis text,
  ADD COLUMN IF NOT EXISTS reuse_policy text NOT NULL DEFAULT 'quote_only',
  ADD COLUMN IF NOT EXISTS first_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS unavailable_at timestamptz,
  ADD COLUMN IF NOT EXISTS unavailable_reason text,
  ADD COLUMN IF NOT EXISTS role_reason text,
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'run_private';

CREATE INDEX IF NOT EXISTS opportunity_sources_opportunity_visibility_idx
  ON opportunity_sources (opportunity_id, visibility);
CREATE INDEX IF NOT EXISTS opportunity_sources_document_id_idx
  ON opportunity_sources (document_id);

ALTER TABLE evidence_records
  ADD COLUMN IF NOT EXISTS document_id text REFERENCES source_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS fact_claim_id text REFERENCES fact_claims(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS evidence_records_fact_claim_id_idx
  ON evidence_records (fact_claim_id);

ALTER TABLE research_candidates
  ADD COLUMN IF NOT EXISTS document_id text REFERENCES source_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS extraction_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS last_processed_at timestamptz;

CREATE INDEX IF NOT EXISTS research_candidates_document_id_idx
  ON research_candidates (document_id);

ALTER TABLE research_run_opportunities
  ADD COLUMN IF NOT EXISTS candidate_id text REFERENCES research_candidates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discovery_id text REFERENCES candidate_discoveries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS document_id text REFERENCES source_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_key text;

CREATE INDEX IF NOT EXISTS research_run_opportunities_candidate_id_idx
  ON research_run_opportunities (candidate_id);
CREATE INDEX IF NOT EXISTS research_run_opportunities_discovery_id_idx
  ON research_run_opportunities (discovery_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_role_check') THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_role_check
      CHECK (source_role IN ('discovery', 'official', 'secondary', 'corroborating')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_authority_check') THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_authority_check
      CHECK (authority IN (
        'official_primary', 'official_secondary', 'third_party_structured',
        'third_party_unverified', 'unknown'
      )) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_independence_check') THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_independence_check
      CHECK (independence_status IN ('independent', 'mirror', 'syndicated_copy', 'unknown')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_reuse_check') THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_reuse_check
      CHECK (reuse_policy IN ('link_only', 'quote_only', 'excerpt')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opportunity_sources_visibility_check') THEN
    ALTER TABLE opportunity_sources
      ADD CONSTRAINT opportunity_sources_visibility_check
      CHECK (visibility IN ('public', 'run_private')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'source_events_type_check') THEN
    ALTER TABLE source_events
      ADD CONSTRAINT source_events_type_check
      CHECK (event_type IN (
        'discovered', 'retrieved', 'role_assigned', 'visibility_changed',
        'content_changed', 'unavailable', 'recovered', 'reverified',
        'claim_superseded', 'independence_updated'
      )) NOT VALID;
  END IF;
END $$;

COMMIT;
