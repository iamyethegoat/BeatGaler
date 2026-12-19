BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 8 · fase 1 (DISENO-OLA8 §§3-6, §14.2): la foto de perfil por capas. Aditiva e inerte: sin piezas en look_items nadie recibe nada,
-- y sin BEATGALER_LOOKS_ENABLED /looks/v1 responde 404. Las piezas y la paleta son DATOS (looks/catalog.json, cargados con
-- operator/looks-cli.js sync), no esquema: cambiar la paleta no necesita otra migración.
--  - Nunca una foto real: cada capa es un color, un degradado o un SVG de BeatGaler sobre la silueta (marco 1024).
--  - Al crear tu perfil («Create profile», decisión del dueño 19-dic, después de registrarte): un fondo y un color de silueta totalmente al
--    azar entre los 48 tonos (los 16 colores del dueño, oscuros, suyos y claros), y las piezas de bienvenida (el Beta Hat hasta el fin de
--    V2), puestas. Hasta entonces la cuenta no tiene foto (la Web dibuja el icono de usuario) y su colección puede ir llenándose. Nada se elige libremente: lo demás se regala (metas, códigos, regalos, temporadas).
--  - Una pieza puesta tiene que ser tuya (FK a look_user_items) y de su lugar (FK a look_items(id, slot)).

-- Las 6 pestañas aprobadas (19-dic) y los lugares de cada una; `draw` es el orden de dibujo, de atrás hacia adelante.
CREATE TABLE look_slots (
  slot text PRIMARY KEY CHECK (slot ~ '^[A-Z]{2,16}$'),
  layer text NOT NULL CHECK (layer IN ('BACKGROUND', 'SILHOUETTE', 'HEAD', 'HAT', 'ACCESSORY', 'EXTRA')),
  draw smallint NOT NULL UNIQUE CHECK (draw BETWEEN 1 AND 99),
  required boolean NOT NULL
);
INSERT INTO look_slots(slot, layer, draw, required) VALUES
  ('BACKGROUND', 'BACKGROUND', 10, true),
  ('SILHOUETTE', 'SILHOUETTE', 20, true),
  ('HEAD', 'HEAD', 30, false),
  ('NECK', 'ACCESSORY', 40, false),
  ('EYES', 'ACCESSORY', 50, false),
  ('HAT', 'HAT', 60, false),
  ('EARS', 'ACCESSORY', 70, false),
  ('STICKER', 'EXTRA', 80, false),
  ('BORDER', 'EXTRA', 90, false),
  ('TILT', 'EXTRA', 95, false);

-- El catálogo de piezas. asset_json: {kind:'COLOR',color} | {kind:'GRADIENT',angle,stops} | {kind:'SVG',src} | {kind:'IMAGE',src} |
-- {kind:'TILT',degrees}; un fondo puede traer front (la parte que pasa por delante de la cabeza). tone: el tono de la paleta (p. ej.
-- 'rosa-claro'), el mismo en su fondo y su silueta: la cuenta guarda el id de la pieza, nunca el color, así que cambiar un tono o la
-- fórmula (looks/catalog.json + sync) cambia todas las fotos que lo usan. starter: entra en el sorteo al crear la cuenta. welcome: se regala y se pone al crearla
-- (Beta Hat hasta el fin de V2). RETIRED: ya no se regala ni se sortea; quien la tiene la conserva.
CREATE TABLE look_items (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
  slot text NOT NULL REFERENCES look_slots(slot),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  asset_json text NOT NULL CHECK (octet_length(asset_json) BETWEEN 2 AND 2048),
  tone text CHECK (tone ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
  starter boolean NOT NULL DEFAULT false,
  welcome boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'RETIRED')),
  sort integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, slot),
  CHECK (NOT starter OR slot IN ('BACKGROUND', 'SILHOUETTE')),
  CHECK (NOT (starter AND welcome))
);

-- Metas: al cumplirse, sus piezas se regalan (la primera: subir el primer beat → audífonos claros y oscuros).
CREATE TABLE look_milestones (
  id text PRIMARY KEY CHECK (id ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  metric text NOT NULL CHECK (metric IN ('BEATS_UPLOADED', 'INVITES_JOINED', 'INVITES_PAID')),
  target integer NOT NULL CHECK (target > 0),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'RETIRED')),
  sort integer NOT NULL DEFAULT 0
);
CREATE TABLE look_milestone_items (
  milestone_id text NOT NULL REFERENCES look_milestones(id) ON DELETE CASCADE,
  item_id text NOT NULL REFERENCES look_items(id),
  PRIMARY KEY (milestone_id, item_id)
);

