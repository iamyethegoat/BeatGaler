BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 8 · una invitación cuenta cuando la persona invitada de verdad usa la app (decisión del dueño, 19-dic 17:20 UTC, contra las cuentas
-- desechables): su cuenta tiene el correo verificado (o entró con Google o X, que ya lo traen verificado) Y ya subió 5 beats. Hasta
-- entonces el reclamo del link queda guardado (claimed_at) sin contar (joined_at NULL). Se mira en tres momentos, sin que nadie tenga que
-- volver a abrir nada: al reclamar el link, al confirmarse una subida (IMPORT) y al verificarse el correo o enlazarse Google o X.
-- Cuenta en el mes en que se cumple (el conteo del mes de 0111) y regala lo del invitador en la misma transacción. Siguen las reglas del
-- reclamo (cuenta de menos de 14 días al reclamar, una por cuenta, nunca a ti mismo).

-- Cuántos beats tiene que haber subido la cuenta invitada.
CREATE FUNCTION look_invite_qualify_beats() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 5 $$;

-- La cuenta invitada ya cumple: correo verificado (o Google / X) y sus subidas confirmadas llegan a la meta.
CREATE FUNCTION look_invite_qualifies(p_invitee text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (EXISTS (SELECT 1 FROM user_email_verifications v WHERE v.user_id = p_invitee)
       OR EXISTS (SELECT 1 FROM provider_identities p WHERE p.user_id = p_invitee AND p.provider IN ('google', 'x')))
     AND (SELECT count(*) FROM (SELECT 1 FROM catalog_transfer_operations o WHERE o.user_id = p_invitee AND o.kind = 'IMPORT'
       AND o.status = 'COMMITTED' LIMIT look_invite_qualify_beats()) x) >= look_invite_qualify_beats()
$$;

-- Si la invitación de esta cuenta aún no cuenta y ya cumple, cuenta ahora y regala lo del invitador. Barato si no hay invitación
-- pendiente (una búsqueda por clave). Idempotente. → piezas nuevas del invitador.
CREATE FUNCTION look_invite_qualify(p_invitee text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE who text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM look_invites WHERE invitee_id = p_invitee AND joined_at IS NULL) THEN RETURN 0; END IF;
  IF NOT look_invite_qualifies(p_invitee) THEN RETURN 0; END IF;
  UPDATE look_invites SET joined_at = now() WHERE invitee_id = p_invitee AND joined_at IS NULL RETURNING inviter_id INTO who;
  IF who IS NULL THEN RETURN 0; END IF;
  RETURN look_invite_rewards(who);
END $$;

CREATE FUNCTION look_invite_qualify_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM look_invite_qualify(NEW.user_id);
  RETURN NULL;
END $$;
-- Una subida confirmada.
CREATE TRIGGER look_invite_qualify_on_import AFTER UPDATE OF status ON catalog_transfer_operations
  FOR EACH ROW WHEN (NEW.kind = 'IMPORT' AND NEW.status = 'COMMITTED' AND OLD.status IS DISTINCT FROM 'COMMITTED')
  EXECUTE FUNCTION look_invite_qualify_trigger();
-- El correo verificado, o Google / X enlazados.
CREATE TRIGGER look_invite_qualify_on_email AFTER INSERT OR UPDATE ON user_email_verifications
  FOR EACH ROW EXECUTE FUNCTION look_invite_qualify_trigger();
CREATE TRIGGER look_invite_qualify_on_provider AFTER INSERT ON provider_identities
  FOR EACH ROW WHEN (NEW.provider IN ('google', 'x')) EXECUTE FUNCTION look_invite_qualify_trigger();

-- Lo reclamado con la regla anterior (contaba al reclamar) cuenta solo si ya cumple; si no, espera a cumplir (nunca se publicó).
UPDATE look_invites SET joined_at = NULL WHERE joined_at IS NOT NULL AND NOT look_invite_qualifies(invitee_id);

COMMIT;
