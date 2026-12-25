'use strict';
// Ola 7 · la compra con impuesto dentro de la tienda, con Stripe y con PayPal, sobre el PostgreSQL desechable de `run-cloud-tests.mjs
// --integration`: las piezas reales y los proveedores de MENTIRA (helpers/store-lab.cjs). Cómo se mueven los dos cobros de Stripe, con todos sus
// fallos, está en tax-payment.*; aquí, lo que le pasa al pedido.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { createStorePublicRouter } = require('../store/routes');
const { unfinishedTaxes } = require('../store/tax-report');
const { prepareLab, hdrOf, key } = require('./helpers/catalog-copies-lab.cjs');
const { storeLab, WEB } = require('./helpers/store-lab.cjs');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
const { shop, stop } = storeLab(pool);
test.before(async () => { await applyMigrations(pool); await prepareLab(pool); });
// Cada prueba tiene sus propios proveedores falsos: la pasada no debe recoger lo que otra dejó a medias.
test.beforeEach(async () => {
  await pool.query("UPDATE store_order_taxes SET next_attempt_at = 'infinity' WHERE settled_at IS NULL");
  await pool.query('UPDATE store_orders SET check_at = NULL WHERE check_at IS NOT NULL');
});
test.after(async () => { await stop(); await pool.end(); });

