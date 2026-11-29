-- Phase 2.7 corrective backfill (Path B; idempotent; additive to data).
--
-- Why this exists instead of an edit to 0003_phase2_6_provenance_backfill.sql:
--   Preflight could not prove that 0003 was never applied outside the
--   disposable test database, so the applied migration is left untouched and
--   this file corrects its behaviour for new rows and repairs the semantics it
--   wrote for legacy rows.
--
-- What it fixes:
--   1. Orphan evidence linking: exact URL, then an *unambiguous* canonical
--      equivalent, and only then a synthetic source. Ambiguous canonical
--      matches are skipped, never guessed, and never auto-merged.
--   2. A fact-key guard: legacy evidence whose field is not a supported fact key
--      creates no claim, and a claim the old backfill already created for such a
--      field is re-labelled 'rejected' with reason 'unsupported_fact_key'. The
--      row is kept, so history is not lost.
--   3. Honest legacy normalization: only 'description' keeps a stated claim with
--      a whitespace-collapsed normalized value. Every other supported field
--      becomes 'ambiguous' with a NULL normalized value, because the specialized
--      normalization was never performed.
--   4. The missing visibility event for the legacy official -> public promotion.
--
-- Safety:
--   * No DELETE, TRUNCATE, or DROP. Opportunity scalars and evidence content are
--     never modified. Existing sources, documents, and synthetic rows created by
--     the old backfill are left in place: merging them would need a separate,
--     reviewed cleanup and is explicitly out of scope.
--   * Deterministic ids identical to the 0003 backfill, so re-running and
--     already-backfilled rows collide harmlessly with ON CONFLICT DO NOTHING.
--   * Run after 0003, 0003_backfill, 0004, and 0005.

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Helpers. Prefixed legacy_* so they cannot be mistaken for application
--    code, and IMMUTABLE so they can be used inside expressions.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION legacy_canonical_url(value text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  raw text;
  without_fragment text;
  base text;
  query text;
  scheme text;
  authority text;
  path text;
  sorted_query text;
BEGIN
  IF value IS NULL OR btrim(value) = '' THEN
    RETURN NULL;
  END IF;

  raw := btrim(value);
  without_fragment := split_part(raw, '#', 1);
  base := split_part(without_fragment, '?', 1);
  query := CASE WHEN position('?' IN without_fragment) > 0
                THEN substr(without_fragment, position('?' IN without_fragment) + 1)
                ELSE '' END;

  scheme := lower(substring(base FROM '^([a-zA-Z][a-zA-Z0-9+.\-]*://)'));
  IF scheme IS NULL OR scheme NOT IN ('http://', 'https://') THEN
    -- Anything the application would not fetch is left unmatched rather than
    -- being reshaped into something that looks canonical.
    RETURN NULL;
  END IF;

  authority := lower(substring(base FROM '^[a-zA-Z][a-zA-Z0-9+.\-]*://([^/]*)'));
  path := substr(base, length(scheme) + length(authority) + 1);
  path := regexp_replace(path, '/+$', '');

  IF query <> '' THEN
    SELECT string_agg(part, '&' ORDER BY part) INTO sorted_query
    FROM unnest(string_to_array(query, '&')) AS part
    WHERE part <> ''
      AND lower(split_part(part, '=', 1)) NOT IN ('gclid', 'fbclid', 'mc_cid', 'mc_eid')
      AND lower(split_part(part, '=', 1)) NOT LIKE 'utm\_%';
    IF sorted_query IS NOT NULL AND sorted_query <> '' THEN
      path := path || '?' || sorted_query;
    END IF;
  END IF;

  RETURN scheme || authority || path;
END $$;

CREATE OR REPLACE FUNCTION legacy_fact_key_supported(value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT value IS NOT NULL AND (
    value IN (
      'description', 'deadline', 'application.url', 'official.url',
      'cost.is_free', 'cost.amount_total', 'cost.amount_per_year',
      'cost.amount_per_month', 'cost.currency',
      'eligibility.age_min', 'eligibility.age_max', 'eligibility.countries',
      'eligibility.fields', 'eligibility.languages', 'eligibility.education',
      'location.countries', 'location.city', 'location.mode',
      'organizer.name', 'organizer.website'
    )
    OR value ~ '^requirements\.[a-z0-9][a-z0-9-]{0,63}$'
  );
$$;

-- ---------------------------------------------------------------------------
-- 1. Orphan evidence: prefer an existing source over a synthetic one.
-- ---------------------------------------------------------------------------

UPDATE evidence_records e
SET source_id = s.id
FROM opportunity_sources s
WHERE e.source_id IS NULL
  AND s.opportunity_id = e.opportunity_id
  AND s.url = e.source_url
  AND (SELECT count(*) FROM opportunity_sources m
       WHERE m.opportunity_id = e.opportunity_id AND m.url = e.source_url) = 1;

-- Canonical equivalent of the exact URL. Linked only when exactly one source in
-- the opportunity matches: two matches is an ambiguity and must not be guessed.
WITH candidates AS (
  SELECT e.id AS evidence_id,
         s.id AS source_id,
         count(*) OVER (PARTITION BY e.id) AS matches
  FROM evidence_records e
  JOIN opportunity_sources s ON s.opportunity_id = e.opportunity_id
  WHERE e.source_id IS NULL
    AND legacy_canonical_url(e.source_url) IS NOT NULL
    AND legacy_canonical_url(s.url) = legacy_canonical_url(e.source_url)
    AND s.url <> e.source_url
)
UPDATE evidence_records e
SET source_id = c.source_id
FROM candidates c
WHERE e.id = c.evidence_id
  AND c.matches = 1
  AND e.source_id IS NULL;

-- Only when neither matched does the evidence row get its own synthetic source.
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
    SELECT 1 FROM opportunity_sources s
    WHERE s.opportunity_id = e.opportunity_id AND s.url = e.source_url
  )
  AND NOT EXISTS (
    SELECT 1 FROM opportunity_sources s
    WHERE s.opportunity_id = e.opportunity_id
      AND legacy_canonical_url(s.url) IS NOT NULL
      AND legacy_canonical_url(s.url) = legacy_canonical_url(e.source_url)
  )
ON CONFLICT DO NOTHING;

UPDATE evidence_records e
SET source_id = md5('legacy-src:' || e.id)
WHERE e.source_id IS NULL
  AND EXISTS (
    SELECT 1 FROM opportunity_sources s WHERE s.id = md5('legacy-src:' || e.id)
  );

-- ---------------------------------------------------------------------------
-- 2. One immutable legacy document per source that still has none. Same
--    deterministic id and synthetic hash as the 0003 backfill.
-- ---------------------------------------------------------------------------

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

UPDATE opportunity_sources s
SET document_id = d.id
FROM source_documents d
WHERE s.document_id IS NULL
  AND d.canonical_url = s.url
  AND d.content_hash = 'legacy:' || md5(s.url || '|' || s.retrieved_at::text);

-- ---------------------------------------------------------------------------
-- 3. Legacy claims, now behind the fact-key guard. Claim ids are unchanged from
--    the 0003 backfill so already-created rows collide and are not duplicated.
-- ---------------------------------------------------------------------------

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
  CASE
    WHEN e.field = 'description'
         AND e.quote IS NOT NULL AND btrim(e.quote) <> ''
         AND btrim(regexp_replace(e.value, '\s+', ' ', 'g')) <> ''
      THEN btrim(regexp_replace(e.value, '\s+', ' ', 'g'))
    ELSE NULL
  END,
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
    WHEN e.field = 'description'
         AND e.quote IS NOT NULL AND btrim(e.quote) <> ''
         AND btrim(regexp_replace(e.value, '\s+', ' ', 'g')) <> ''
      THEN 'stated'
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
  AND legacy_fact_key_supported(e.field)
ORDER BY (e.quote IS NULL), e.created_at, e.id
ON CONFLICT DO NOTHING;

UPDATE evidence_records e
SET fact_claim_id = md5('legacy-claim:' || e.source_id || ':' || e.field || ':' || md5(e.value))
WHERE e.fact_claim_id IS NULL
  AND e.source_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM fact_claims c
    WHERE c.id = md5('legacy-claim:' || e.source_id || ':' || e.field || ':' || md5(e.value))
  );

