'use strict';

// Meses gratis por invitar (migración 0115) para quien ya paga: su mes se da moviendo un mes su próximo cobro en el proveedor.
// La facturación deja la recompensa PENDING dentro de su transacción; este trabajo la aplica después, fuera de toda transacción:
//   1. toma la siguiente (una a la vez por quien invitó, para que dos meses no se pisen) con un plazo que también es el reintento;
//   2. lee la suscripción en el proveedor y FIJA en la fila el mes regalado (period_from → period_to) antes de pedir nada;
//   3. mueve el cobro a period_to (si el proveedor ya está ahí, un reintento tras una caída no lo mueve otra vez);
//   4. concede el hueco como acceso (referral_grant) y la deja GRANTED.
// Si la suscripción ya no renueva (cancelada, vencida), el mes se concede como a quien no paga. Un fallo reintenta sin límite, con espera
// creciente. Un reembolso de la invitada solo alcanza a lo que aún no tiene el mes fijado (referral_refunded, 0115).

const { retryDelay, safeErrorCode } = require('./billing-safe-log');

const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_RETRY_BASE_MS = 60_000;
const DEFAULT_RETRY_MAX_MS = 6 * 60 * 60_000;

const CLAIM_SQL = `
  UPDATE referral_rewards SET attempt_count = attempt_count + 1, next_attempt_at = now() + ($1 * interval '1 millisecond'), updated_at = now()
  WHERE invitee_id = (
    SELECT r.invitee_id FROM referral_rewards r
    WHERE r.state = 'PENDING' AND r.provider_subscription_id IS NOT NULL AND r.next_attempt_at <= now()
      AND NOT EXISTS (SELECT 1 FROM referral_rewards o WHERE o.inviter_id = r.inviter_id AND o.state = 'PENDING' AND o.next_attempt_at > now())
    ORDER BY r.created_at, r.invitee_id LIMIT 1)
  RETURNING *`;
const FIX_MONTH_SQL = `
  UPDATE referral_rewards SET period_from = $2, period_to = $2::timestamptz + interval '1 month', updated_at = now()
  WHERE invitee_id = $1 AND state = 'PENDING' AND period_to IS NULL
  RETURNING period_from, period_to`;

function createReferralRewardWorker({ pool, adapter, leaseMs = DEFAULT_LEASE_MS, retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS } = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function'
      || typeof adapter?.getSubscription !== 'function' || typeof adapter?.rescheduleSubscriptionRenewal !== 'function'
      || ![leaseMs, retryBaseMs, retryMaxMs].every(ms => Number.isInteger(ms) && ms > 0)) {
    throw Object.assign(new Error('Referral reward worker is unavailable.'), { code: 'BILLING_REFERRAL_CONFIG_INVALID' });
  }

  async function claimNext() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Dos procesos no eligen a la vez: así «una a la vez por quien invitó» se cumple de verdad.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('referral:claim'))");
      const row = (await client.query(CLAIM_SQL, [leaseMs])).rows[0] || null;
      await client.query('COMMIT');
      return row;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function processNext() {
    const reward = await claimNext();
    if (!reward) return null;
    const inviteeId = reward.invitee_id;
    try {
      const subscription = await adapter.getSubscription(reward.provider_subscription_id);
      const end = new Date(subscription?.current_period_end || NaN);
      let from = reward.period_from;
      let to = reward.period_to;
      const moved = Boolean(to) && end.getTime() >= new Date(to).getTime();
      const renews = String(subscription?.status || '').toLowerCase() === 'active' && subscription?.cancel_at_period_end !== true
        && Number.isFinite(end.getTime());
      if (!moved && !renews) {
        await pool.query('SELECT referral_grant($1)', [inviteeId]);
        return { inviteeId, applied: 'grant' };
      }
      if (!to) {
        const fixed = (await pool.query(FIX_MONTH_SQL, [inviteeId, end.toISOString()])).rows[0];
        if (!fixed) return { inviteeId, applied: 'none' }; // anulada por un reembolso entre tanto
        ({ period_from: from, period_to: to } = fixed);
      }
      if (!moved) {
        await adapter.rescheduleSubscriptionRenewal({ subscriptionId: reward.provider_subscription_id, currentBillingPeriodEnd: to });
      }
      await pool.query('SELECT referral_grant($1, $2, $3)', [inviteeId, from, to]);
      return { inviteeId, applied: 'provider' };
    } catch (error) {
      await pool.query(`UPDATE referral_rewards SET next_attempt_at = now() + ($2 * interval '1 millisecond'), last_error_code = $3, updated_at = now()
        WHERE invitee_id = $1 AND state = 'PENDING'`,
        [inviteeId, retryDelay(reward.attempt_count, retryBaseMs, retryMaxMs), safeErrorCode(error, 'BILLING_REFERRAL_REWARD_FAILED')]);
      throw error;
    }
  }

  return Object.freeze({ processNext });
}

module.exports = { createReferralRewardWorker };
