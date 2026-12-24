'use strict';
// Ola 7 · la compra con impuesto sobre el PostgreSQL desechable de `node scripts/run-cloud-tests.mjs --integration` (DATABASE_URL): las mismas
// situaciones que tax-payment.test.cjs con las filas de verdad (0125), más lo que solo hace la base: arriendo entre conexiones, impuesto
// congelado, estados finales, el impuesto que sigue a su licencia y el informe trimestral.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sharedTx } = require('../catalog/library-tx');
const { createTaxRows, freezeTax } = require('../store/tax-payment');
const { taxByQuarter, unfinishedTaxes } = require('../store/tax-report');
const { createTaxRules } = require('../store/vat');
const { SCENARIOS, purchase, MINUTE } = require('./helpers/tax-payment-scenarios.cjs');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
test.before(() => applyMigrations(pool));
// Cada prueba tiene su propio Stripe falso: la pasada no debe recoger lo que otra dejó a medias.
test.beforeEach(() => pool.query("UPDATE store_order_taxes SET next_attempt_at = 'infinity' WHERE settled_at IS NULL"));
test.after(() => pool.end());

const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const store = {
  rows: createTaxRows({ pool }),
  async open({ provider, tax, expiresAt }) {
    const orderId = crypto.randomUUID();
    await sharedTx(pool, 'test', async (client) => {
      await client.query(`INSERT INTO store_orders(order_id, seller_user_id, seller_account_id, beat_id, beat_name, tier, files, buyer_email_enc, buyer_legal_name, buyer_country, amount_minor, terms_version, terms_sha256,
          terms_text, license_json, accepted_at, token_hash, token_kek_version)
        VALUES ($1, 'seller', 'acct_1Seller', 'beat', 'Haze', 'BASIC', '{MP3}', 'x', 'Bo Buyer', $2, $3, 'v3', $4, 'terms', '{}', now(), $4, 1)`,
      [orderId, tax.country, tax.baseMinor, crypto.createHash('sha256').update(orderId).digest('hex')]);
      await freezeTax(client, { orderId, provider, tax, expiresAt });
    });
    return orderId;
  },
  async order(orderId, { status, refund_state: refund = null }) {
    await pool.query('UPDATE store_orders SET status = $2, refund_state = $3, paid_at = CASE WHEN $2 = \'PAID\' THEN now() ELSE paid_at END WHERE order_id = $1', [orderId, status, refund]);
    // El disparador usa el reloj de la base; estas pruebas llevan el suyo.
    await pool.query("UPDATE store_order_taxes SET next_attempt_at = 'epoch' WHERE order_id = $1 AND state = 'BACK' AND problem = 'LICENSE_REFUNDED'", [orderId]);
  },
  row: (orderId) => one('SELECT * FROM store_order_taxes WHERE order_id = $1', [orderId]),
  events: async (orderId) => (await pool.query('SELECT kind FROM store_order_events WHERE order_id = $1 ORDER BY event_seq', [orderId])).rows.map((r) => r.kind),
  evidence: (orderId) => one('SELECT card_country AS card, billing_country AS billing FROM store_orders WHERE order_id = $1', [orderId]),
};

for (const [name, run] of Object.entries(SCENARIOS)) test(name, () => run(store));

test('la base no deja: cambiar el impuesto, ponerlo sobre otro precio o país, reabrir lo terminado ni borrar', async () => {
  const w = await purchase(store);
  const refuses = (sql, code = 'BGN04') => assert.rejects(pool.query(sql, [w.orderId]), (e) => e.code === code);
  for (const change of ["country = 'FR'", 'rate_bps = 1000', 'tax_minor = 100', 'base_minor = 100', 'expires_at = now()']) await refuses(`UPDATE store_order_taxes SET ${change} WHERE order_id = $1`);
  const wrong = createTaxRules({ buyers: new Set(['DE']), taxed: new Set(['DE']) }).quote('DE', 4900);
  await assert.rejects(sharedTx(pool, 'test', (client) => freezeTax(client, { orderId: w.orderId, tax: wrong, expiresAt: new Date() })), (e) => e.detail?.sqlstate === 'BGN04');
  await refuses("UPDATE store_order_taxes SET state = 'COLLECTED' WHERE order_id = $1", '23514');
  await w.pay(w.fake.card());
  for (const change of ["state = 'CARD'", "state = 'CLOSED'", "tax_payment_id = 'pi_other'", 'collected_at = now()']) await refuses(`UPDATE store_order_taxes SET ${change} WHERE order_id = $1`);
  await refuses('DELETE FROM store_order_taxes WHERE order_id = $1', 'BGC02');
  w.fake.seller.refund((await w.ids()).license);
  await store.order(w.orderId, { status: 'REFUNDED' });
  await w.wait();
  await w.closed('REFUNDED');
  await refuses("UPDATE store_order_taxes SET state = 'BACK', refunded_at = NULL WHERE order_id = $1");
});