-- ---------------------------------------------------------------------------
-- 4. Repair the semantics the 0003 backfill wrote: unsupported fact keys become
--    rejected history, and only description may keep a normalized value.
-- ---------------------------------------------------------------------------

WITH expected AS (
  SELECT
    c.id,
    CASE
      WHEN NOT legacy_fact_key_supported(c.fact_key) THEN 'rejected'
      WHEN c.fact_key = 'description'
           AND c.quote IS NOT NULL AND btrim(c.quote) <> ''
           AND btrim(regexp_replace(coalesce(c.value_text, c.original_value, ''), '\s+', ' ', 'g')) <> ''
        THEN 'stated'
      ELSE 'ambiguous'
    END AS status,
    CASE
      WHEN NOT legacy_fact_key_supported(c.fact_key) THEN NULL
      WHEN c.fact_key = 'description'
           AND c.quote IS NOT NULL AND btrim(c.quote) <> ''
           AND btrim(regexp_replace(coalesce(c.value_text, c.original_value, ''), '\s+', ' ', 'g')) <> ''
        THEN btrim(regexp_replace(coalesce(c.value_text, c.original_value, ''), '\s+', ' ', 'g'))
      ELSE NULL
    END AS normalized
  FROM fact_claims c
  WHERE c.extraction_method = 'legacy_backfill'
    AND c.superseded_at IS NULL
)
UPDATE fact_claims c
SET claim_status = x.status,
    normalized_value = x.normalized,
    rejected_at = CASE WHEN x.status = 'rejected' THEN coalesce(c.rejected_at, c.extracted_at) ELSE NULL END,
    rejected_by = CASE WHEN x.status = 'rejected' THEN 'migration_0006' ELSE NULL END,
    rejection_reason = CASE WHEN x.status = 'rejected' THEN 'unsupported_fact_key' ELSE NULL END,
    updated_at = now()