-- La colección de cada cuenta. seen_at NULL: pieza nueva que la cuenta aún no vio (el punto en su foto).
CREATE TABLE look_user_items (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id text NOT NULL REFERENCES look_items(id),
  source text NOT NULL CHECK (source IN ('STARTER', 'WELCOME', 'MILESTONE', 'GIFT', 'CODE', 'SEASON')),
  source_ref text CHECK (char_length(source_ref) BETWEEN 1 AND 128),
  granted_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX look_user_items_item_idx ON look_user_items(item_id);

-- Aviso en el Inbox cuando el dueño de BeatGaler te regala una pieza (regalo directo; las metas y los códigos no avisan, se ven en la foto).
INSERT INTO social_notification_kinds(kind, retention_days, grouped, introduced_in) VALUES ('LOOK_GIFT', 90, false, '0110');

-- La foto de cada cuenta: version es su ETag (sube con cada cambio de lo puesto o de la colección).
-- finished_at: terminó la ventana de «Create profile» (dueño, 19-dic: la ventana no se cierra, pero todo se guarda en cuanto pasa; si se
-- va a medias, al volver retoma donde se quedó con la misma foto y el mismo Beta Hat, sin volver a sortear).
CREATE TABLE look_profiles (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE look_profile_slots (
  user_id text NOT NULL REFERENCES look_profiles(user_id) ON DELETE CASCADE,
  slot text NOT NULL REFERENCES look_slots(slot),
  item_id text NOT NULL,
  PRIMARY KEY (user_id, slot),
  FOREIGN KEY (item_id, slot) REFERENCES look_items(id, slot),
  FOREIGN KEY (user_id, item_id) REFERENCES look_user_items(user_id, item_id) ON DELETE CASCADE
);

-- A lo sumo 2 accesorios puestos a la vez (uno por zona ya lo da la clave). El fondo y la silueta no se quitan (lo comprueba el servicio).
CREATE FUNCTION look_accessory_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM look_profile_slots p JOIN look_slots s USING (slot) WHERE p.user_id = NEW.user_id AND s.layer = 'ACCESSORY') > 2 THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: at most 2 accessories' USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER look_accessory_guard AFTER INSERT OR UPDATE ON look_profile_slots DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION look_accessory_guard();

-- Códigos del dueño: solo se guarda el hash (sha256 hex del código normalizado). uses <= max_uses; una vez por cuenta.
CREATE TABLE look_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  item_id text NOT NULL REFERENCES look_items(id),
  max_uses integer NOT NULL CHECK (max_uses > 0),
  uses integer NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at timestamptz,
  note text CHECK (char_length(note) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (uses <= max_uses)
);
CREATE TABLE look_code_redemptions (
  code_hash text NOT NULL REFERENCES look_codes(code_hash) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code_hash, user_id)
);

-- Links de invitación (decisión del dueño, 19-dic): el link es tu @ (beatgaler.com/i/<@>, el handle de catalog_public_profiles), pero la
-- invitación se guarda por id de cuenta: si cambias tu @, lo ya contado sigue siendo tuyo y el link viejo deja de servir (así nadie que
-- tome después ese @ se queda con tus invitaciones). Quien entra con tu link y crea su perfil cuenta (INVITES_JOINED), y si después paga
-- un plan, también INVITES_PAID. Una invitación por cuenta invitada, nunca a sí mismo, y solo una cuenta nueva (creada hace menos de 14
-- días y sin perfil todavía) puede reclamarla: así no se invita a cuentas que ya existían.
CREATE TABLE look_invites (
  invitee_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  inviter_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  joined_at timestamptz, -- creó su perfil: cuenta
  paid_at timestamptz,   -- pagó un plan: cuenta otra vez
  CHECK (invitee_id <> inviter_id),
  CHECK (paid_at IS NULL OR joined_at IS NOT NULL)
);
CREATE INDEX look_invites_inviter_idx ON look_invites(inviter_id);

