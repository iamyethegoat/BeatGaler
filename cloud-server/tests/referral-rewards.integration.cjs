'use strict';
// Meses gratis por invitar (migración 0115) contra el PostgreSQL desechable que `node scripts/run-cloud-tests.mjs --integration` crea
// para este archivo (DATABASE_URL). Sin red ni proveedor: los pedidos entran por el mismo manejador que usa la facturación
// (billing-lifecycle.js) y el proveedor es un doble.
// Cubre: el primer pago de una cuenta invitada da 1 mes a quien la invitó; reentregas, renovaciones y pedidos en desorden no dan otro;
// un pedido de importe 0 no cuenta; los meses se encadenan; tope de 12 al año; quien paga recibe su mes moviendo su cobro (fuera de la
// transacción) y quien no, como concesión; el reembolso total quita el mes (salvo el cobro ya movido en el proveedor); quien paga antes de contar, cuenta al contar.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { createCommercialCatalog } = require('../billing-commercial-catalog');
const { createBillingLifecycle } = require('../billing-lifecycle');
const { createReferralRewardWorker } = require('../billing-referral-rewards');
const { createLooks } = require('../looks/looks');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
const looks = createLooks({ pool });
const catalog = createCommercialCatalog({ provider: 'polar', environment: 'sandbox', providerMappings: {
  paid_entry_monthly_v1: { productId: 'prod_paid', priceId: 'price_paid' },
  highest_paid_monthly_v1: { productId: 'prod_high', priceId: 'price_high' },
} });
const lifecycle = createBillingLifecycle({ adapter: { provider: 'polar', environment: 'sandbox', catalog,
  async getOrder() { throw new Error('unused'); }, async getSubscription() { throw new Error('unused'); } } });