const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const row = (order) => one('SELECT * FROM store_orders WHERE order_id = $1', [order.orderId]);
const taxRow = (order) => one('SELECT * FROM store_order_taxes WHERE order_id = $1', [order.orderId]);
const kinds = async (order) => (await pool.query('SELECT kind FROM store_order_events WHERE order_id = $1 ORDER BY event_seq', [order.orderId])).rows.map((r) => r.kind);
const page = async (s, order) => (await s.delivery.open({ token: s.tokenOf(order), originKey: `o-${Math.random()}` })).order;
const slots = async (s, order) => (await page(s, order)).files.map((f) => f.slot);
const DE = { country: 'de', deliverNow: true };
const taxDue = (order) => pool.query("UPDATE store_order_taxes SET next_attempt_at = now() - interval '1 second' WHERE order_id = $1 AND settled_at IS NULL", [order.orderId]);
const untouched = (table, sql) => pool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER; ${sql}; ALTER TABLE ${table} ENABLE TRIGGER USER`);
const trash = async (s, lib, beatId) => {
  const { version } = await one('SELECT version::text AS version FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId]);
  await s.m.cmd.trashBeats({ ...hdrOf(lib), idempotencyKey: key(), items: [{ beatId, expectedVersion: version }] });
};
const nothingKept = { license: 0, tax: 0, held: 0 };

// ---------- Stripe ----------
const stripeShop = (over) => shop({ buyers: 'US,MX,DE,FR,GB', sellers: 'MX', taxes: 'DE,FR,GB', ...over });
async function forSale(tiers = { PREMIUM: 4900 }, s = stripeShop()) {
  const A = await s.seller();
  return { s, A, beat: await s.forSale(A, 'Berlin', tiers) };
}
// La pasada de cada minuto con ese pedido.
const stripePass = async (s, order) => { await taxDue(order); await s.taxes.pass(); };

test('Stripe: la oferta dice el impuesto; se congela con el pedido, se paga en su página y se entrega; una página de pago falsa no vale', async () => {
  const { s, A, beat } = await forSale({ BASIC: 500, PREMIUM: 4900 });
  const offer = await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' });
  assert.deepEqual([offer.buyerCountries, offer.taxes, offer.licenses.map((l) => l.taxMinor)], [['DE', 'FR', 'GB', 'MX', 'US'],
    [{ country: 'DE', name: 'VAT', rateBps: 1900 }, { country: 'FR', name: 'VAT', rateBps: 2000 }, { country: 'GB', name: 'VAT', rateBps: 2000 }], [{ FR: 100, GB: 100 }, { DE: 931, FR: 980, GB: 980 }]]);
  await rejects(s.buy(A, beat, 'BASIC', 500, DE), 'PRICE_TOO_LOW');
  await rejects(s.buy(A, beat, 'PREMIUM', 4900, { country: 'de' }), 'INPUT_INVALID', (e) => e.detail.reason === 'DELIVER_NOW_REQUIRED');
  await rejects(s.buy(A, beat, 'PREMIUM', 4900, { ...DE, country: 'it' }), 'COUNTRY_NOT_AVAILABLE');

  const order = await s.buy(A, beat, 'PREMIUM', 4900, DE);
  assert.deepEqual([order.checkoutUrl, s.stripe.sessions], [`${WEB}${order.orderPath}`, []]);
  const waiting = await page(s, order);
  assert.deepEqual([waiting.status, waiting.amountMinor, waiting.tax, waiting.pay], ['PENDING', 4900, { name: 'VAT', country: 'DE', rateBps: 1900, taxMinor: 931 }, { publishableKey: 'pk_test_lab0123456789' }]);
  // El productor crea en su cuenta una página de pago con nuestro número de pedido: no paga nada.
  const forged = { id: 'cs_test_forged', payment_status: 'paid', amount_total: 4900, currency: 'usd', payment_intent: 'pi_forged', customer_details: { address: { country: 'US' } }, metadata: { beatgaler_order_id: order.orderId } };
  assert.deepEqual((await s.send('checkout.session.completed', forged, { account: A.account })).results.map((r) => r.outcome), ['IGNORED']);
  assert.equal((await row(order)).status, 'PENDING');

  const app = express();
  app.use(createStorePublicRouter({ services: s, isAllowedOrigin: (o) => o === WEB }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const call = async (path, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/store/v1/public/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-beatgaler-share': '1' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  const token = s.tokenOf(order);
  try {
    assert.deepEqual(await call('orders/pay/status', { token }), [200, { status: 'CARD', problem: null, action: null }]);
    assert.deepEqual([(await call('orders/pay', { token, cardId: 'nope' }))[0], (await call('orders/pay', { token: 'x'.repeat(22), cardId: 'pm_1' }))[0]], [400, 404]);
    // Una tarjeta rechazada al guardarla (402): se dice y se puede probar otra.
    assert.deepEqual(await call('orders/pay', { token, cardId: s.stripe.cards.card({ attach: 'declined' }) }), [200, { status: 'CARD', problem: 'CARD_DECLINED', action: null }]);
    // Francia también lleva impuesto, y no es el que se congeló.
    assert.equal((await call('orders/pay', { token, cardId: s.stripe.cards.card({ country: 'FR' }) }))[1].problem, 'CARD_COUNTRY');
    assert.deepEqual([(await row(order)).status, s.stripe.cards.money()], ['PENDING', nothingKept]);
    assert.deepEqual(await call('orders/pay', { token, cardId: s.stripe.cards.card({ country: 'DE', billing: 'DE' }) }), [200, { status: 'PAID', problem: null, action: null }]);
    let last = 200;
    for (let i = 0; i < 12; i++) last = (await call('orders/pay', { token, cardId: 'pm_again' }))[0];
    assert.equal(last, 429);
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  const paid = await row(order);
  assert.deepEqual([paid.status, paid.provider_payment_id, paid.card_country, paid.billing_country, paid.amount_minor], ['PAID', (await taxRow(order)).license_payment_id, 'DE', 'DE', 4900]);
  assert.deepEqual([s.stripe.cards.money(), await slots(s, order), s.mails.length], [{ license: 4900, tax: 931, held: 0 }, ['FILES:0', 'MASTER'], 1]);
  const shown = await page(s, order);
  assert.deepEqual([shown.pay, shown.tax.taxMinor, shown.countryMismatch], [undefined, 931, undefined]);
  assert.deepEqual((await kinds(order)).filter((k) => ['PAID', 'DELIVERED'].includes(k)), ['PAID', 'DELIVERED']);

  // El productor devuelve la licencia: su impuesto vuelve solo.
  const charge = { id: 'ch_1', payment_intent: paid.provider_payment_id, refunded: true, metadata: { beatgaler_order_id: order.orderId } };
  s.stripe.cards.seller.refund(paid.provider_payment_id);
  await s.send('charge.refunded', charge, { account: A.account });
  await s.taxes.pass();
  assert.deepEqual([(await row(order)).status, (await taxRow(order)).state, s.stripe.cards.money()], ['REFUNDED', 'REFUNDED', nothingKept]);
});

test('Stripe: el banco pide confirmar; quien se va sin pagar pierde la reserva y no se le cobra', async () => {
  const { s, A, beat } = await forSale({ EXCLUSIVE: 49900 });
  const order = await s.buy(A, beat, 'EXCLUSIVE', 49900, DE);
  const asked = await s.taxes.pay({ orderId: order.orderId, cardId: s.stripe.cards.card({ license: 'confirm' }) });
  assert.deepEqual([asked.status, asked.action.account], ['ACTION', A.account]);
  // Ni la pasada de pedidos viejos lo cierra por su cuenta, ni se vende a otro.
  await untouched('store_orders', `UPDATE store_orders SET created_at = now() - interval '5 days' WHERE order_id = '${order.orderId}'`);
  assert.equal(await s.store.sweep(), 0);
  await rejects(s.buy(A, beat, 'EXCLUSIVE', 49900), 'EXCLUSIVE_UNAVAILABLE');
  await untouched('store_order_taxes', `UPDATE store_order_taxes SET expires_at = now() - interval '1 minute' WHERE order_id = '${order.orderId}'`);
  await stripePass(s, order); await stripePass(s, order);
  const gone = await page(s, order);
  assert.deepEqual([gone.status, gone.pay, (await taxRow(order)).state, s.stripe.cards.money()], ['EXPIRED', undefined, 'CLOSED', nothingKept]);
  assert.equal((await s.taxes.resume({ orderId: order.orderId })).status, 'CLOSED');

  const again = await s.buy(A, beat, 'EXCLUSIVE', 49900, DE);
  const { action } = await s.taxes.pay({ orderId: again.orderId, cardId: s.stripe.cards.card({ license: 'confirm' }) });
  s.stripe.cards.bank(action.clientSecret.split('_secret')[0]);
  assert.equal((await s.taxes.resume({ orderId: again.orderId })).status, 'PAID');
  assert.deepEqual([(await row(again)).status, (await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).soldExclusive], ['PAID', true]);
});

test('Stripe: cobrada y sin poder entregarse, o segunda exclusiva: se devuelve todo, también el impuesto', async () => {
  const { s, A, beat } = await forSale();
  const order = await s.buy(A, beat, 'PREMIUM', 4900, DE);
  await trash(s, A, beat);
  await s.taxes.pay({ orderId: order.orderId, cardId: s.stripe.cards.card() });
  const between = await page(s, order);
  assert.deepEqual([between.status, between.available, between.pay], ['PAID', false, undefined]);
  for (let i = 0; i < 5; i++) await stripePass(s, order);
  assert.deepEqual([(await row(order)).status, (await row(order)).refund_state, (await taxRow(order)).state, s.stripe.cards.money()], ['REVOKED', 'DONE', 'REFUNDED', nothingKept]);
  assert.ok((await kinds(order)).includes('DELIVERY_FAILED'));

  const only = await s.forSale(A, 'Única', { EXCLUSIVE: 49900 });
  const late = await s.buy(A, only, 'EXCLUSIVE', 49900, DE);
  await pool.query("UPDATE store_exclusive_holds SET expires_at = now() - interval '1 minute' WHERE order_id = $1", [late.orderId]);
  await s.pay(await s.buy(A, only, 'EXCLUSIVE', 49900));
  await s.taxes.pay({ orderId: late.orderId, cardId: s.stripe.cards.card() });
  await stripePass(s, late);
  assert.deepEqual([(await row(late)).status, (await taxRow(late)).state, s.stripe.cards.money()], ['REVOKED', 'REFUNDED', nothingKept]);
});

test('Stripe: declara un país sin impuesto y paga desde uno que lo lleva: no se entrega y se devuelve; la tarjeta se mira antes de entregar', async () => {
  const { s, A, beat } = await forSale({ PREMIUM: 4900, EXCLUSIVE: 49900 });
  const paidWith = async (card, { billing = 'US', tier = 'PREMIUM', price = 4900 } = {}) => {
    const order = await s.buy(A, beat, tier, price);
    const [object, opts] = s.paidEvent(order, { customer_details: { address: { country: billing } } });
    s.stripe.fake.paidWith.set(object.payment_intent, card);
    await s.send('checkout.session.completed', object, opts);
    return order;
  };
  for (const [card, billing] of [['DE', 'US'], ['US', 'FR'], ['IT', 'US']]) {
    const order = await paidWith(card, { billing });
    const o = await row(order);
    assert.deepEqual([o.status, o.refund_state, o.delivered_at, o.card_country], ['REVOKED', 'DONE', null, card], `${card}/${billing}`);
    const shown = await page(s, order);
    assert.deepEqual([shown.countryMismatch, shown.files, shown.tax], [true, [], undefined]);
  }
  assert.deepEqual([s.stripe.refunds.length, s.mails.length], [3, 0]);
  // La exclusiva anulada se puede volver a vender.
  const exclusive = await paidWith('DE', { tier: 'EXCLUSIVE', price: 49900 });
  assert.equal((await row(exclusive)).status, 'REVOKED');
  // Una tarjeta de un país sin impuesto, abierto o no, sigue valiendo.
  for (const card of ['US', 'MX', 'NG']) assert.equal((await row(await paidWith(card))).status, 'PAID', card);
  assert.equal((await row(await paidWith('US', { tier: 'EXCLUSIVE', price: 49900 }))).status, 'PAID');

  // Stripe no contesta de dónde es la tarjeta: no se entrega a ciegas; se vuelve a preguntar.
  const other = await s.forSale(A, 'Otro', { BASIC: 2900 });
  const order = await s.buy(A, other, 'BASIC', 2900);
  const asks = s.stripe.paidCardCountry;
  s.stripe.paidCardCountry = async () => { throw Object.assign(new Error('down'), { code: 'NETWORK' }); };
  await s.pay(order);
  s.stripe.paidCardCountry = asks;
  assert.equal((await row(order)).status, 'PENDING');
  await s.retryNow();
  assert.equal((await row(order)).status, 'PAID');
});

test('Stripe: la licencia quedó en una cuenta sin acceso: el comprador no lee que no se le cobró y el operador la ve', async () => {
  const { s, A, beat } = await forSale();
  const order = await s.buy(A, beat, 'PREMIUM', 4900, DE);
  await pool.query("UPDATE store_order_taxes SET state = 'CLOSED', problem = 'LICENSE_UNREACHABLE', license_payment_id = 'pi_lost', settled_at = now() WHERE order_id = $1", [order.orderId]);
  await s.store.expireOrder(order.orderId, 'NOT_PAID');
  const closed = await page(s, order);
  assert.deepEqual([closed.status, closed.refund], ['EXPIRED', 'UNKNOWN']);
  assert.deepEqual((await unfinishedTaxes(pool)).filter((t) => t.orderId === order.orderId).map((t) => [t.problem, t.licensePayment]), [['LICENSE_UNREACHABLE', 'pi_lost']]);
});

test('sin poder cobrar el impuesto, esos países quedan cerrados; sin lista de impuestos, todo como siempre', async () => {
  const s = shop({ buyers: 'US,DE', sellers: 'MX', taxes: 'DE,FR', publishableKey: 'sk_test_not_public' });
  const A = await s.seller();
  const beat = await s.forSale(A, 'Berlin', { PREMIUM: 4900 });
  await rejects(s.buy(A, beat, 'PREMIUM', 4900, DE), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([(await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).buyerCountries, s.logs.filter((l) => /PUBLISHABLE_KEY/.test(l)).length], [['US'], 1]);
  const plain = shop({ buyers: 'US,DE', sellers: 'MX' });
  const B = await plain.seller();
  const other = await plain.forSale(B, 'Bonn', { PREMIUM: 4900 });
  const offer = await plain.store.offer({ handle: B.handle, beatId: other, limitKey: 'o' });
  assert.deepEqual([offer.buyerCountries, 'taxes' in offer, 'taxMinor' in offer.licenses[0]], [['DE', 'US'], false, false]);
  const order = await plain.buy(B, other, 'PREMIUM', 4900, { country: 'de' });
  assert.deepEqual([/checkout\.stripe\.test/.test(order.checkoutUrl), await taxRow(order), (await page(plain, order)).tax], [true, undefined, undefined]);
});

// ---------- PayPal ----------
const paypalId = async (order) => (await row(order)).provider_session_id;
const captures = (s) => s.pp.calls.filter((c) => /orders\/.*\/capture/.test(c.route)).length;
const refunds = (s) => s.pp.calls.filter((c) => c.route.endsWith('/refund')).map((c) => c.route.split('/').at(-2));
const captureOf = (s, id, name) => s.pp.unitOf(id, name).payments?.captures[0];
// Un pedido alemán a un productor de PayPal, aprobado por el comprador.
async function approved({ s = shop({ buyers: 'US,MX,DE,FR', paypal: 'AR', taxes: 'DE,FR' }), tier = 'PREMIUM', price = 4900, from = 'DE', ...over } = {}) {
  const A = await s.paypalSeller();
  const beat = await s.forSale(A, 'Sur', { [tier]: price });
  const order = await s.buy(A, beat, tier, price, { ...DE, ...over });
  const id = await paypalId(order);
  s.pp.approve(id, { country: from });
  return { s, A, beat, order, id, look: () => s.paypal.look(order.orderId) };
}

test('PayPal: una aprobación, dos cobros: la licencia al productor y el impuesto a la plataforma; al devolverla él, vuelve solo el impuesto', async () => {
  const { s, A, order, id, look } = await approved();
  const [license, tax] = s.pp.calls.findLast((c) => c.route === 'POST /v2/checkout/orders').body.purchase_units;
  assert.deepEqual([license.amount.value, license.payee, tax.reference_id, tax.amount, tax.payee, tax.custom_id, tax.invoice_id],
    ['49.00', { merchant_id: A.account }, 'tax', { currency_code: 'USD', value: '9.31' }, undefined, order.orderId, `${order.orderId}-tax`]);
  assert.deepEqual([(await page(s, order)).pay, (await page(s, order)).tax.taxMinor], [undefined, 931]);
  await s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id });
  let t = await taxRow(order);
  assert.deepEqual([(await row(order)).status, t.state, t.license_payment_id, t.tax_payment_id, t.settled_at !== null, captures(s), await slots(s, order)],
    ['PAID', 'COLLECTED', captureOf(s, id).id, captureOf(s, id, 'tax').id, true, 1, ['FILES:0', 'MASTER']]);
  // Los avisos de las dos capturas no cambian nada.
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id));
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id, 'tax'));
  assert.deepEqual((await kinds(order)).filter((k) => k !== 'CHECKOUT_STARTED'), ['PAID', 'DELIVERED', 'TAX_COLLECTED']);

  s.pp.settleCapture(id, 'REFUNDED');
  await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id));
  t = await taxRow(order);
  assert.deepEqual([(await row(order)).status, t.state, t.tax_refund_id !== null, refunds(s)], ['REFUNDED', 'REFUNDED', true, [t.tax_payment_id]]);
  assert.deepEqual((await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id, 'tax'))).results.map((r) => r.outcome), ['PROCESSED']);
  await look();
  assert.equal(refunds(s).length, 1);
});

test('PayPal: quien paga desde otro país con impuesto no llega a pagar, con impuesto o sin él', async () => {
  const s = shop({ buyers: 'US,MX,DE,FR', paypal: 'AR', taxes: 'DE,FR' });
  for (const [declared, from, tax] of [['de', 'FR', 'CLOSED'], ['de', null, 'CLOSED'], ['us', 'DE', undefined], ['us', 'IT', undefined]]) {
    const { order, look } = await approved({ s, country: declared, from });
    await look();
    const shown = await page(s, order);
    assert.deepEqual([shown.status, shown.countryMismatch, (await taxRow(order))?.state, captures(s)], ['EXPIRED', true, tax, 0], `${declared}/${from}`);
  }
  for (const [declared, from] of [['de', 'US'], ['us', 'US'], ['us', 'NG']]) {
    const { order, look } = await approved({ s, country: declared, from });
    await look();
    assert.equal((await row(order)).status, 'PAID', `${declared}/${from}`);
  }
  // La orden no lleva el impuesto del pedido: tampoco.
  const { order, id, look } = await approved({ s });
  s.pp.unitOf(id, 'tax').amount.value = '0.01';
  await look();
  assert.deepEqual([(await row(order)).status, (await kinds(order)).includes('PAYMENT_MISMATCH')], ['EXPIRED', true]);
});

test('PayPal: la orden de conectar la cuenta (1 USD) no se cobra tampoco si acabara anotada en un pedido con impuesto', async () => {
  const s = shop({ buyers: 'US,MX,DE,FR', paypal: 'AR', taxes: 'DE,FR' });
  const connect = s.connectId(await s.sign(await s.producer(), 'ar'));
  s.pp.approve(connect, { country: 'DE' });
  const { order, id, look } = await approved({ s });
  await untouched('store_orders', `UPDATE store_orders SET provider_session_id = '${connect}' WHERE order_id = '${order.orderId}'`);
  await look();
  await s.paypal.pass();
  assert.deepEqual([(await row(order)).status, (await taxRow(order)).state, captures(s), s.pp.orders.get(connect).status, s.pp.orders.get(id).status], ['EXPIRED', 'CLOSED', 0, 'APPROVED', 'APPROVED']);
});

test('PayPal: cada parte por su cuenta: la licencia manda en la entrega; si no se cobra, el impuesto vuelve', async () => {
  const s = shop({ buyers: 'US,MX,DE,FR', paypal: 'AR', taxes: 'DE,FR' });
  // La orden dice COMPLETED y nuestro impuesto está cobrado, pero la licencia sigue en revisión.
  const slow = await approved({ s });
  s.pp.script.push({ license: 'PENDING', tax: 'COMPLETED' });
  await slow.look();
  assert.deepEqual([(await row(slow.order)).status, (await taxRow(slow.order)).state, (await slots(s, slow.order))], ['PENDING', 'FORWARD', []]);
  s.pp.settleCapture(slow.id, 'DECLINED');
  await s.paypalNotice('PAYMENT.CAPTURE.DECLINED', s.pp.captureResource(slow.id));
  assert.deepEqual([(await row(slow.order)).status, (await taxRow(slow.order)).state, captureOf(s, slow.id, 'tax').status], ['EXPIRED', 'CLOSED', 'REFUNDED']);

  const fine = await approved({ s });
  s.pp.script.push({ license: 'PENDING', tax: 'COMPLETED' });
  await fine.look();
  s.pp.settleCapture(fine.id, 'COMPLETED');
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(fine.id));
  assert.deepEqual([(await row(fine.order)).status, (await taxRow(fine.order)).state], ['PAID', 'COLLECTED']);

  // Al revés: se entrega ya, y el impuesto se apunta cuando entra.
  const late = await approved({ s });
  s.pp.script.push({ license: 'COMPLETED', tax: 'PENDING' });
  await late.look();
  assert.deepEqual([(await row(late.order)).status, (await taxRow(late.order)).state, (await taxRow(late.order)).collected_at], ['PAID', 'FORWARD', null]);
  s.pp.settleCapture(late.id, 'COMPLETED', 'tax');
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(late.id, 'tax'));
  assert.equal((await taxRow(late.order)).state, 'COLLECTED');

  // Devuelta con nuestro impuesto aún en revisión: se devuelve en cuanto entra, por la pasada.
  const both = await approved({ s });
  s.pp.script.push({ license: 'COMPLETED', tax: 'PENDING' });
  await both.look();
  s.pp.settleCapture(both.id, 'REFUNDED');
  await both.look();
  assert.deepEqual([(await row(both.order)).status, (await taxRow(both.order)).state], ['REFUNDED', 'BACK']);
  s.pp.settleCapture(both.id, 'COMPLETED', 'tax');
  await taxDue(both.order);
  await s.paypal.pass();
  assert.deepEqual([(await taxRow(both.order)).state, captureOf(s, both.id, 'tax').status], ['CLOSED', 'REFUNDED']);

  // Entregada y con el impuesto rechazado: no hay marcha atrás; lo ve el operador.
  const owed = await approved({ s });
  s.pp.script.push({ license: 'COMPLETED', tax: 'DECLINED' });
  await owed.look(); await owed.look(); await owed.look();
  assert.equal((await row(owed.order)).status, 'PAID');
  assert.deepEqual((await unfinishedTaxes(pool)).filter((x) => x.orderId === owed.order.orderId).map((x) => [x.provider, x.state, x.problem]), [['PAYPAL', 'FORWARD', 'TAX_NOT_CHARGED']]);
});

test('PayPal: sin aprobar se cierra; una devolución cortada se repite; una disputa sobre el impuesto no quita la licencia', async () => {
  const s = shop({ buyers: 'US,MX,DE,FR', paypal: 'AR', taxes: 'DE,FR' });
  const idle = await approved({ s });
  s.pp.orders.get(idle.id).status = 'VOIDED';
  await idle.look();
  assert.deepEqual([(await row(idle.order)).status, (await taxRow(idle.order)).state, captures(s)], ['EXPIRED', 'CLOSED', 0]);

  // Pierde la disputa de la licencia: el impuesto vuelve, aunque PayPal no conteste a la primera.
  const lost = await approved({ s });
  await lost.look();
  const at = (min) => new Date(Date.now() + min * 60_000).toISOString();
  await s.paypalNotice('CUSTOMER.DISPUTE.CREATED', s.pp.disputeResource(lost.id, { update_time: at(1) }));
  assert.equal((await taxRow(lost.order)).state, 'COLLECTED');
  await s.paypalNotice('CUSTOMER.DISPUTE.RESOLVED', s.pp.disputeResource(lost.id, { status: 'RESOLVED', update_time: at(2), dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } }));
  assert.deepEqual([(await row(lost.order)).status, (await taxRow(lost.order)).state], ['REVOKED', 'BACK']);
  s.pp.state.down = true;
  await s.paypal.pass();
  assert.deepEqual([(await taxRow(lost.order)).state, refunds(s)], ['BACK', []]);
  s.pp.state.down = false;
  await taxDue(lost.order);
  await s.paypal.pass();
  assert.deepEqual([(await taxRow(lost.order)).state, refunds(s).length], ['REFUNDED', 1]);

  // Sobre nuestra parte, abierta, perdida o retirada por el banco: la licencia sigue y lo ve el operador.
  for (const how of ['dispute', 'reversed']) {
    const mine = await approved({ s });
    await mine.look();
    const { id } = captureOf(s, mine.id, 'tax');
    const about = (over) => s.pp.disputeResource(mine.id, { disputed_transactions: [{ seller_transaction_id: id }], ...over });
    if (how === 'dispute') {
      await s.paypalNotice('CUSTOMER.DISPUTE.CREATED', about({ update_time: at(1) }));
      assert.equal((await row(mine.order)).status, 'PAID');
      await s.paypalNotice('CUSTOMER.DISPUTE.RESOLVED', about({ status: 'RESOLVED', update_time: at(2), dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } }));
    } else await s.paypalNotice('PAYMENT.CAPTURE.REVERSED', s.pp.refundResource(mine.id, 'tax'));
    assert.deepEqual([(await row(mine.order)).status, await slots(s, mine.order)], ['PAID', ['FILES:0', 'MASTER']], how);
    assert.deepEqual((await unfinishedTaxes(pool)).filter((x) => x.orderId === mine.order.orderId).map((x) => x.problem), ['TAX_REVERSED'], how);
  }
});