-- Regala una pieza ACTIVE (idempotente). → true si es nueva para la cuenta. Sube la versión de su foto si ya existe.
CREATE FUNCTION look_grant(p_user text, p_item text, p_source text, p_ref text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE added boolean;
BEGIN
  INSERT INTO look_user_items(user_id, item_id, source, source_ref)
    SELECT p_user, i.id, p_source, p_ref FROM look_items i WHERE i.id = p_item AND i.state = 'ACTIVE'
    ON CONFLICT (user_id, item_id) DO NOTHING;
  added := FOUND;
  IF added THEN UPDATE look_profiles SET version = version + 1, updated_at = now() WHERE user_id = p_user; END IF;
  RETURN added;
END $$;

-- La foto de inicio, una vez por cuenta (idempotente), cuando la persona crea su perfil (POST /looks/v1/me/start): un fondo y una silueta totalmente al azar entre los de inicio (decisión del
-- dueño, 19-dic: sin filtro de contraste; solo se vuelve a sortear la silueta si saldría del mismo tono que el fondo, que la haría
-- invisible), y las piezas de bienvenida puestas. Sin colores de inicio en el catálogo no hace nada.
-- → true si la creó ahora.
CREATE FUNCTION look_start(p_user text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE bg look_items; sil look_items; w record;
BEGIN
  IF EXISTS (SELECT 1 FROM look_profiles WHERE user_id = p_user) THEN RETURN false; END IF;
  SELECT b.* INTO bg FROM look_items b WHERE b.starter AND b.state = 'ACTIVE' AND b.slot = 'BACKGROUND'
    AND EXISTS (SELECT 1 FROM look_items s WHERE s.starter AND s.state = 'ACTIVE' AND s.slot = 'SILHOUETTE'
      AND s.tone IS DISTINCT FROM b.tone)
    ORDER BY random() LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT s.* INTO sil FROM look_items s WHERE s.starter AND s.state = 'ACTIVE' AND s.slot = 'SILHOUETTE'
    AND (s.tone IS DISTINCT FROM bg.tone OR s.tone IS NULL)
    ORDER BY random() LIMIT 1;
  INSERT INTO look_profiles(user_id) VALUES (p_user) ON CONFLICT (user_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF; -- otra transacción la creó primero
  INSERT INTO look_user_items(user_id, item_id, source) VALUES (p_user, bg.id, 'STARTER'), (p_user, sil.id, 'STARTER') ON CONFLICT DO NOTHING;
  INSERT INTO look_profile_slots(user_id, slot, item_id) VALUES (p_user, 'BACKGROUND', bg.id), (p_user, 'SILHOUETTE', sil.id);
  FOR w IN SELECT id, slot FROM look_items WHERE welcome AND state = 'ACTIVE' ORDER BY sort, id LOOP
    INSERT INTO look_user_items(user_id, item_id, source) VALUES (p_user, w.id, 'WELCOME') ON CONFLICT DO NOTHING;
    INSERT INTO look_profile_slots(user_id, slot, item_id) VALUES (p_user, w.slot, w.id) ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN true;
END $$;

-- Las metas de invitación que el invitador ya cumplió, después de que una invitación cuenta. → piezas nuevas.
CREATE FUNCTION look_invite_rewards(p_inviter text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; m record; joined integer; paid integer;
BEGIN
  SELECT count(*) FILTER (WHERE joined_at IS NOT NULL), count(*) FILTER (WHERE paid_at IS NOT NULL) INTO joined, paid
    FROM look_invites WHERE inviter_id = p_inviter;
  FOR m IN SELECT id FROM look_milestones WHERE state = 'ACTIVE'
    AND ((metric = 'INVITES_JOINED' AND target <= joined) OR (metric = 'INVITES_PAID' AND target <= paid)) ORDER BY sort, id LOOP
    n := n + look_reach(p_inviter, m.id);
  END LOOP;
  RETURN n;
END $$;

-- La cuenta invitada pagó un plan (lo llama la facturación; idempotente). → piezas nuevas para su invitador.
CREATE FUNCTION look_invite_paid(p_invitee text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE who text;
BEGIN
  UPDATE look_invites SET paid_at = now() WHERE invitee_id = p_invitee AND joined_at IS NOT NULL AND paid_at IS NULL RETURNING inviter_id INTO who;
  IF who IS NULL THEN RETURN 0; END IF;
  RETURN look_invite_rewards(who);
END $$;

-- Una meta cumplida: regala sus piezas (idempotente). → cuántas piezas nuevas. Sin la meta en el catálogo, 0.
CREATE FUNCTION look_reach(p_user text, p_milestone text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; it record;
BEGIN
  FOR it IN SELECT mi.item_id FROM look_milestone_items mi JOIN look_milestones m ON m.id = mi.milestone_id
    WHERE m.id = p_milestone AND m.state = 'ACTIVE' ORDER BY mi.item_id LOOP
    IF look_grant(p_user, it.item_id, 'MILESTONE', p_milestone) THEN n := n + 1; END IF;
  END LOOP;
  RETURN n;
END $$;

COMMIT;
