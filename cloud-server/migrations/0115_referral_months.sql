BEGIN;
SET LOCAL lock_timeout = '5s';

-- Meses gratis por invitar (decisión del dueño, 23-dic): cuando una cuenta invitada paga por primera vez (pedido con importe > 0),
-- quien la invitó gana 1 mes. Se acumulan; tope de 12 en doce meses seguidos. Una fila por cuenta invitada (idempotente).
-- La invitada recibe además su propio mes al reclamar el link (referral_welcome).
--   PENDING   quien invitó paga con el proveedor: falta mover su próximo cobro un mes (billing-referral-rewards.js, fuera de la transacción).
--   GRANTED   el mes ya es suyo (concesión en entitlements, source 'referral', source_key = la cuenta invitada).
--   REFUNDED  el pedido de la invitada se reembolsó por completo: sin mes (ni cuenta para el tope).
--   CAPPED    ya tenía 12 en el último año: cuenta como pagada, sin mes.
CREATE TABLE referral_rewards (
  invitee_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  inviter_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('PENDING', 'GRANTED', 'REFUNDED', 'CAPPED')),
  provider_subscription_id text, -- la suscripción cuyo cobro se mueve (solo quien paga)
  -- El mes regalado en esa suscripción, fijado ANTES de llamar al proveedor: un reintento mueve el cobro a la misma fecha, nunca otro mes.
  period_from timestamptz,
  period_to timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z0-9_:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((period_from IS NULL) = (period_to IS NULL))
);
CREATE INDEX referral_rewards_inviter_idx ON referral_rewards(inviter_id, created_at);
CREATE INDEX referral_rewards_pending_idx ON referral_rewards(next_attempt_at) WHERE state = 'PENDING';

