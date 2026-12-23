'use strict';
// Meses gratis por invitar (0115), la parte de quien ya paga: el trabajo que mueve su próximo cobro en el proveedor, con un doble del
// adaptador Polar y una tabla en memoria. La regla en SQL (primer pago, reentrega, desorden, tope, cadena, reembolso) se prueba contra
// PostgreSQL en referral-rewards.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createReferralRewardWorker } = require('../billing-referral-rewards');
const { createLifecycleWorker } = require('../billing-lifecycle-runtime');

const END = '2027-01-10T00:00:00.000Z';
const NEXT = '2027-02-10T00:00:00.000Z';

// La tabla referral_rewards en memoria: entiende solo las sentencias del trabajo.
function fakePool(rows) {
  const grants = [];
  const due = (r) => r.next_attempt_at <= Date.now();
  async function query(sql, params = []) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('attempt_count = attempt_count + 1')) {
      const next = rows.find((r) => r.state === 'PENDING' && r.provider_subscription_id && due(r)
        && !rows.some((o) => o.inviter_id === r.inviter_id && o.state === 'PENDING' && !due(o)));
      if (!next) return { rows: [] };
      next.attempt_count += 1;
      next.next_attempt_at = Date.now() + params[0];
      return { rows: [{ ...next }] };
    }
    const row = rows.find((r) => r.invitee_id === params[0]);
    if (sql.includes('SET period_from')) {
      if (row.state !== 'PENDING' || row.period_to) return { rows: [] };
      row.period_from = new Date(params[1]);
      row.period_to = new Date(NEXT);
      return { rows: [{ period_from: row.period_from, period_to: row.period_to }] };
    }
    if (sql.includes('referral_grant')) {
      if (row.state === 'PENDING') { row.state = 'GRANTED'; grants.push(params.map((p) => (p instanceof Date ? p.toISOString() : p))); }
      return { rows: [] };
    }
    if (sql.includes('last_error_code')) {
      Object.assign(row, { next_attempt_at: Date.now() + params[1], last_error_code: params[2] });
      return { rows: [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  return { rows, grants, query, connect: async () => ({ query, release() {} }) };
}
const reward = (over = {}) => ({ invitee_id: 'friend', inviter_id: 'host', state: 'PENDING', provider_subscription_id: 'sub_host',
  period_from: null, period_to: null, attempt_count: 0, next_attempt_at: 0, last_error_code: null, ...over });
// El doble del adaptador Polar: una suscripción y el registro de lo que se le pidió.
function polarDouble(subscription = { status: 'active', cancel_at_period_end: false, current_period_end: END }) {
  const calls = [];
  return { calls, subscription, provider: 'polar', environment: 'sandbox',
    async getSubscription() { return this.subscription; },
    async rescheduleSubscriptionRenewal(request) {
      calls.push({ ...request, currentBillingPeriodEnd: new Date(request.currentBillingPeriodEnd).toISOString() });
      if (this.fail) throw Object.assign(new Error('polar down'), { code: 'POLAR_SANDBOX_SUBSCRIPTION_RESCHEDULE_FAILED' });
      this.subscription = { ...this.subscription, current_period_end: calls.at(-1).currentBillingPeriodEnd };
    } };
}

test('quien paga: fija el mes, mueve el cobro un mes y concede el hueco; después no queda nada', async () => {
  const pool = fakePool([reward()]);
  const polar = polarDouble();
  const worker = createReferralRewardWorker({ pool, adapter: polar });
  assert.deepEqual(await worker.processNext(), { inviteeId: 'friend', applied: 'provider' });
  assert.deepEqual(polar.calls, [{ subscriptionId: 'sub_host', currentBillingPeriodEnd: NEXT }]);
  assert.deepEqual(pool.grants, [['friend', END, NEXT]]);
  assert.equal(pool.rows[0].state, 'GRANTED');
  assert.equal(await worker.processNext(), null);
});

test('caída tras mover el cobro: el reintento no lo mueve otra vez y concede el mismo mes', async () => {
  const pool = fakePool([reward({ period_from: new Date(END), period_to: new Date(NEXT), attempt_count: 1 })]);
  const polar = polarDouble({ status: 'active', cancel_at_period_end: false, current_period_end: NEXT });
  await createReferralRewardWorker({ pool, adapter: polar }).processNext();
  assert.deepEqual(polar.calls, []);
  assert.deepEqual(pool.grants, [['friend', END, NEXT]]);
});

test('caída antes de mover el cobro: el reintento pide la misma fecha, no otro mes', async () => {
  const pool = fakePool([reward({ period_from: new Date(END), period_to: new Date(NEXT), attempt_count: 1 })]);
  const polar = polarDouble();
  await createReferralRewardWorker({ pool, adapter: polar }).processNext();
  assert.deepEqual(polar.calls, [{ subscriptionId: 'sub_host', currentBillingPeriodEnd: NEXT }]);
});

test('el proveedor falla: queda pendiente con espera y código, y el siguiente intento la aplica', async () => {
  const pool = fakePool([reward()]);
  const polar = polarDouble();
  polar.fail = true;
  const worker = createReferralRewardWorker({ pool, adapter: polar, retryBaseMs: 1000 });
  await assert.rejects(worker.processNext(), { code: 'POLAR_SANDBOX_SUBSCRIPTION_RESCHEDULE_FAILED' });
  assert.equal(pool.rows[0].state, 'PENDING');
  assert.equal(pool.rows[0].last_error_code, 'POLAR_SANDBOX_SUBSCRIPTION_RESCHEDULE_FAILED');
  assert.equal(await worker.processNext(), null); // aún en espera
  polar.fail = false;
  pool.rows[0].next_attempt_at = 0;
  assert.equal((await worker.processNext()).applied, 'provider');
  assert.deepEqual(polar.calls.map((c) => c.currentBillingPeriodEnd), [NEXT, NEXT]);
  assert.equal(pool.grants.length, 1);
});

test('la suscripción ya no renueva: el mes se concede como a quien no paga, sin tocar el proveedor', async () => {
  for (const subscription of [{ status: 'active', cancel_at_period_end: true, current_period_end: END }, { status: 'canceled', current_period_end: END }]) {
    const pool = fakePool([reward()]);
    const polar = polarDouble(subscription);
    assert.deepEqual(await createReferralRewardWorker({ pool, adapter: polar }).processNext(), { inviteeId: 'friend', applied: 'grant' });
    assert.deepEqual(polar.calls, []);
    assert.deepEqual(pool.grants, [['friend']]);
  }
});

test('reembolsada mientras se leía la suscripción: ni cobro movido ni mes', async () => {
  const pool = fakePool([reward()]);
  const polar = polarDouble();
  const getSubscription = polar.getSubscription.bind(polar);
  polar.getSubscription = async () => { pool.rows[0].state = 'REFUNDED'; return getSubscription(); };
  assert.deepEqual(await createReferralRewardWorker({ pool, adapter: polar }).processNext(), { inviteeId: 'friend', applied: 'none' });
  assert.deepEqual(polar.calls, []);
  assert.deepEqual(pool.grants, []);
});

test('dos meses de la misma persona van uno tras otro: mientras el primero espera su reintento, el segundo no se toca', async () => {
  const pool = fakePool([reward(), reward({ invitee_id: 'friend2' })]);
  const polar = polarDouble();
  polar.fail = true;
  const worker = createReferralRewardWorker({ pool, adapter: polar });
  await assert.rejects(worker.processNext());
  assert.equal(await worker.processNext(), null); // la segunda espera a la primera
  assert.equal(pool.rows[1].attempt_count, 0);
});

test('sin lo necesario no se crea; el ciclo de facturación solo lo usa con un adaptador que mueve cobros', async () => {
  assert.throws(() => createReferralRewardWorker({ pool: fakePool([]), adapter: {} }), { code: 'BILLING_REFERRAL_CONFIG_INVALID' });
  const base = { pool: {}, inbox: { provider: 'polar', environment: 'sandbox', processNext: async () => null },
    lifecycleFactory: () => ({ handlers: {} }), actionWorkerFactory: () => ({ processNext: async () => null }) };
  let made = 0, pumped = 0;
  const referralWorkerFactory = () => { made += 1; return { processNext: async () => { pumped += 1; return pumped < 3 ? {} : null; } }; };
  createLifecycleWorker({ ...base, adapter: { provider: 'polar', environment: 'sandbox' }, referralWorkerFactory });
  assert.equal(made, 0);
  const worker = createLifecycleWorker({ ...base, adapter: polarDouble(), referralWorkerFactory, pollMs: 100 });
  assert.equal(made, 1);
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 350));
  await worker.stop();
  assert.ok(pumped >= 3);
});
