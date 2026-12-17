BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 4 · profile photo. Additive. The same path as the MAIN (0041 + the key columns of 0052) for one object per profile: the browser
-- encrypts the photo (BGE1, WebP 512x512, at most 1 MiB in clear) and sends it to a drawer; the Cloud only keeps the send identity,
-- the message and the wrapped key. STAGED (identity persisted before the send, C7.8) -> PUBLISHED (one per account) -> SUPERSEDED when
-- the next one is published. FAILED: abandoned or rejected, never visible. Nothing is deleted in the provider.
CREATE TABLE catalog_profile_images (
  user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  image_id text NOT NULL CHECK (image_id ~ '^pi-[0-9a-f-]{36}$'),
  status text NOT NULL DEFAULT 'STAGED' CHECK (status IN ('STAGED', 'PUBLISHED', 'SUPERSEDED', 'FAILED')),
  random_id text NOT NULL CHECK (random_id ~ '^-?[0-9]{1,20}$'),
  bot_id text NOT NULL,
  chat_id text NOT NULL,
  message_id bigint CHECK (message_id > 0),
  document_id text,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0), -- encrypted
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'), -- encrypted
  plain_size bigint NOT NULL CHECK (plain_size > 0 AND plain_size <= 1048576),
  key_id uuid NOT NULL UNIQUE,
  scheme text NOT NULL CHECK (scheme IN ('BGE1')),
  wrapped_key text NOT NULL CHECK (octet_length(wrapped_key) <= 1024),
  kek_version integer NOT NULL CHECK (kek_version > 0),
  last_error text CHECK (char_length(last_error) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  superseded_at timestamptz,
  PRIMARY KEY (user_id, image_id),
  UNIQUE (bot_id, random_id),
  CHECK (size_bytes = catalog_bge1_cipher_size(plain_size)),
  -- FAILED may keep the message_id of a document that came to exist (a known orphan, never referenced).
  CHECK (status NOT IN ('PUBLISHED', 'SUPERSEDED') OR message_id IS NOT NULL),
  CHECK (status <> 'STAGED' OR message_id IS NULL),
  CHECK ((status IN ('PUBLISHED', 'SUPERSEDED')) = (published_at IS NOT NULL)),
  CHECK ((status = 'SUPERSEDED') = (superseded_at IS NOT NULL))
);
-- One photo in use and one upload in progress per account.
CREATE UNIQUE INDEX catalog_profile_images_published_idx ON catalog_profile_images(user_id) WHERE status = 'PUBLISHED';
CREATE UNIQUE INDEX catalog_profile_images_staged_idx ON catalog_profile_images(user_id) WHERE status = 'STAGED';

COMMIT;
