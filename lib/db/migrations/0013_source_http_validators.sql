-- Conditional revalidation needs the validators for the exact representation
-- already stored at each canonical URL. Content hashes alone cannot avoid a
-- full download, and validators must survive process restarts. Both columns are
-- nullable: legacy documents remain valid and make an unconditional request.
BEGIN;

ALTER TABLE source_documents
  ADD COLUMN IF NOT EXISTS etag text,
  ADD COLUMN IF NOT EXISTS last_modified text;

COMMIT;
