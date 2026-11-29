-- TED structured notices require this page kind; all existing values remain valid.
BEGIN;

ALTER TABLE source_documents DROP CONSTRAINT IF EXISTS source_documents_page_kind_check;

ALTER TABLE source_documents
  ADD CONSTRAINT source_documents_page_kind_check
  CHECK (page_kind IS NULL OR page_kind IN (
    'program_page', 'procurement_notice', 'application_portal', 'official_pdf', 'faq',
    'news', 'blog', 'social_post', 'directory'
  )) NOT VALID;

COMMIT;