test('un pedido sin impuesto no nota nada: se paga, se devuelve y no aparece ninguna fila', async () => {
  const before = await one('SELECT count(*)::int AS n FROM store_order_taxes');
  const orderId = crypto.randomUUID();
  await pool.query(`INSERT INTO store_orders(order_id, seller_user_id, seller_account_id, beat_id, beat_name, tier, files, buyer_email_enc, buyer_legal_name, buyer_country, amount_minor, terms_version, terms_sha256, terms_text,
    license_json, accepted_at, token_hash, token_kek_version) VALUES ($1, 's', 'acct_1Seller', 'b', 'Haze', 'BASIC', '{MP3}', 'x', 'Bo Buyer', 'US', 2900, 'v2', $2, 't', '{}', now(), $2, 1)`, [orderId, crypto.createHash('sha256').update(orderId).digest('hex')]);
  for (const status of ['PAID', 'REFUNDED']) await store.order(orderId, { status });
  assert.deepEqual(await one('SELECT count(*)::int AS n FROM store_order_taxes'), before);
});

test('informe trimestral: ventas por país y tasa, y devoluciones con el trimestre de su venta', async () => {
  // Trimestres que no usa ninguna otra prueba.
  const rules = createTaxRules({ buyers: new Set(['ES', 'GB']), taxed: new Set(['ES', 'GB']) });
  const sold = async (country, base, collected, refunded = null) => {
    const orderId = await store.open({ tax: rules.quote(country, base), expiresAt: new Date() });
    await pool.query("UPDATE store_order_taxes SET state = 'COLLECTED', license_payment_id = 'pi_1', tax_payment_id = 'pi_2', collected_at = $2, settled_at = now() WHERE order_id = $1", [orderId, collected]);
    if (refunded) await pool.query("UPDATE store_order_taxes SET state = 'REFUNDED', refunded_at = $2 WHERE order_id = $1", [orderId, refunded]);
  };
  await store.open({ tax: rules.quote('ES', 2900), expiresAt: new Date('2031-05-01T00:00:00Z') }); // sin pagar
  await sold('ES', 2900, '2031-04-01T00:00:00Z');
  await sold('ES', 4900, '2031-06-30T23:59:59Z', '2031-07-02T00:00:00Z');
  await sold('GB', 2900, '2031-05-10T00:00:00Z', '2031-05-11T00:00:00Z');
  await sold('GB', 9900, '2031-07-01T00:00:00Z');
  assert.deepEqual(await taxByQuarter(pool, { year: 2031, quarter: 2 }), { from: '2031-04-01T00:00:00.000Z', to: '2031-07-01T00:00:00.000Z', currency: 'usd',
    sales: [{ country: 'ES', rateBps: 2100, orders: 2, baseMinor: 7800, taxMinor: 1638 }, { country: 'GB', rateBps: 2000, orders: 1, baseMinor: 2900, taxMinor: 580 }],
    refunds: [{ country: 'GB', rateBps: 2000, orders: 1, baseMinor: 2900, taxMinor: 580, soldIn: '2031-Q2' }] });
  const next = await taxByQuarter(pool, { year: 2031, quarter: 3 });
  assert.deepEqual([next.sales.map((s) => [s.country, s.taxMinor]), next.refunds.map((r) => [r.country, r.taxMinor, r.soldIn])], [[['GB', 1980]], [['ES', 1029, '2031-Q2']]]);
  assert.deepEqual((await taxByQuarter(pool, { year: 2032, quarter: 1 })).sales, []);
  for (const bad of [{}, { year: 2031, quarter: 5 }, { year: '2031', quarter: 1 }]) await assert.rejects(taxByQuarter(pool, bad), TypeError);
});