-- Dónde empieza un mes regalado: detrás de lo que la cuenta ya tenga (otra concesión vigente o lo ya pagado), o ahora. Así se encadenan.
CREATE FUNCTION referral_chain_start(p_user text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT greatest(now(), max(x.e)) FROM (
    SELECT expires_at AS e FROM entitlements WHERE user_id = p_user AND plan_id <> 'free' AND revoked_at IS NULL AND expires_at > now()
    UNION ALL
    SELECT paid_through FROM billing_subscription_state WHERE user_id = p_user AND access_invalidated_at IS NULL AND paid_through > now()) x
$$;

-- Quien entra con el link de alguien también recibe 1 mes de Producer (decisión del dueño, 23-dic), una vez por cuenta: lo llama el
-- reclamo de la invitación (looks.js) en su misma transacción. → true si lo recibió ahora.
CREATE FUNCTION referral_welcome(p_invitee text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE s timestamptz := referral_chain_start(p_invitee);
BEGIN
  INSERT INTO entitlements(id, user_id, plan_id, source, source_key, starts_at, expires_at)
    VALUES ('invited:' || p_invitee, p_invitee, 'paid_entry', 'invited', 'invite', s, s + interval '1 month')
    ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- Concede el mes pendiente de esta invitada (idempotente). → true si lo concedió ahora.
--   Sin fechas: quien invitó no paga (o dejó de pagar): plan Producer un mes, detrás de lo que ya tenga (otra concesión o lo ya pagado),
--   para que los meses se encadenen.
--   Con fechas: el proveedor ya movió su cobro de p_from a p_to; ese hueco se cubre con su mismo plan (lo pagado solo avanza con pedidos).
CREATE FUNCTION referral_grant(p_invitee text, p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE r referral_rewards; plan text := 'paid_entry'; s timestamptz := p_from;
BEGIN
  SELECT * INTO r FROM referral_rewards WHERE invitee_id = p_invitee AND state = 'PENDING' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF s IS NULL THEN
    s := referral_chain_start(r.inviter_id);
  ELSE
    plan := coalesce((SELECT plan_id FROM billing_subscription_state WHERE user_id = r.inviter_id AND plan_id <> 'free'), plan);
  END IF;
  INSERT INTO entitlements(id, user_id, plan_id, source, source_key, starts_at, expires_at)
    VALUES ('referral:' || p_invitee, r.inviter_id, plan, 'referral', p_invitee, s, coalesce(p_to, s + interval '1 month'))
    ON CONFLICT DO NOTHING;
  UPDATE referral_rewards SET state = 'GRANTED', last_error_code = NULL, updated_at = now() WHERE invitee_id = p_invitee;
  RETURN true;
END $$;

-- La cuenta invitada ya pagó: cuenta como pagada (piezas, 0110) y registra el mes de quien la invitó, una vez por invitada.
-- Solo si su invitación ya cuenta (0112); si aún no, se repite sola cuando cuente (el trigger de abajo).
CREATE FUNCTION referral_invitee_paid(p_invitee text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE who text; sub text; capped boolean;
BEGIN
  PERFORM look_invite_paid(p_invitee);
  SELECT inviter_id INTO who FROM look_invites WHERE invitee_id = p_invitee AND paid_at IS NOT NULL;
  IF who IS NULL OR EXISTS (SELECT 1 FROM referral_rewards WHERE invitee_id = p_invitee) THEN RETURN; END IF;
  -- Una a la vez por quien invitó: el tope y la cadena de meses se cuentan sin carreras.
  PERFORM pg_advisory_xact_lock(hashtext('referral:' || who));
  capped := (SELECT count(*) FROM referral_rewards WHERE inviter_id = who AND state IN ('PENDING', 'GRANTED')
    AND created_at > now() - interval '1 year') >= 12;
  -- ¿Paga ahora mismo y va a renovar? Entonces el mes se da moviendo su próximo cobro.
  SELECT provider_subscription_id INTO sub FROM billing_subscription_state WHERE user_id = who AND status = 'active'
    AND NOT cancel_at_period_end AND access_invalidated_at IS NULL AND paid_through > now();
  INSERT INTO referral_rewards(invitee_id, inviter_id, state, provider_subscription_id)
    VALUES (p_invitee, who, CASE WHEN capped THEN 'CAPPED' ELSE 'PENDING' END, sub) ON CONFLICT (invitee_id) DO NOTHING;
  IF NOT capped AND sub IS NULL THEN PERFORM referral_grant(p_invitee); END IF;
END $$;

-- Lo llama la facturación con cada pedido pagado con importe: solo cuenta el primero de esa cuenta (una renovación no).
CREATE FUNCTION referral_order_paid(p_invitee text, p_order text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM billing_payments WHERE user_id = p_invitee AND amount_minor > 0 AND provider_order_id IS DISTINCT FROM p_order
    AND status IN ('succeeded', 'partially_refunded', 'refunded')) THEN RETURN; END IF;
  PERFORM referral_invitee_paid(p_invitee);
END $$;

-- El pedido de la invitada se reembolsó por completo (lo llama la facturación; idempotente): el mes no aplicado no se concede y la
-- concesión ya dada se revoca si no ha empezado o está en curso (una ya vencida se queda). → true si quitó el mes.
-- Si el proveedor ya movió el cobro de quien paga (o lo está moviendo: mes fijado), se queda como está: no se vuelve a llamar al proveedor.
CREATE FUNCTION referral_refunded(p_invitee text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE r referral_rewards; revoked boolean := false;
BEGIN
  SELECT * INTO r FROM referral_rewards WHERE invitee_id = p_invitee AND state IN ('PENDING', 'GRANTED') AND period_to IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF r.state = 'GRANTED' THEN
    UPDATE entitlements SET revoked_at = greatest(now(), starts_at), revocation_reason = 'INVITEE_REFUNDED'
      WHERE user_id = r.inviter_id AND source = 'referral' AND source_key = p_invitee AND revoked_at IS NULL AND expires_at > now();
    revoked := FOUND;
    IF NOT revoked THEN RETURN false; END IF;
  END IF;
  UPDATE referral_rewards SET state = 'REFUNDED', updated_at = now() WHERE invitee_id = p_invitee;
  RETURN true;
END $$;

-- Quien pagó antes de que su invitación contara (0112: correo verificado y 5 beats): al contar, cuenta también como pagada.
CREATE FUNCTION referral_on_joined() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM billing_payments WHERE user_id = NEW.invitee_id AND amount_minor > 0
    AND status IN ('succeeded', 'partially_refunded')) THEN PERFORM referral_invitee_paid(NEW.invitee_id); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER referral_on_joined AFTER UPDATE OF joined_at ON look_invites
  FOR EACH ROW WHEN (OLD.joined_at IS NULL AND NEW.joined_at IS NOT NULL) EXECUTE FUNCTION referral_on_joined();

COMMIT;