FROM expected x
WHERE c.id = x.id
  AND (c.claim_status <> x.status OR c.normalized_value IS DISTINCT FROM x.normalized);

-- ---------------------------------------------------------------------------
-- 5. The visibility transition the 0003 backfill performed without recording it.
-- ---------------------------------------------------------------------------

INSERT INTO source_events (
  id, source_id, document_id, event_type, role_before, role_after, details, occurred_at, created_at
)
SELECT
  md5('legacy-visibility-event:' || s.id),
  s.id,
  s.document_id,
  'visibility_changed',
  NULL,
  s.source_role,
  jsonb_build_object(
    'backfill', true,
    'visibilityBefore', 'run_private',
    'visibilityAfter', 'public',
    'reason', 'legacy_official_promotion'
  ),
  coalesce(s.last_seen_at, s.retrieved_at),
  now()
FROM opportunity_sources s
WHERE s.visibility = 'public'
  AND s.source_role = 'official'
  AND s.authority = 'unknown'
  AND s.independence_status = 'unknown'
  AND NOT EXISTS (
    SELECT 1 FROM source_events ev
    WHERE ev.source_id = s.id AND ev.event_type = 'visibility_changed'
  )
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 6. Timestamps, unchanged from the 0003 backfill and still idempotent. No
--    opportunity scalar is touched and last_confirmed_at is not invented.
-- ---------------------------------------------------------------------------

UPDATE opportunity_sources
SET
  first_seen_at = coalesce(first_seen_at, retrieved_at),
  last_seen_at = coalesce(last_seen_at, retrieved_at)
WHERE first_seen_at IS NULL OR last_seen_at IS NULL;

COMMIT;
