BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 8 · invitaciones por mes (decisiones del dueño, 19-dic). Aditiva sobre 0110 e inerte sin la rotación cargada (looks-cli sync).
--  - Una invitación cuenta en cuanto la cuenta invitada se crea y reclama el link (POST /looks/v1/me/invite): joined_at es la hora del
--    reclamo, ya no la de su «Create profile». Siguen: cuenta de menos de 14 días, una por cuenta, nunca a ti mismo (looks.js).
--  - El conteo se reinicia cada mes (mes de calendario en UTC) y los premios rotan: metas de 1, 3 y 10 invitaciones en el mes; el mes N
--    desde epoch da a cada meta la pieza tiers[meta][N % largo] (looks/catalog.json → invites). Lo ganado se queda para siempre.
--  - Cada premio se regala una vez por meta y mes (look_grant con source MILESTONE y source_ref INVITE_<meta>_<AAAA-MM>; idempotente).

-- La rotación cargada del catálogo: una fila con el mes de inicio y, por meta, sus piezas en orden (pos 0 = el mes de epoch).
CREATE TABLE look_invite_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  epoch date NOT NULL CHECK (extract(day FROM epoch) = 1)
);
CREATE TABLE look_invite_tiers (
  target integer NOT NULL CHECK (target BETWEEN 1 AND 999),
  pos integer NOT NULL CHECK (pos >= 0),
  item_id text NOT NULL REFERENCES look_items(id),
  PRIMARY KEY (target, pos),
  UNIQUE (target, item_id)
);

-- Las invitaciones de un mes se cuentan por invitador y fecha.
CREATE INDEX look_invites_inviter_joined_idx ON look_invites(inviter_id, joined_at) WHERE joined_at IS NOT NULL;
-- Lo reclamado antes de esta regla ya cuenta (en el mes de su reclamo).
UPDATE look_invites SET joined_at = claimed_at WHERE joined_at IS NULL;

-- El inicio del mes (UTC) de un instante.
CREATE FUNCTION look_month_start(p_at timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT date_trunc('month', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
$$;

-- La pieza de cada meta en el mes de p_at: tiers[meta][N % largo], N = meses desde epoch (positivo también antes de epoch).
CREATE FUNCTION look_invite_picks(p_at timestamptz) RETURNS TABLE (target integer, item_id text) LANGUAGE sql STABLE AS $$
  WITH s AS (SELECT ((extract(year FROM p_at AT TIME ZONE 'UTC') - extract(year FROM epoch)) * 12
      + extract(month FROM p_at AT TIME ZONE 'UTC') - extract(month FROM epoch))::int AS idx FROM look_invite_settings),
    l AS (SELECT t.target, count(*)::int AS len FROM look_invite_tiers t GROUP BY t.target)
  SELECT l.target, t.item_id FROM s CROSS JOIN l
    JOIN look_invite_tiers t ON t.target = l.target AND t.pos = ((s.idx % l.len) + l.len) % l.len
  ORDER BY l.target
$$;

-- Después de que una invitación cuenta (o paga): las metas de siempre del catálogo (INVITES_JOINED / INVITES_PAID, si las hay) y las
-- metas del mes en curso con la pieza de este mes. Un cerrojo por invitador ordena los reclamos simultáneos, así el conteo de cada uno
-- ve los anteriores. Sube la versión de su foto (el ETag de /me cambia con el conteo). → piezas nuevas.
CREATE OR REPLACE FUNCTION look_invite_rewards(p_inviter text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; m record; joined integer; paid integer; month_joined integer; since timestamptz; t record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('look-invites:' || p_inviter));
  UPDATE look_profiles SET version = version + 1, updated_at = now() WHERE user_id = p_inviter;
  since := look_month_start(now());
  SELECT count(*) FILTER (WHERE joined_at IS NOT NULL), count(*) FILTER (WHERE paid_at IS NOT NULL),
      count(*) FILTER (WHERE joined_at >= since) INTO joined, paid, month_joined
    FROM look_invites WHERE inviter_id = p_inviter;
  FOR m IN SELECT id FROM look_milestones WHERE state = 'ACTIVE'
    AND ((metric = 'INVITES_JOINED' AND target <= joined) OR (metric = 'INVITES_PAID' AND target <= paid)) ORDER BY sort, id LOOP
    n := n + look_reach(p_inviter, m.id);
  END LOOP;
  FOR t IN SELECT p.target, p.item_id FROM look_invite_picks(now()) p WHERE p.target <= month_joined ORDER BY p.target LOOP
    IF look_grant(p_inviter, t.item_id, 'MILESTONE', 'INVITE_' || t.target || '_' || to_char(since AT TIME ZONE 'UTC', 'YYYY-MM')) THEN
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

COMMIT;