const DAY = 86_400_000;
const at = (days) => new Date(Date.now() + days * DAY).toISOString();
let n = 0;
async function user() {
  const id = `r${++n}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, username) VALUES ($1, $2)', [id, `name-${id}`]);
  return id;
}
// Una cuenta invitada por `host`; counted: su invitación ya cuenta (0112).
async function invited(host, { counted = true } = {}) {
  const id = await user();
  await pool.query('INSERT INTO look_invites(invitee_id, inviter_id, joined_at) VALUES ($1, $2, $3)', [id, host, counted ? new Date() : null]);
  return id;
}
// Un pedido del proveedor tal como lo lee la facturación, entregado por su manejador dentro de una transacción.
async function deliver(userId, { order = `ord-${userId}`, type = 'order.paid', plan = 'paid_entry', amount = plan === 'highest_paid' ? 1199 : 699,
  refunded = 0, start = at(0), end = at(30) } = {}) {
  const high = plan === 'highest_paid';
  const price = high ? 'price_high' : 'price_paid';
  const subscription = { id: `sub-${userId}`, customer_id: `cus-${userId}`, product_id: high ? 'prod_high' : 'prod_paid', price_id: price,
    status: 'active', current_period_start: start, current_period_end: end, cancel_at_period_end: false };
  const prepared = { subscription, order: { id: order, customer_id: `cus-${userId}`, subscription_id: subscription.id, checkout_id: null,
    product_id: subscription.product_id, product_price_id: price, status: refunded ? 'refunded' : 'paid', paid: true, net_amount: amount,
    refunded_amount: refunded, currency: 'usd', billing_reason: 'subscription_create', invoice_number: `INV-${order}`,
    items: [{ id: `item-${order}`, amount, product_price_id: price, start_timestamp: start, end_timestamp: end }] } };
  const context = { resolvedUserId: userId, provider: 'polar', environment: 'sandbox',
    event: { eventType: type, validatedPayload: { timestamp: new Date().toISOString() } } };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lifecycle.handlers[type].apply(client, context, prepared);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return subscription;
}
const rewards = async (host) => (await pool.query('SELECT * FROM referral_rewards WHERE inviter_id = $1 ORDER BY created_at, invitee_id', [host])).rows;
const grants = async (host) => (await pool.query(`SELECT *, (expires_at = starts_at + interval '1 month') AS one_month FROM entitlements
  WHERE user_id = $1 AND source = 'referral' ORDER BY starts_at`, [host])).rows;
const near = (a, b, ms = 60_000) => Math.abs(new Date(a) - new Date(b)) < ms;
// El doble del adaptador Polar: las suscripciones del proveedor y lo que se le pidió mover.
function polarDouble(subscriptions) {
  const calls = [];
  return { calls,
    async getSubscription(id) { return { ...subscriptions.get(id) }; },
    async rescheduleSubscriptionRenewal({ subscriptionId, currentBillingPeriodEnd }) {
      calls.push({ subscriptionId, to: new Date(currentBillingPeriodEnd).toISOString() });
      subscriptions.set(subscriptionId, { ...subscriptions.get(subscriptionId), current_period_end: new Date(currentBillingPeriodEnd).toISOString() });
    } };
}

test.before(async () => { await applyMigrations(pool); });
test.after(async () => { await pool.end(); });

test('primer pago de la invitada: quien invitó (sin plan) gana 1 mes de Producer desde ahora; reentrega y renovación no dan otro', async () => {
  const host = await user();
  await pool.query('INSERT INTO look_profiles(user_id) VALUES ($1)', [host]);
  const friend = await invited(host);
  await invited(host); // otra que aún no paga
  await deliver(friend);
  await deliver(friend); // reentrega del mismo pedido
  await deliver(friend, { type: 'order.updated' });
  await deliver(friend, { order: `ord2-${friend}`, start: at(30), end: at(60) }); // renovación
  const [grant, ...more] = await grants(host);
  assert.equal(more.length, 0);
  assert.equal(grant.plan_id, 'paid_entry');
  assert.equal(grant.source_key, friend);
  assert.ok(near(grant.starts_at, new Date()) && grant.one_month);
  assert.deepEqual((await rewards(host)).map((r) => [r.invitee_id, r.state]), [[friend, 'GRANTED']]);
  const { invite } = await looks.me(host);
  assert.deepEqual([invite.joined, invite.paid, invite.monthsEarned], [2, 1, 1]);
});

test('pedidos en desorden (la renovación llega antes que el primero) dan un solo mes; importe 0 no cuenta hasta el primer pago real', async () => {
  const host = await user();
  const friend = await invited(host);
  await deliver(friend, { order: `ord2-${friend}`, start: at(30), end: at(60) });
  await deliver(friend, { start: at(0), end: at(30) });
  assert.equal((await grants(host)).length, 1);

  const free = await invited(host);
  await deliver(free, { amount: 0 });
  assert.equal((await grants(host)).length, 1);
  assert.equal((await pool.query('SELECT paid_at FROM look_invites WHERE invitee_id = $1', [free])).rows[0].paid_at, null);
  await deliver(free, { order: `ord2-${free}`, start: at(30), end: at(60) });
  assert.equal((await grants(host)).length, 2);
});

test('quien ya pagaba antes de ser invitada no da mes con su renovación', async () => {
  const host = await user();
  const old = await user();
  await deliver(old);
  await pool.query('INSERT INTO look_invites(invitee_id, inviter_id, joined_at) VALUES ($1, $2, now())', [old, host]);
  await deliver(old, { order: `ord2-${old}`, start: at(30), end: at(60) });
  assert.deepEqual(await rewards(host), []);
});

test('los meses se encadenan detrás de lo que ya tiene, y el tope es 12 por año', async () => {
  const host = await user();
  await pool.query(`INSERT INTO entitlements(id, user_id, plan_id, source, source_key, starts_at, expires_at)
    VALUES ($1, $2, 'paid_entry', 'beta', 'beta', now() - interval '1 day', $3)`, [`beta:${host}`, host, at(10)]);
  for (let i = 0; i < 13; i++) await deliver(await invited(host));
  const chain = await grants(host);
  assert.equal(chain.length, 12);
  assert.ok(near(chain[0].starts_at, at(10)));
  for (let i = 1; i < chain.length; i++) assert.equal(chain[i].starts_at.getTime(), chain[i - 1].expires_at.getTime());
  assert.ok(chain.every((g) => g.one_month));
  const states = (await rewards(host)).map((r) => r.state);
  assert.deepEqual([states.filter((s) => s === 'GRANTED').length, states.filter((s) => s === 'CAPPED').length], [12, 1]);
  // Las de hace más de un año ya no cuentan para el tope.
  await pool.query("UPDATE referral_rewards SET created_at = now() - interval '13 months' WHERE inviter_id = $1 AND state = 'GRANTED'", [host]);
  await deliver(await invited(host));
  assert.equal((await grants(host)).length, 13);
});

test('quien invitó paga: queda pendiente sin tocar al proveedor en la transacción; el trabajo mueve su cobro un mes y cubre el hueco con su plan', async () => {
  const host = await user();
  const hostSub = await deliver(host, { plan: 'highest_paid', end: at(20) });
  const [a, b] = [await invited(host), await invited(host)];
  await deliver(a);
  await deliver(b);
  assert.deepEqual((await rewards(host)).map((r) => [r.state, r.provider_subscription_id]), [['PENDING', hostSub.id], ['PENDING', hostSub.id]]);
  assert.deepEqual(await grants(host), []);

  const polar = polarDouble(new Map([[hostSub.id, hostSub]]));
  const worker = createReferralRewardWorker({ pool, adapter: polar });
  assert.equal((await worker.processNext()).applied, 'provider');
  assert.equal((await worker.processNext()).applied, 'provider');
  assert.equal(await worker.processNext(), null);
  const chain = await grants(host);
  assert.deepEqual(chain.map((g) => g.plan_id), ['highest_paid', 'highest_paid']);
  assert.equal(chain[0].starts_at.toISOString(), hostSub.current_period_end);
  assert.equal(chain[1].starts_at.getTime(), chain[0].expires_at.getTime());
  assert.ok(chain.every((g) => g.one_month));
  assert.deepEqual(polar.calls, chain.map((g) => ({ subscriptionId: hostSub.id, to: g.expires_at.toISOString() })));
  assert.deepEqual((await rewards(host)).map((r) => r.state), ['GRANTED', 'GRANTED']);
});

test('quien invitó canceló su renovación: el mes va como concesión detrás de lo que ya pagó', async () => {
  const host = await user();
  await deliver(host, { end: at(20) });
  await pool.query('UPDATE billing_subscription_state SET cancel_at_period_end = true WHERE user_id = $1', [host]);
  await deliver(await invited(host));
  const [grant] = await grants(host);
  assert.ok(near(grant.starts_at, at(20)) && grant.one_month);
  assert.equal(grant.plan_id, 'paid_entry');
});

test('reembolso total de la invitada: el mes pendiente no se concede y la concesión ya dada se revoca; el cobro ya movido se queda', async () => {
  const payer = await user();
  const payerSub = await deliver(payer, { end: at(20) });
  const [friend, kept] = [await invited(payer), await invited(payer)];
  await deliver(friend);
  await deliver(friend, { type: 'order.refunded', refunded: 699 });
  assert.deepEqual((await rewards(payer)).map((r) => r.state), ['REFUNDED']);
  const polar = polarDouble(new Map([[payerSub.id, payerSub]]));
  const worker = createReferralRewardWorker({ pool, adapter: polar });
  assert.equal(await worker.processNext(), null);
  assert.deepEqual([polar.calls, await grants(payer)], [[], []]);
  // Con el cobro ya movido en el proveedor, el reembolso posterior no toca nada ni llama otra vez.
  await deliver(kept);
  assert.equal((await worker.processNext()).applied, 'provider');
  await deliver(kept, { type: 'order.refunded', refunded: 699 });
  assert.deepEqual((await rewards(payer)).map((r) => r.state).sort(), ['GRANTED', 'REFUNDED']);
  assert.equal(polar.calls.length, 1);
  assert.equal((await grants(payer))[0].revoked_at, null);

  const host = await user();
  await pool.query('INSERT INTO look_profiles(user_id) VALUES ($1)', [host]);
  const [now, later] = [await invited(host), await invited(host)];
  await deliver(now);
  await deliver(later); // su mes empieza cuando acaba el primero
  await deliver(later, { type: 'order.refunded', refunded: 699 });
  await deliver(now, { type: 'order.refunded', refunded: 699 });
  await deliver(now, { type: 'order.refunded', refunded: 699 }); // reentrega
  assert.deepEqual((await rewards(host)).map((r) => r.state), ['REFUNDED', 'REFUNDED']);
  const revoked = await grants(host);
  assert.ok(near(revoked[0].revoked_at, new Date()) && revoked[0].revocation_reason === 'INVITEE_REFUNDED');
  assert.equal(revoked[1].revoked_at.getTime(), revoked[1].starts_at.getTime()); // la que no había empezado nunca empieza
  assert.equal((await looks.me(host)).invite.monthsEarned, 0);
  // Los meses reembolsados no cuentan para el tope.
  for (let i = 0; i < 12; i++) await deliver(await invited(host));
  assert.equal((await rewards(host)).filter((r) => r.state === 'GRANTED').length, 12);
});

test('quien entra con el link de alguien recibe 1 mes de Producer, una vez; si ya tiene acceso, empieza detrás; el de quien invitó llega cuando paga', async () => {
  const host = await user();
  // El link es el @ del perfil público de quien invita.
  const [handle, doorId] = [`h${host.replace(/[^a-z0-9]/g, '')}`, `door-${crypto.randomUUID()}`];
  await pool.query('INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ($1, $2, $3)', [`v-${host}`, host, `-100${crypto.randomInt(1e9, 9e9)}`]);
  await pool.query('INSERT INTO catalog_libraries(user_id, vault_id) VALUES ($1, $2)', [host, `v-${host}`]);
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode) VALUES ($1, $2, 'PROFILE', 'OPEN')", [host, doorId]);
  await pool.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, $3, $4)', [host, `pf-${crypto.randomUUID()}`, handle, doorId]);
  const own = async (id) => (await pool.query(`SELECT *, (expires_at = starts_at + interval '1 month') AS one_month FROM entitlements
    WHERE user_id = $1 AND source = 'invited'`, [id])).rows;
  const friend = await user();
  assert.deepEqual(await looks.claimInvite(friend, handle), { claimed: true, counted: false, freeMonth: true });
  assert.deepEqual(await looks.claimInvite(friend, handle), { claimed: false, counted: false, freeMonth: false });
  const [month, ...more] = await own(friend);
  assert.equal(more.length, 0);
  assert.deepEqual([month.plan_id, month.source_key, month.one_month], ['paid_entry', 'invite', true]);
  assert.ok(near(month.starts_at, new Date()));
  assert.deepEqual(await rewards(host), []); // entrar no da mes a quien invitó: solo pagar

  const beta = await user();
  await pool.query(`INSERT INTO entitlements(id, user_id, plan_id, source, source_key, starts_at, expires_at)
    VALUES ($1, $2, 'paid_entry', 'beta', 'beta', now() - interval '1 day', $3)`, [`beta:${beta}`, beta, at(10)]);
  await looks.claimInvite(beta, handle);
  assert.ok(near((await own(beta))[0].starts_at, at(10)));

  // Su primer pago (tras el mes gratis) premia a quien la invitó, cuando su invitación ya cuenta.
  await pool.query('UPDATE look_invites SET joined_at = now() WHERE invitee_id = $1', [friend]);
  await deliver(friend, { start: at(31), end: at(61) });
  assert.deepEqual((await rewards(host)).map((r) => r.state), ['GRANTED']);
});

test('quien paga antes de que su invitación cuente: el mes llega cuando cuenta', async () => {
  const host = await user();
  const friend = await invited(host, { counted: false });
  await deliver(friend);
  assert.deepEqual(await rewards(host), []);
  await pool.query('UPDATE look_invites SET joined_at = now() WHERE invitee_id = $1', [friend]);
  assert.deepEqual((await rewards(host)).map((r) => r.state), ['GRANTED']);
  assert.ok((await pool.query('SELECT paid_at FROM look_invites WHERE invitee_id = $1', [friend])).rows[0].paid_at);
});