test('cobros a medias: solo los que llevan varios intentos sin salir', async () => {
  const w = await purchase(store);
  await pool.query("UPDATE store_order_taxes SET tries = 2 WHERE order_id = $1", [w.orderId]);
  const mine = async () => (await unfinishedTaxes(pool)).filter((x) => x.orderId === w.orderId);
  assert.deepEqual(await mine(), []);
  await pool.query("UPDATE store_order_taxes SET tries = 3, last_error_code = 'STRIPE_UNREACHABLE' WHERE order_id = $1", [w.orderId]);
  assert.deepEqual((await mine()).map((x) => [x.state, x.error]), [['CARD', 'STRIPE_UNREACHABLE']]);
});

test('una venta con otro proveedor: su impuesto se apunta en la misma tabla, el informe lo suma y la pasada de Stripe no la toca', async () => {
  const tax = createTaxRules({ buyers: new Set(['IT']), taxed: new Set(['IT']) }).quote('IT', 2900);
  const orderId = await store.open({ provider: 'PAYPAL', tax, expiresAt: new Date('2035-01-31T00:00:00Z') });
  const set = (sql) => pool.query(`UPDATE store_order_taxes SET ${sql} WHERE order_id = $1`, [orderId]);
  const stripeSees = async () => [await store.rows.take(orderId, { token: crypto.randomUUID(), now: new Date('2036-01-01T00:00:00Z'), until: new Date('2036-01-02T00:00:00Z') }),
    (await store.rows.due({ now: new Date('2036-01-01T00:00:00Z'), limit: 1000 })).includes(orderId)];
  assert.deepEqual(await stripeSees(), [null, false]);
  await assert.rejects(set("provider = 'STRIPE'"), (e) => e.code === 'BGN04');
  await assert.rejects(set("state = 'COLLECTED', tax_payment_id = 'CAP-TAX', collected_at = '2035-01-15T00:00:00Z'"), (e) => e.code === '23514', 'never without the license');
  await set("state = 'COLLECTED', license_payment_id = 'CAP-LICENSE', tax_payment_id = 'CAP-TAX', collected_at = '2035-01-15T00:00:00Z'");
  await store.order(orderId, { status: 'PAID' });
  await store.order(orderId, { status: 'REFUNDED' });
  assert.deepEqual([(await store.row(orderId)).state, await stripeSees()], ['BACK', [null, false]]);
  await set("state = 'REFUNDED', tax_refund_id = 'REF-1', refunded_at = '2035-02-01T00:00:00Z', settled_at = now()");
  const line = { country: 'IT', rateBps: 2200, orders: 1, baseMinor: 2900, taxMinor: 638 };
  const { sales, refunds } = await taxByQuarter(pool, { year: 2035, quarter: 1 });
  assert.deepEqual([sales, refunds], [[line], [{ ...line, soldIn: '2035-Q1' }]]);
});

test('arriendo: quien lo pierde no escribe; vencido, otro lo toma', async () => {
  const w = await purchase(store);
  const at = (minutes) => new Date(w.at + minutes * MINUTE);
  const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
  const mine = await store.rows.take(w.orderId, { token: a, now: at(0), until: at(2) });
  assert.equal(await store.rows.take(w.orderId, { token: b, now: at(1), until: at(3) }), null);
  assert.ok(await store.rows.take(w.orderId, { token: b, now: at(2), until: at(4) }));
  assert.equal(await store.rows.save(mine, { problem: 'PROVIDER' }, { token: a, until: at(5), event: 'TAX_COLLECTED', evidence: { card: 'FR', billing: null } }), null);
  await store.rows.release(w.orderId, a);
  const row = await store.row(w.orderId);
  assert.deepEqual([row.lease_token, row.problem, await store.events(w.orderId), (await store.evidence(w.orderId)).card], [b, null, [], null]);
});
