-- Phase 2.6 provenance backfill (idempotent; separate from DDL).
--
-- Rules:
--   * Only deterministic mappings are written. No opportunity scalar is updated
--     and last_verified_at is never set.
--   * Legacy evidence without an exact URL source receives a synthetic
--     opportunity_sources row; that is the only action that can increase the
--     source count. The report must call this out.
--   * Documents, claims, and discoveries are content-addressed or derived from
--     stable legacy IDs, so a second run inserts zero rows.
--   * Legacy rows never receive an authority or independence claim that cannot
--     be proven: authority stays 'unknown' and independence stays 'unknown'.
--   * No DELETE, TRUNCATE, or DROP.

BEGIN;

-- 1. Legacy evidence with no source link gets a deterministic source row.
INSERT INTO opportunity_sources (
  id, opportunity_id, url, title, domain, source_type, source_role,
  retrieved_at, authority, visibility, first_seen_at, last_seen_at,
  is_active, created_at, updated_at
)
SELECT
  md5('legacy-src:' || e.id),
  e.opportunity_id,
  e.source_url,
  e.source_title,
  split_part(regexp_replace(e.source_url, '^[a-z]+://', ''), '/', 1),
  e.source_type,
  'discovery',
  e.retrieved_at,
  'unknown',
  'run_private',
  e.retrieved_at,
  e.retrieved_at,
  true,
  now(),
  now()
FROM evidence_records e
WHERE e.source_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM opportunity_sources s
    WHERE s.opportunity_id = e.opportunity_id
      AND s.url = e.source_url
  )
ON CONFLICT DO NOTHING;

-- 2. Link legacy evidence to the deterministic synthetic source when present.
UPDATE evidence_records e
SET source_id = s.id
FROM opportunity_sources s
WHERE e.source_id IS NULL
  AND s.opportunity_id = e.opportunity_id
  AND s.url = e.source_url;

-- 3. One immutable legacy document per source that has none.
--    The content hash is synthetic and clearly marked; published_at and
--    fingerprint stay null because the legacy data does not contain them.
INSERT INTO source_documents (
  id, canonical_url, content_hash, title, domain, retrieved_at,
  text_excerpt, extraction_version, created_at, updated_at
)
SELECT
  md5('legacy-doc:' || s.id),
  s.url,
  'legacy:' || md5(s.url || '|' || s.retrieved_at::text),
  s.title,
  coalesce(nullif(s.domain, ''), split_part(regexp_replace(s.url, '^[a-z]+://', ''), '/', 1)),
  s.retrieved_at,
  (
    SELECT left(e.quote, 2000)
    FROM evidence_records e
    WHERE e.source_id = s.id
      AND e.quote IS NOT NULL
    ORDER BY e.created_at, e.id
    LIMIT 1
  ),
  'legacy_backfill',
  now(),
  now()
FROM opportunity_sources s
WHERE s.document_id IS NULL
ON CONFLICT DO NOTHING;

-- 4. Attach the document that matches the deterministic legacy hash.
UPDATE opportunity_sources s
SET document_id = d.id
FROM source_documents d
WHERE s.document_id IS NULL
  AND d.canonical_url = s.url
  AND d.content_hash = 'legacy:' || md5(s.url || '|' || s.retrieved_at::text);

