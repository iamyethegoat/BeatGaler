BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 6 (ADR 0009, decisión del propietario 2026-12-19): estrellas personales. Cada persona puntúa un beat para sí misma y solo ella ve su
-- puntuación. Esta tabla guarda la de un colaborador sobre un beat que un amigo le comparte por un permiso Cowork: nunca toca
-- catalog_beats (ni la puntuación del dueño, ni su versión, ni su historial o auditoría) y el dueño nunca la lee. Las de mis propios beats
-- siguen en catalog_beats.rating, como siempre.
--  - Clave (persona, dueño, generación, beat): una fila por persona y beat, la llegue por el permiso que llegue. grant_id dice por qué
--    permiso se puso por última vez (solo informativo: las lecturas siempre exigen un permiso ACTIVE que cubra el beat ahora).
--  - 0 no se guarda: quitar las estrellas borra la fila.
--  - Limpieza: al cerrarse un permiso (cualquier motivo: dejar, revocar, fin de amistad, purga, restore) se borran las de esa persona sobre
--    los beats de ese dueño si ya no le queda ningún otro permiso ACTIVE de ese dueño; la purga de un beat borra las de todos sobre él
--    (purge.js). Un beat que sale de la carpeta conserva la fila, invisible hasta que vuelva a estar en un permiso.
CREATE TABLE catalog_personal_ratings (
  viewer_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  owner_id text NOT NULL, generation_id text NOT NULL, beat_id text NOT NULL,
  grant_id uuid NOT NULL REFERENCES catalog_cowork(grant_id) ON DELETE RESTRICT,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 255),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (viewer_id, owner_id, generation_id, beat_id),
  CHECK (viewer_id <> owner_id),
  FOREIGN KEY (owner_id, generation_id, beat_id) REFERENCES catalog_beats(user_id, generation_id, beat_id) ON DELETE RESTRICT
);
CREATE INDEX catalog_personal_ratings_beat ON catalog_personal_ratings(owner_id, generation_id, beat_id);
CREATE INDEX catalog_personal_ratings_grant ON catalog_personal_ratings(grant_id);

CREATE FUNCTION catalog_personal_ratings_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.guest_id IS NOT NULL AND NOT EXISTS (SELECT FROM catalog_cowork c WHERE c.user_id=NEW.user_id AND c.guest_id=NEW.guest_id
      AND c.state='ACTIVE' AND c.grant_id<>NEW.grant_id) THEN
    DELETE FROM catalog_personal_ratings WHERE viewer_id=NEW.guest_id AND owner_id=NEW.user_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER cowork_personal_ratings AFTER UPDATE OF state ON catalog_cowork FOR EACH ROW
  WHEN (OLD.state='ACTIVE' AND NEW.state='CLOSED') EXECUTE FUNCTION catalog_personal_ratings_release();
COMMIT;
