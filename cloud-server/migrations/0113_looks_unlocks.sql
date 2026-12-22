BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 8 · desbloqueos (pendientes del dueño, 19-dic). Aditiva sobre 0110-0112.
--
-- Por qué: los audífonos (meta FIRST_BEAT) salían bloqueados a quien ya tenía beats. Las metas se regalaban solo en el instante de una
-- subida nueva (operations.js llamaba a look_reach(…, 'FIRST_BEAT') con el nombre escrito a mano) y las cuentas de antes dependían de un
-- relleno a mano (looks-cli backfill) que nunca corrió en producción. Además el avance de /me contaba subidas confirmadas
-- (catalog_transfer_operations) y el relleno contaba beats de la biblioteca: dos medidas distintas para la misma meta.
--
-- Ahora:
--  - look_metric: la ÚNICA medida de cada métrica, para el avance que ve la persona y para regalar.
--    BEATS_UPLOADED = los beats que la cuenta tiene (activos o en la papelera, en su generación activa si la tiene) o sus subidas confirmadas, lo que
--    sea mayor: una biblioteca mudada desde el índice viejo no tiene subidas registradas, pero sí sus beats.
--  - look_reach_due: regala todas las metas que la cuenta ya cumple. La llaman la subida (operations.js), /me al leerse (así ninguna
--    cuenta depende de un relleno a mano) y el relleno. Idempotente y barato cuando no hay nada que dar.
--  - Las piezas de temporada (source SEASON, previstas en 0110): una pieza por mes (looks/catalog.json → seasons, cargada con
--    looks-cli sync). La recibe quien entra a la app ese mes (UTC); se da al leer /me.
--  - announced_at: cuándo se avisó de la pieza (Inbox LOOK_UNLOCK para metas y temporadas; los regalos ya avisan con LOOK_GIFT). Lo que ya
--    había al llegar esta migración cuenta como avisado.

-- ---------- la medida de cada métrica ----------
-- Contada hasta p_cap (la meta): nunca recorre más filas de las que la meta necesita.
CREATE FUNCTION look_metric(p_user text, p_metric text, p_cap integer) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT CASE p_metric
    WHEN 'BEATS_UPLOADED' THEN greatest(
      (SELECT count(*)::int FROM (SELECT 1 FROM catalog_beats b JOIN catalog_libraries l ON l.user_id = b.user_id
        AND (l.active_generation_id IS NULL OR l.active_generation_id = b.generation_id)
        WHERE b.user_id = p_user AND b.state IN ('ACTIVE', 'TRASH') LIMIT p_cap) x),
      (SELECT count(*)::int FROM (SELECT 1 FROM catalog_transfer_operations o WHERE o.user_id = p_user AND o.kind = 'IMPORT' AND o.status = 'COMMITTED'
        LIMIT p_cap) y))
    WHEN 'INVITES_JOINED' THEN (SELECT count(*)::int FROM (SELECT 1 FROM look_invites WHERE inviter_id = p_user AND joined_at IS NOT NULL LIMIT p_cap) x)
    WHEN 'INVITES_PAID' THEN (SELECT count(*)::int FROM (SELECT 1 FROM look_invites WHERE inviter_id = p_user AND paid_at IS NOT NULL LIMIT p_cap) x)
    ELSE 0 END
$$;

-- Todas las metas activas que la cuenta ya cumple y de las que le falta alguna pieza. → piezas nuevas.
CREATE FUNCTION look_reach_due(p_user text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; m record;
BEGIN
  FOR m IN SELECT ms.id, ms.metric, ms.target FROM look_milestones ms WHERE ms.state = 'ACTIVE'
    AND EXISTS (SELECT 1 FROM look_milestone_items mi JOIN look_items i ON i.id = mi.item_id AND i.state = 'ACTIVE'
      WHERE mi.milestone_id = ms.id AND NOT EXISTS (SELECT 1 FROM look_user_items u WHERE u.user_id = p_user AND u.item_id = i.id))
    ORDER BY ms.sort, ms.id LOOP
    IF look_metric(p_user, m.metric, m.target) >= m.target THEN n := n + look_reach(p_user, m.id); END IF;
  END LOOP;
  RETURN n;
END $$;

-- Las metas de siempre de las invitaciones pasan por look_reach_due (una sola regla); las del mes siguen como en 0111.
CREATE OR REPLACE FUNCTION look_invite_rewards(p_inviter text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer := 0; month_joined integer; since timestamptz; t record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('look-invites:' || p_inviter));
  UPDATE look_profiles SET version = version + 1, updated_at = now() WHERE user_id = p_inviter;
  since := look_month_start(now());
  SELECT count(*) INTO month_joined FROM look_invites WHERE inviter_id = p_inviter AND joined_at >= since;
  n := look_reach_due(p_inviter);
  FOR t IN SELECT p.target, p.item_id FROM look_invite_picks(now()) p WHERE p.target <= month_joined ORDER BY p.target LOOP
    IF look_grant(p_inviter, t.item_id, 'MILESTONE', 'INVITE_' || t.target || '_' || to_char(since AT TIME ZONE 'UTC', 'YYYY-MM')) THEN
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

-- ---------- temporadas ----------
CREATE TABLE look_seasons (
  month date PRIMARY KEY CHECK (extract(day FROM month) = 1),
  item_id text NOT NULL REFERENCES look_items(id)
);
-- La pieza del mes en curso (UTC), si la hay y sigue activa: se da una vez por cuenta. → true si la dio ahora.
CREATE FUNCTION look_season_grant(p_user text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
  SELECT ls.month, ls.item_id INTO s FROM look_seasons ls JOIN look_items i ON i.id = ls.item_id AND i.state = 'ACTIVE'
    WHERE ls.month = (look_month_start(now()) AT TIME ZONE 'UTC')::date;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN look_grant(p_user, s.item_id, 'SEASON', to_char(s.month, 'YYYY-MM'));
END $$;

-- ---------- avisos ----------
ALTER TABLE look_user_items ADD COLUMN announced_at timestamptz;
UPDATE look_user_items SET announced_at = coalesce(seen_at, granted_at);
CREATE INDEX look_user_items_unannounced_idx ON look_user_items(user_id) WHERE announced_at IS NULL;
INSERT INTO social_notification_kinds(kind, retention_days, grouped, introduced_in) VALUES ('LOOK_UNLOCK', 90, false, '0113');

COMMIT;
