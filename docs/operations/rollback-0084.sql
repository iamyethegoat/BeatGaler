-- Vuelta atrás de 0084, a mano: con el servidor nuevo parado y antes de arrancar el viejo. No es una migración.
-- Explicación en docs/adr/0005-cajones-cifrado-puertas.md; la prueba catalog-share-schema.integration.cjs la ejecuta.
BEGIN;
ALTER TABLE access_door_kinds DROP COLUMN grants_all_files; -- semilla de 0084: el servidor viejo no la conoce
ALTER TABLE access_door_kinds ADD COLUMN download_overrides_beat boolean NOT NULL DEFAULT false;
UPDATE access_door_kinds SET download_overrides_beat = (kind IN ('PURCHASE', 'COWORK', 'PACK'));
ALTER TABLE access_door_kinds ALTER COLUMN download_overrides_beat DROP DEFAULT;
-- Solo se devuelve la columna: sin disparadores, y sin la CHECK NOT VALID de 0060, que una puerta de antes de 0060 no cumple.
ALTER TABLE access_doors DROP CONSTRAINT access_doors_token_kek_check, DISABLE TRIGGER USER,
  ADD COLUMN rights text NOT NULL DEFAULT 'LISTEN_DOWNLOAD' CHECK (rights IN ('LISTEN', 'LISTEN_DOWNLOAD'));
UPDATE access_doors d SET rights = a.value FROM catalog_access_0084_archive a
  WHERE a.source_table = 'access_doors' AND a.owner_user_id = d.owner_user_id AND a.item_id = d.door_id;
ALTER TABLE access_doors ALTER COLUMN rights DROP DEFAULT, ENABLE TRIGGER USER,
  ADD CONSTRAINT access_doors_token_kek_check CHECK (token_hash IS NULL OR token_kek_version IS NOT NULL) NOT VALID;
ALTER TABLE catalog_beat_sharing DISABLE TRIGGER USER, ADD COLUMN downloadable boolean NOT NULL DEFAULT false;
UPDATE catalog_beat_sharing s SET downloadable = a.value::boolean FROM catalog_access_0084_archive a
  WHERE a.source_table = 'catalog_beat_sharing' AND a.owner_user_id = s.owner_user_id AND a.item_id = s.beat_id;
ALTER TABLE catalog_beat_sharing ENABLE TRIGGER USER;
-- Volver a crear (CREATE OR REPLACE) catalog_public_profile_door_guard() con el cuerpo de 0070 y catalog_saved_copy_guard() con el de 0083.
DROP TABLE catalog_access_0084_archive; -- así 0084 puede volver a aplicarse más tarde
DELETE FROM schema_migrations WHERE version = '0084';
COMMIT;