-- 5. One claim per distinct (source, field, value). Duplicate legacy evidence
--    rows share a claim, which is why the ID is value-addressed rather than
--    evidence-addressed. A quoted row is preferred over an unquoted duplicate.
INSERT INTO fact_claims (
  id, opportunity_id, source_id, document_id, fact_key,
  original_value, value_text, normalized_value, quote, locator,
  confidence, claim_status, extraction_method, extractor_version,
  observed_at, extracted_at, last_confirmed_at, created_at, updated_at
)
SELECT
  md5('legacy-claim:' || e.source_id || ':' || e.field || ':' || md5(e.value)),
  e.opportunity_id,
  e.source_id,
  s.document_id,
  e.field,
  e.value,
  e.value,
  btrim(regexp_replace(e.value, '\s+', ' ', 'g')),
  e.quote,
  jsonb_build_object(
    'heading', NULL,
    'paragraph', NULL,
    'charStart', NULL,
    'charEnd', NULL,
    'selector', 'legacy_evidence'
  ),
  e.confidence,
  CASE
    WHEN e.quote IS NOT NULL AND btrim(e.quote) <> '' THEN 'stated'
    ELSE 'ambiguous'
  END,
  'legacy_backfill',
  'legacy_backfill',
  e.retrieved_at,
  e.retrieved_at,
  e.retrieved_at,
  now(),
  now()
FROM evidence_records e
JOIN opportunity_sources s ON s.id = e.source_id
WHERE e.source_id IS NOT NULL
  AND s.document_id IS NOT NULL
ORDER BY (e.quote IS NULL), e.created_at, e.id
ON CONFLICT DO NOTHING;

-- 6. Anchor every legacy evidence row to its claim when the claim exists.
UPDATE evidence_records e
SET fact_claim_id = md5('legacy-claim:' || e.source_id || ':' || e.field || ':' || md5(e.value))
WHERE e.fact_claim_id IS NULL
  AND e.source_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM fact_claims c
    WHERE c.id = md5('legacy-claim:' || e.source_id || ':' || e.field || ':' || md5(e.value))
  );

-- 7. One discovery per legacy candidate; the candidate's source_key is the
--    first provider and remains meaningful as history.
INSERT INTO candidate_discoveries (
  id, run_id, candidate_id, source_key, query, discovery_url, canonical_url,
  rank, snippet, observed_at, raw_metadata, created_at
)
SELECT
  md5('legacy-discovery:' || c.id),
  c.run_id,
  c.id,
  c.source_key,
  NULL,
  c.discovery_url,
  c.canonical_url,
  NULL,
  c.snippet,
  c.discovered_at,
  c.raw_metadata,
  now()
FROM research_candidates c
WHERE NOT EXISTS (
  SELECT 1 FROM candidate_discoveries d WHERE d.candidate_id = c.id
)
ON CONFLICT DO NOTHING;

-- 8. One created_new identity decision for every opportunity without one.
--    Normalized title/organizer are deliberately null: the SQL migration cannot
--    reproduce the application's Unicode normalization deterministically.
INSERT INTO opportunity_identity_decisions (
  id, run_id, candidate_id, source_key, discovery_url, canonical_url,
  matched_opportunity_id, created_opportunity_id, decision, signals,
  normalized_title, normalized_organizer, decided_by, policy_version, decided_at
)
SELECT
  md5('legacy-decision:' || o.id),
  NULL,
  NULL,
  NULL,
  o.official_url,
  o.official_url,
  NULL,
  o.id,
  'created_new',
  jsonb_build_object(
    'backfill', true,
    'officialUrl', o.official_url,
    'organizerName', o.organizer_name
  ),
  NULL,
  NULL,
  'rule',
  'legacy_backfill',
  o.created_at
FROM opportunities o
WHERE NOT EXISTS (
  SELECT 1
  FROM opportunity_identity_decisions d
  WHERE d.created_opportunity_id = o.id
)
ON CONFLICT DO NOTHING;

-- 9. Timestamps and the one visibility rule the legacy data can prove:
--    a legacy official role is public; everything else stays run_private until
--    an explicit authority/visibility transition records otherwise.
UPDATE opportunity_sources
SET
  first_seen_at = coalesce(first_seen_at, retrieved_at),
  last_seen_at = coalesce(last_seen_at, retrieved_at),
  visibility = CASE
    WHEN visibility = 'run_private' AND source_role = 'official' THEN 'public'
    ELSE visibility
  END
WHERE first_seen_at IS NULL
  OR last_seen_at IS NULL
  OR (visibility = 'run_private' AND source_role = 'official');

COMMIT;
