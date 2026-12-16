BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 2 · a verified part carries the provider document id (ADR-0005: the document id and the size pinned in PostgreSQL are what
-- every read checks). recordVerification writes the id the provider returned and refuses a receipt with another one. NOT VALID:
-- rows verified before this migration are not checked (a verified part is never updated again); every new VERIFIED row is.
ALTER TABLE catalog_operation_parts ADD CONSTRAINT catalog_operation_parts_verified_document_check
  CHECK (dispatch_state <> 'VERIFIED' OR provider_document_id IS NOT NULL) NOT VALID;

COMMIT;
