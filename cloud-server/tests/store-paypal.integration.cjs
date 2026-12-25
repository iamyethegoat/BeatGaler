'use strict';
// Ola 7 · PayPal como segundo proveedor de la tienda, sobre el PostgreSQL desechable de `run-cloud-tests.mjs --integration`: las piezas
// reales y un PayPal de MENTIRA (helpers/paypal-fake.cjs). Prueba lo que hace BeatGaler con lo que PayPal documenta, no a PayPal.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { buildStoreServices } = require('../store');
const { storeIssues } = require('../store/operator-reports');
const { createStorePublicRouter } = require('../store/routes');
const { crossUserLiveRefs } = require('../catalog/purge');
const { prepareLab, hdrOf, nativeLibrary, key } = require('./helpers/catalog-copies-lab.cjs');
const { testKeyring } = require('./helpers/catalog-file-keys.cjs');
const { storeLab, WEB } = require('./helpers/store-lab.cjs');
const { payerId } = require('./helpers/paypal-fake.cjs');
const { createPaypalClient } = require('../store/paypal');
const { createModerationCli } = require('../operator/moderation-cli');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
const { shop, stop } = storeLab(pool);
test.before(async () => { await applyMigrations(pool); await prepareLab(pool); });
test.after(async () => { await stop(); await pool.end(); });

const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const row = (order) => one('SELECT * FROM store_orders WHERE order_id = $1', [order.orderId]);
const kinds = async (order) => (await pool.query('SELECT kind FROM store_order_events WHERE order_id = $1 ORDER BY event_seq', [order.orderId])).rows.map((r) => r.kind);
// Lo que el productor tiene que devolver, según su Inbox.
const refundNotices = async (lib) => (await pool.query("SELECT ref_id, subject_json FROM social_notifications WHERE user_id = $1 AND kind = 'SALE'", [lib.userId])).rows.filter((n) => JSON.parse(n.subject_json).refund).map((n) => n.ref_id);
const shown = async (s, order) => (await s.delivery.open({ token: s.tokenOf(order), originKey: `o-${Math.random()}` })).order;
const paypalId = async (order) => (await row(order)).provider_session_id;
const captures = (s) => s.pp.countOf('/capture');
const slots = async (s, order) => (await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order.files.map((f) => f.slot);
const due = (order) => pool.query('UPDATE store_orders SET check_at = now() WHERE order_id = $1', [order.orderId]);
// Lo que hace la pasada de cada minuto con ese pedido.
const passOn = async (s, order) => { await due(order); await s.paypal.pass(); };
const age = async (order, interval) => pool.query(`ALTER TABLE store_orders DISABLE TRIGGER USER; UPDATE store_orders SET created_at = now() - interval '${interval}' WHERE order_id = '${order.orderId}'; ALTER TABLE store_orders ENABLE TRIGGER USER`);
const trash = async (s, lib, beatId) => {
  const { version } = await one('SELECT version::text AS version FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId]);
  await s.m.cmd.trashBeats({ ...hdrOf(lib), idempotencyKey: key(), items: [{ beatId, expectedVersion: version }] });
};
// Un productor de PayPal con un beat a la venta y un pedido ya aprobado por el comprador, sin cobrar.
async function approved(tier = 'PREMIUM', price = 4900, s = shop({ paypal: 'AR,CO' })) {
  const A = await s.paypalSeller();
  const beat = await s.forSale(A, 'Sur', { [tier]: price });
  const order = await s.buy(A, beat, tier, price);
  const id = await paypalId(order);
  s.pp.approve(id);
  return { s, A, beat, order, id };
}

test('conectar: firma, aprueba en PayPal y vuelve; vale una vez y solo la orden de ese usuario; una cuenta, una tienda', async () => {
  const s = shop({ paypal: 'AR,CO,MX' });
  const A = await s.producer(); const Z = await s.producer();
  const status = await s.store.sellerStatus({ userId: A.userId });
  assert.deepEqual([status.sellerCountries, status.paypalCountries, status.paymentsConfigured], [['AR', 'CO', 'MX', 'US'], ['AR', 'CO'], true], 'in both lists, Stripe wins');

  const id = s.connectId(await s.sign(A, 'ar'));
  const asked = s.pp.calls.find((c) => c.route === 'POST /v2/checkout/orders').body;
  const context = asked.payment_source.paypal.experience_context;
  assert.deepEqual([asked.purchase_units.map((u) => [u.amount, u.payee, u.custom_id]), context.user_action, context.shipping_preference, context.landing_page, context.return_url, context.cancel_url],
    [[[{ currency_code: 'USD', value: '1.00' }, undefined, undefined]], 'CONTINUE', 'NO_SHIPPING', 'LOGIN', `${WEB}/?store=paypal-return`, `${WEB}/?store=paypal-canceled`]);
  assert.equal((await s.store.sellerStatus({ userId: A.userId })).seller, null, 'signing alone opens nothing');
  const account = s.pp.approve(id, { country: 'AR' });
  await rejects(s.store.finishPaypal({ userId: Z.userId }), 'PAYPAL_CONNECT_EXPIRED'); // otra persona no tiene ninguna orden que leer
  const twice = await Promise.allSettled([1, 2].map(() => s.store.finishPaypal({ userId: A.userId })));
  const done = twice.find((r) => r.status === 'fulfilled').value;
  assert.deepEqual([done.seller.state, done.seller.provider, done.seller.country, done.seller.legalName], ['READY', 'PAYPAL', 'AR', 'Ana Seller']);
  assert.deepEqual(twice.filter((r) => r.status === 'rejected').map((r) => r.reason.code), ['PAYPAL_CONNECT_EXPIRED'], 'single use');
  const saved = await one('SELECT provider_account_id, terms_version, signed_ip, signed_ua FROM store_sellers WHERE user_id = $1', [A.userId]);
  assert.deepEqual(saved, { provider_account_id: account, terms_version: status.sellerTerms.version, signed_ip: '198.51.100.7', signed_ua: 'seller-agent' });
  assert.deepEqual([(await s.sign(A, 'ar')).url, (await s.store.refreshSeller({ userId: A.userId })).seller.state, s.stripe.accounts.length], [null, 'READY', 0], 'signing again goes nowhere and Stripe is never asked');

  // La misma cuenta de PayPal no abre otra tienda… hasta que la primera se cierra.
  const again = async () => { s.pp.approve(s.connectId(await s.sign(Z, 'co')), { account, country: 'CO' }); return s.store.finishPaypal({ userId: Z.userId }); };
  await rejects(again(), 'ACCOUNT_IN_USE');
  await pool.query('SELECT store_close_seller($1)', [A.userId]);
  assert.equal((await again()).seller.state, 'READY');
  // El país decide el proveedor: MX está en las dos listas y va por Stripe.
  assert.match((await s.sign(await s.producer(), 'mx')).url, /connect\.stripe\.test/);
  await rejects(s.sign(await s.producer(), 'fr'), 'COUNTRY_NOT_AVAILABLE');
});

test('conectar: solo una cuenta de PayPal verificada y del país declarado; lo demás se dice y no abre nada', async () => {
  const s = shop({ paypal: 'AR,CO' });
  const Z = await s.producer();
  const attempt = async (approve) => { const id = s.connectId(await s.sign(Z, 'ar')); approve(id); return s.store.finishPaypal({ userId: Z.userId }); };
  const cases = {
    NOT_APPROVED: () => {},
    NO_ACCOUNT: (id) => s.pp.approve(id, { country: 'AR', guest: true }),
    NOT_VERIFIED: (id) => s.pp.approve(id, { country: 'AR', status: 'UNVERIFIED' }),
    OTHER_COUNTRY: (id) => s.pp.approve(id, { country: 'CO' }), // abierto, pero no es el que declaró
  };
  for (const [reason, approve] of Object.entries(cases)) await rejects(attempt(approve), 'PAYPAL_NOT_CONNECTED', (e) => e.detail.reason === reason);
  await rejects(attempt((id) => { s.pp.approve(id, { country: 'AR' }); delete s.pp.orders.get(id).payer.payer_id; }), 'PAYPAL_NOT_CONNECTED', (e) => e.detail.reason === 'NO_ACCOUNT');
  await rejects(attempt((id) => { s.pp.approve(id, { country: 'AR' }); delete s.pp.orders.get(id).payer.address; }), 'PAYPAL_NOT_CONNECTED', (e) => e.detail.reason === 'OTHER_COUNTRY');
  assert.equal((await s.store.sellerStatus({ userId: Z.userId })).seller, null);
  // PayPal no contesta: nada se pierde, y volver a preguntar conecta la misma aprobación. Una vez.
  const Y = await s.producer();
  s.pp.approve(s.connectId(await s.sign(Y, 'ar')), { country: 'AR' });
  s.pp.state.down = true;
  for (let i = 0; i < 2; i++) await rejects(s.store.finishPaypal({ userId: Y.userId }), 'PAYMENT_PROVIDER_UNAVAILABLE');
  s.pp.state.down = false;
  assert.equal((await s.store.finishPaypal({ userId: Y.userId })).seller.state, 'READY');
  await rejects(s.store.finishPaypal({ userId: Y.userId }), 'PAYPAL_CONNECT_EXPIRED');
  // Tarde: no vale aunque esté aprobada. Y empezar otra vez deja sin valor la orden anterior.
  s.pp.approve(s.connectId(await s.sign(Z, 'ar')), { country: 'AR' });
  await pool.query("UPDATE store_paypal_connects SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [Z.userId]);
  await rejects(s.store.finishPaypal({ userId: Z.userId }), 'PAYPAL_CONNECT_EXPIRED');
  const first = s.connectId(await s.sign(Z, 'ar')); await s.sign(Z, 'ar');
  s.pp.approve(first, { country: 'AR' });
  await rejects(s.store.finishPaypal({ userId: Z.userId }), 'PAYPAL_NOT_CONNECTED', (e) => e.detail.reason === 'NOT_APPROVED');
  assert.deepEqual([(await s.store.sellerStatus({ userId: Z.userId })).seller, captures(s)], [null, 0]);
});

test('la orden de conectar no se cobra nunca: ni al volver, ni por un aviso, ni en la pasada, ni aunque acabara anotada en un pedido', async () => {
  const s = shop({ paypal: 'AR' });
  const A = await s.producer();
  const id = s.connectId(await s.sign(A, 'ar'));
  s.pp.approve(id, { country: 'AR' });
  const approvedNotice = async () => (await s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id })).results.map((r) => r.outcome);
  assert.deepEqual(await approvedNotice(), ['IGNORED']); // antes de volver…
  await s.paypal.pass(); await s.store.sweep();
  assert.equal((await s.store.finishPaypal({ userId: A.userId })).seller.state, 'READY');
  assert.deepEqual(await approvedNotice(), ['IGNORED']); // …y después
  await s.paypal.pass();
  assert.deepEqual([captures(s), s.pp.orders.get(id).status], [0, 'APPROVED']);

  // Un pedido de verdad por 1.00 cuya orden fuera, por error, la de conectar: no es ese pedido y se cierra sin cobrar.
  const beat = await s.forSale(A, 'Sur', { BASIC: 100 });
  const order = await s.buy(A, beat, 'BASIC', 100);
  await pool.query('ALTER TABLE store_orders DISABLE TRIGGER USER');
  await pool.query('UPDATE store_orders SET provider_session_id = $2 WHERE order_id = $1', [order.orderId, id]);
  await pool.query('ALTER TABLE store_orders ENABLE TRIGGER USER');
  await passOn(s, order);
  assert.deepEqual([(await row(order)).status, captures(s), s.pp.orders.get(id).status], ['EXPIRED', 0, 'APPROVED']);
});

test('PayPal apagado: con la lista vacía nada de PayPal existe; sin claves válidas la tienda arranca y Stripe sigue igual', async () => {
  const s = shop();
  const N = await s.producer();
  await rejects(s.sign(N, 'ar'), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([(await s.store.sellerStatus({ userId: N.userId })).paypalCountries, s.paypal, s.pp.calls.length], [[], null, 0]);
  await rejects(s.store.finishPaypal({ userId: N.userId }), 'STORE_PAYMENTS_UNAVAILABLE');
  const boot = (env) => { const logs = []; const svc = buildStoreServices({ pool, authority: s.m.a, keyring: testKeyring(), fileKeys: s.m.fileKeys, webOrigin: WEB, env, log: (l) => logs.push(l) }); svc.stop(); return [svc.paymentsConfigured, svc.paypal !== null, logs.length, /client-secret-0123/.test(logs.join())]; };
  const keys = { PAYPAL_CLIENT_ID: 'client-id-0123456789abcdef', PAYPAL_CLIENT_SECRET: 'client-secret-0123456789abcdef', PAYPAL_WEBHOOK_ID: 'WH0TEST1234567890' };
  assert.deepEqual([boot(keys), boot({ BEATGALER_STORE_PAYPAL_COUNTRIES: 'AR' }), boot({ BEATGALER_STORE_PAYPAL_COUNTRIES: 'AR', ...keys, PAYPAL_WEBHOOK_ID: '' }), boot({ BEATGALER_STORE_PAYPAL_COUNTRIES: 'AR', ...keys })],
    [[false, false, 0, false], [false, false, 1, false], [false, false, 1, false], [true, true, 0, false]]);
  // Quien ya vendía con PayPal deja de vender si su país sale de la lista; no pasa a Stripe.
  const { A, beat } = await approved();
  const closed = shop({ sellers: 'MX,AR' });
  assert.equal((await closed.store.sellerStatus({ userId: A.userId })).seller.state, 'COUNTRY_NOT_AVAILABLE');
  await rejects(closed.buy(A, beat, 'PREMIUM', 4900), 'NOT_FOR_SALE');
});

test('compra feliz: aprobar no cobra; el aviso cobra una vez, entrega, avisa y manda el correo; el dinero va a la cuenta del productor', async () => {
  const s = shop({ paypal: 'AR' });
  const A = await s.paypalSeller();
  const beat = await s.forSale(A, 'Sur', { PREMIUM: 4900 });
  const order = await s.buy(A, beat, 'PREMIUM', 4900);
  assert.match(order.checkoutUrl, /^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=/);
  const id = await paypalId(order);
  const sent = s.pp.calls.findLast((c) => c.route === 'POST /v2/checkout/orders').body;
  assert.deepEqual([sent.intent, sent.purchase_units[0].payee, sent.purchase_units[0].amount, sent.purchase_units[0].custom_id, sent.purchase_units[0].invoice_id],
    ['CAPTURE', { merchant_id: A.account }, { currency_code: 'USD', value: '49.00' }, order.orderId, order.orderId]);
  assert.deepEqual(sent.payment_source.paypal.experience_context, { brand_name: 'BeatGaler', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW', landing_page: 'GUEST_CHECKOUT', return_url: `${WEB}${order.orderPath}`, cancel_url: `${WEB}${order.orderPath}?canceled=1` });
  // Mirarlo antes de que apruebe no hace nada.
  await s.paypal.look(order.orderId);
  assert.deepEqual([(await row(order)).status, captures(s)], ['PENDING', 0]);

  s.pp.approve(id);
  assert.equal((await row(order)).status, 'PENDING');
  assert.deepEqual((await s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id, status: 'APPROVED' })).results.map((r) => r.outcome), ['PROCESSED']);
  const paid = await row(order);
  assert.deepEqual([paid.status, paid.provider, paid.billing_country, paid.provider_payment_id, paid.delivered_at !== null, paid.fee_minor], ['PAID', 'PAYPAL', 'US', s.pp.unitOf(id).payments.captures[0].id, true, 0]);
  assert.deepEqual([await slots(s, order), captures(s), s.mails.length], [['FILES:0', 'MASTER'], 1, 1]);
  assert.deepEqual(await kinds(order), ['CHECKOUT_STARTED', 'PAID', 'DELIVERED']);
  // El aviso de la captura, repetido y tarde, y la pasada: nada cambia.
  const done = s.pp.captureResource(id);
  const first = await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', done, { id: 'WH-SAME-1' });
  const twice = await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', done, { id: 'WH-SAME-1' });
  await passOn(s, order);
  assert.deepEqual([first.received.duplicate, twice.received.duplicate, captures(s), s.mails.length, (await kinds(order)).length], [false, true, 1, 1, 3]);
  // De los avisos no se guarda nada del comprador; Stripe no se enteró de nada.
  assert.equal((await one("SELECT string_agg(payload::text, '') AS p FROM store_webhook_events WHERE event_type LIKE 'PAYMENT.%' OR event_type LIKE 'CHECKOUT.%'")).p.match(/buyer\.invalid|"US"/), null);
  assert.deepEqual([s.stripe.sessions, s.stripe.refunds], [[], []]);
  assert.deepEqual((await s.store.sales({ userId: A.userId })).sales.map((x) => [x.orderId, x.status]), [[order.orderId, 'PAID']]);
});

test('aprueba y cierra la pestaña: la pasada lo cobra; sin aprobar en 3 horas, o anulado, se cierra sin cobrar', async () => {
  const { s, A, beat, order } = await approved();
  assert.ok((await row(order)).check_at, 'the pass will look at it');
  await passOn(s, order);
  assert.deepEqual([(await row(order)).status, captures(s)], ['PAID', 1]);
  await passOn(s, order);
  assert.ok((await row(order)).check_at > new Date(Date.now() + 23 * 3_600_000), 'a paid one is looked at from day to day');

  const idle = await s.buy(A, beat, 'PREMIUM', 4900);
  await age(idle, '2 hours');
  await passOn(s, idle);
  assert.equal((await row(idle)).status, 'PENDING');
  assert.ok((await row(idle)).check_at > new Date(Date.now() + 25 * 60_000), 'less often as it gets older');
  await age(idle, '4 hours');
  await passOn(s, idle);
  assert.equal((await row(idle)).status, 'EXPIRED');
  const voided = await s.buy(A, beat, 'PREMIUM', 4900);
  s.pp.orders.get(await paypalId(voided)).status = 'VOIDED';
  await passOn(s, voided);
  assert.deepEqual([(await row(voided)).status, captures(s)], ['EXPIRED', 1]);
  // Volver a pagar es otro pedido, y el barrido de Stripe no toca los de PayPal.
  const old = await s.buy(A, beat, 'PREMIUM', 4900);
  await age(old, '5 days');
  assert.deepEqual([await s.store.sweep(), (await row(old)).status], [0, 'PENDING']);
});

test('vuelve a la página del pedido (HTTP): la primera consulta cobra; el aviso exige la firma que PayPal da por buena', async () => {
  const { s, order, id } = await approved();
  const app = express();
  app.use(createStorePublicRouter({ services: s, isAllowedOrigin: (o) => o === WEB }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const call = (path, body, headers) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  try {
    const open = async () => (await (await call('/store/v1/public/orders/open', JSON.stringify({ token: s.tokenOf(order) }), { 'x-beatgaler-share': '1' })).json()).order;
    assert.equal((await open()).status, 'PENDING');
    await s.paypal.look(order.orderId); // espera a la consulta que la página puso en marcha
    assert.deepEqual([(await open()).status, captures(s)], ['PAID', 1]);

    const good = s.pp.notice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id));
    const forged = s.pp.notice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id), { sig: 'sig-forged' });
    const send = async (n, body = n.rawBody, headers = n.headers) => (await call('/webhooks/paypal', body, headers)).status;
    assert.deepEqual([await send(good), await send(good), await send(forged), await send(good, good.rawBody, {}), await send(good, 'not json')], [200, 200, 400, 400, 400]);
    // PayPal recibe de vuelta el cuerpo exacto, byte a byte.
    assert.ok(s.pp.calls.find((c) => c.route.endsWith('verify-webhook-signature')).raw.endsWith(`"webhook_event":${good.rawBody}}`));
    // PayPal no contesta: no se da por buena ni por mala; PayPal lo volverá a mandar.
    s.pp.state.down = true;
    assert.equal(await send(s.pp.notice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id))), 500);
    s.pp.state.down = false;
    assert.equal((await row(order)).status, 'PAID');
    // Basura a montones: ni una llamada a PayPal ni cupo gastado; un aviso bueno sigue entrando.
    const asked = () => s.pp.countOf('verify-webhook-signature');
    const before = asked();
    const junk = [{}, { ...good.headers, 'paypal-cert-url': 'https://paypal.com.evil.invalid/c' }, { ...good.headers, 'paypal-transmission-time': 'now' }];
    for (let i = 0; i < 330; i++) await rejects(s.webhooks.receive('PAYPAL', { rawBody: good.rawBody, headers: junk[i % 3], originKey: 'flood' }), 'SIGNATURE_INVALID');
    assert.deepEqual([asked() - before, await send(good)], [0, 200]);
    // Con forma pero falsos: su origen se queda sin cupo y los demás siguen.
    let last; let n = 0;
    do last = await send(s.pp.notice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id), { sig: 'sig-forged' })); while (last === 400 && ++n < 200);
    assert.deepEqual([last, n < 101], [429, true]);
    assert.equal((await s.webhooks.receive('PAYPAL', { ...good, originKey: 'paypal' })).duplicate, true);
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  const off = express();
  off.use(createStorePublicRouter({ services: shop() }));
  const plain = off.listen(0, '127.0.0.1');
  await new Promise((r) => plain.once('listening', r));
  try { assert.equal((await fetch(`http://127.0.0.1:${plain.address().port}/webhooks/paypal`, { method: 'POST', body: '{}' })).status, 404); } finally { plain.closeAllConnections(); await new Promise((r) => plain.close(r)); }
});

test('cobro repetido, simultáneo o con la red cortada: se cobra una sola vez y se entrega una sola vez', async () => {
  const { s, order, id } = await approved();
  await Promise.all([s.paypal.look(order.orderId), s.paypal.look(order.orderId), s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id }), passOn(s, order)]);
  assert.deepEqual([(await row(order)).status, captures(s), s.mails.length, await kinds(order)], ['PAID', 1, 1, ['CHECKOUT_STARTED', 'PAID', 'DELIVERED']]);

  // PayPal cobró y la respuesta se perdió: la orden lo dice y no se vuelve a pedir.
  const cut = await approved('PREMIUM', 4900, s);
  s.pp.script.push('CUT_AFTER');
  await s.paypal.look(cut.order.orderId);
  assert.deepEqual([(await row(cut.order)).status, captures(s)], ['PAID', 2]);

  // No llegó a cobrar: no se entrega, y el siguiente intento repite la MISMA petición.
  const lost = await approved('PREMIUM', 4900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(lost.order.orderId), 'NETWORK');
  const between = await row(lost.order);
  assert.deepEqual([between.status, between.capture_state, between.delivered_at], ['PENDING', 'CAPTURING', null]);
  await passOn(s, lost.order);
  assert.equal((await row(lost.order)).status, 'PAID');
  const keys = s.pp.calls.filter((c) => c.route.endsWith(`${lost.id}/capture`)).map((c) => c.headers['paypal-request-id']);
  assert.deepEqual(keys, Array(2).fill(`bg-capture-${lost.order.orderId}`));

  // PayPal caído del todo al preguntar: el pedido espera, aunque pasen las horas; no se da por no cobrado.
  const dark = await approved('PREMIUM', 4900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(dark.order.orderId), 'NETWORK');
  await age(dark.order, '6 hours');
  s.pp.state.down = true;
  await passOn(s, dark.order);
  assert.equal((await row(dark.order)).status, 'PENDING');
  s.pp.state.down = false;
  const kept = s.pp.orders.get(dark.id); s.pp.orders.delete(dark.id);
  await passOn(s, dark.order);
  assert.equal((await row(dark.order)).status, 'PENDING', 'asked for and unreadable: nobody closes it');
  s.pp.orders.set(dark.id, kept);
  await passOn(s, dark.order);
  assert.equal((await row(dark.order)).status, 'PAID');

  // Un cobro bueno de más queda anotado, una vez.
  s.pp.unitOf(id).payments.captures.push(s.pp.capture(s.pp.unitOf(id), 'COMPLETED'));
  await passOn(s, order); await passOn(s, order);
  assert.deepEqual((await kinds(order)).filter((k) => k === 'DUPLICATE_PAYMENT'), ['DUPLICATE_PAYMENT']);
});

test('lo aprobado no es el pedido (importe, moneda, cuenta u otro pedido): no se cobra y se cierra', async () => {
  const s = shop({ paypal: 'AR' });
  const A = await s.paypalSeller();
  const beat = await s.forSale(A, 'Sur', { BASIC: 2900 });
  const cases = { AMOUNT: (u) => { u.amount.value = '29.01'; }, CURRENCY: (u) => { u.amount.currency_code = 'EUR'; }, ACCOUNT: (u) => { u.payee.merchant_id = payerId(); }, ORDER: (u) => { u.custom_id = '11111111-1111-4111-8111-111111111111'; } };
  for (const [field, spoil] of Object.entries(cases)) {
    const order = await s.buy(A, beat, 'BASIC', 2900);
    const id = await paypalId(order);
    spoil(s.pp.unitOf(id)); s.pp.approve(id);
    await s.paypal.look(order.orderId);
    assert.deepEqual([(await row(order)).status, (await kinds(order)).includes('PAYMENT_MISMATCH'), captures(s)], ['EXPIRED', true, 0], field);
    assert.equal((await one("SELECT detail_json FROM store_order_events WHERE order_id = $1 AND kind = 'PAYMENT_MISMATCH'", [order.orderId])).detail_json, JSON.stringify({ field }));
  }
  // Y si lo COBRADO no es lo pedido: no se entrega, y lo ve el operador.
  const { order, id } = await approved('PREMIUM', 4900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(order.orderId), 'NETWORK');
  s.pp.unitOf(id).payments = { captures: [s.pp.capture(s.pp.unitOf(id), 'COMPLETED', { amount: { currency_code: 'USD', value: '1.00' } })] };
  await passOn(s, order); await passOn(s, order);
  const odd = await row(order);
  assert.deepEqual([odd.status, odd.capture_state, odd.delivered_at, (await kinds(order)).filter((k) => k === 'PAYMENT_MISMATCH').length], ['PENDING', 'MISMATCH', null, 1]);
  assert.deepEqual((await storeIssues(pool)).openCaptures.filter((x) => x.orderId === order.orderId).map((x) => [x.state, x.session]), [['MISMATCH', id]]);
  // Una orden con otra unidad delante (otro cobro, para otra cuenta) no confunde: se mira la del productor.
  const two = await s.buy(A, beat, 'BASIC', 2900);
  const twoId = await paypalId(two);
  s.pp.orders.get(twoId).purchase_units.unshift({ reference_id: 'other', amount: { currency_code: 'USD', value: '5.51' }, payee: { merchant_id: payerId() } });
  s.pp.approve(twoId);
  // Como en el sandbox: la orden dice COMPLETED y la otra unidad está cobrada, pero la captura del productor sigue PENDING.
  s.pp.script.push('PENDING');
  await s.paypal.look(two.orderId);
  const both = s.pp.orders.get(twoId);
  both.purchase_units[0].payments.captures[0].status = 'COMPLETED';
  await s.paypal.look(two.orderId);
  assert.deepEqual([both.status, (await row(two)).status, (await row(two)).delivered_at], ['COMPLETED', 'PENDING', null]);
  s.pp.settleCapture(twoId, 'COMPLETED');
  await s.paypal.look(two.orderId);
  assert.deepEqual([(await row(two)).status, (await row(two)).provider_payment_id], ['PAID', s.pp.unitOf(twoId).payments.captures[0].id]);
});

test('PENDING: ni se entrega ni se cierra; si PayPal lo aprueba, se entrega; si lo rechaza, se cierra y suelta la exclusiva', async () => {
  const { s, A, beat, order, id } = await approved('EXCLUSIVE', 49900);
  s.pp.script.push('PENDING');
  await s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id });
  const review = await row(order);
  assert.deepEqual([review.status, review.capture_state, review.delivered_at, captures(s)], ['PENDING', 'REVIEW', null, 1]);
  const page = (await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order;
  assert.deepEqual([page.status, page.review, page.available, page.files], ['PENDING', true, false, []]);
  await rejects(s.delivery.access({ token: s.tokenOf(order), slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  // Días después sigue reservada: ni se cobra otra vez, ni se cierra, ni se vende a otro. El vendedor puede hasta borrar su cuenta.
  await age(order, '6 days');
  await passOn(s, order);
  await rejects(s.buy(A, beat, 'EXCLUSIVE', 49900), 'EXCLUSIVE_UNAVAILABLE');
  assert.equal((await storeIssues(pool)).openCaptures.some((x) => x.orderId === order.orderId && x.state === 'REVIEW'), true);
  await pool.query('SELECT store_close_seller($1)', [A.userId]);
  assert.deepEqual([(await row(order)).status, captures(s)], ['PENDING', 1]);
  s.pp.settleCapture(id, 'COMPLETED');
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id));
  assert.deepEqual([(await row(order)).status, await slots(s, order), captures(s)], ['PAID', ['FILES:0', 'MASTER'], 1]);

  for (const [status, type] of [['DECLINED', 'PAYMENT.CAPTURE.DECLINED'], ['FAILED', 'PAYMENT.CAPTURE.DENIED']]) {
    const no = await approved('EXCLUSIVE', 49900, s);
    s.pp.script.push('PENDING');
    await s.paypal.look(no.order.orderId);
    s.pp.settleCapture(no.id, status);
    await s.paypalNotice(type, s.pp.captureResource(no.id));
    assert.deepEqual([(await row(no.order)).status, await slots(s, no.order)], ['EXPIRED', []], status);
    assert.deepEqual((await pool.query('SELECT DISTINCT state FROM catalog_key_holds WHERE holder_user_id = $1', [`order:${no.order.orderId}`])).rows, [{ state: 'RELEASED' }]);
    assert.ok((await s.buy(no.A, no.beat, 'EXCLUSIVE', 49900)).orderId, 'it can be sold again');
  }
});

test('PayPal rechaza el cobro: se cierra sin entregar; un error pasajero se reintenta', async () => {
  const s = shop({ paypal: 'AR' });
  for (const [status, code] of [[422, 'INSTRUMENT_DECLINED'], [422, 'DOMESTIC_TRANSACTION_REQUIRED'], [403, 'PAYEE_NOT_CONSENTED'], [422, 'PAYEE_ACCOUNT_RESTRICTED']]) {
    const { order } = await approved('BASIC', 2900, s);
    s.pp.script.push({ status, code });
    await s.paypal.look(order.orderId);
    assert.deepEqual([(await row(order)).status, (await one("SELECT detail_json FROM store_order_events WHERE order_id = $1 AND kind = 'EXPIRED'", [order.orderId])).detail_json], ['EXPIRED', JSON.stringify({ reason: code })]);
  }
  for (const [status, code] of [[500, 'INTERNAL_SERVER_ERROR'], [429, 'RATE_LIMIT_REACHED'], [409, 'PREVIOUS_REQUEST_IN_PROGRESS'], [422, 'ORDER_COMPLETION_IN_PROGRESS']]) {
    const { order } = await approved('BASIC', 2900, s);
    s.pp.script.push({ status, code });
    await rejects(s.paypal.look(order.orderId), code);
    assert.equal((await row(order)).status, 'PENDING', code);
    await passOn(s, order);
    assert.equal((await row(order)).status, 'PAID', code);
  }
  assert.ok(!s.logs.join('\n').includes('secret text'), "PayPal's own message never gets to the log");
});

test('exclusiva entre dos: solo se cobra a uno; una licencia normal ya reservada se respeta; un pedido atascado no tapa a los demás', async () => {
  const s = shop({ paypal: 'AR' });
  const A = await s.paypalSeller();
  const beat = await s.forSale(A, 'Única', { BASIC: 2900, EXCLUSIVE: 49900 });
  const basic = await s.buy(A, beat, 'BASIC', 2900);
  const basicLate = await s.buy(A, beat, 'BASIC', 2900);
  const first = await s.buy(A, beat, 'EXCLUSIVE', 49900);
  await rejects(s.buy(A, beat, 'EXCLUSIVE', 49900), 'EXCLUSIVE_UNAVAILABLE');
  // La reserva de la primera caduca con su página abierta y otra persona empieza a comprarla.
  await pool.query("UPDATE store_exclusive_holds SET expires_at = now() - interval '1 minute' WHERE order_id = $1", [first.orderId]);
  const second = await s.buy(A, beat, 'EXCLUSIVE', 49900);
  for (const o of [basic, basicLate, first, second]) s.pp.approve(await paypalId(o));
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(basic.orderId), 'NETWORK'); // reservada antes que la exclusiva
  await Promise.all([s.paypal.look(first.orderId), s.paypal.look(second.orderId)]);
  assert.deepEqual([(await row(first)).status, (await row(second)).status, captures(s)], ['EXPIRED', 'PAID', 2]);
  await s.paypal.look(basicLate.orderId);
  await s.paypal.look(basic.orderId);
  assert.deepEqual([(await row(basicLate)).status, (await row(basic)).status, captures(s)], ['EXPIRED', 'PAID', 3], 'the one that came after the exclusive is not charged');
  assert.equal((await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).soldExclusive, true);

  // El primero que se mira falla y se aparta solo; el otro se cobra en la misma pasada. Cuál va primero no está fijado.
  const other = await s.forSale(A, 'Otra', { BASIC: 2900 });
  const pair = [await s.buy(A, other, 'BASIC', 2900), await s.buy(A, other, 'BASIC', 2900)];
  for (const o of pair) { s.pp.approve(await paypalId(o)); await due(o); }
  s.pp.script.push({ status: 500, code: 'INTERNAL_SERVER_ERROR' });
  await s.paypal.pass();
  const [fine, stuck] = (await Promise.all(pair.map(row))).sort((a, b) => a.status.localeCompare(b.status));
  assert.deepEqual([fine.status, stuck.status, stuck.check_at > new Date()], ['PAID', 'PENDING', true]);
});

test('nunca se cobra lo que no se puede entregar; reservado y a medio cobrar, ya no depende del vendedor', async () => {
  const gone = await approved();
  await trash(gone.s, gone.A, gone.beat);
  await gone.s.paypal.look(gone.order.orderId);
  assert.deepEqual([(await row(gone.order)).status, captures(gone.s)], ['EXPIRED', 0]);

  const { s } = gone;
  const noWav = await approved('PREMIUM', 4900, s);
  await pool.query("DELETE FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'FILES:0'", [noWav.A.userId, noWav.beat]);
  await s.paypal.look(noWav.order.orderId);
  assert.deepEqual([(await row(noWav.order)).status, captures(s)], ['EXPIRED', 0]);

  // Retirado por derechos con las descargas pausadas: tampoco.
  const held = await approved('BASIC', 2900, s);
  await pool.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id, pause_purchases) VALUES ($1, $2, 'BEAT', $3, true)", [`mh-${require('node:crypto').randomUUID()}`, held.A.userId, held.beat]);
  await s.paypal.look(held.order.orderId);
  assert.deepEqual([(await row(held.order)).status, captures(s)], ['EXPIRED', 0]);

  // Se manda a la papelera entre el cobro y su respuesta: la compra se entrega igual y sus mensajes no se pueden borrar.
  const mid = await approved('PREMIUM', 4900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(mid.order.orderId), 'NETWORK');
  await trash(s, mid.A, mid.beat);
  const part = await one('SELECT chat_id, message_id::text AS message_id FROM store_order_parts WHERE order_id = $1 LIMIT 1', [mid.order.orderId]);
  const readers = () => crossUserLiveRefs(pool, { userId: mid.A.userId, chatId: part.chat_id, messageId: part.message_id });
  const whilePaying = await readers();
  await passOn(s, mid.order);
  assert.deepEqual([(await row(mid.order)).status, await slots(s, mid.order)], ['PAID', ['FILES:0', 'MASTER']]);

  assert.equal(whilePaying, await readers(), 'the purge already counted it as a reader before it was paid');

  // El vendedor borra su cuenta con un pedido aprobado y sin cobrar: se cierra y no se cobra.
  const left = await approved('PREMIUM', 4900, s);
  const before = captures(s);
  await pool.query('SELECT store_close_seller($1)', [left.A.userId]);
  await s.paypalNotice('CHECKOUT.ORDER.APPROVED', { id: left.id });
  assert.deepEqual([(await row(left.order)).status, captures(s) - before], ['EXPIRED', 0]);
});

test('devolución: por aviso, por la pasada si el aviso no llega, y parcial; un aviso de otro pago no toca nada', async () => {
  const { s, order, id } = await approved();
  await s.paypal.look(order.orderId);
  const B = await nativeLibrary(pool);
  const copy = await s.delivery.claim({ ...hdrOf(B), token: s.tokenOf(order) });
  // Falsificada con nuestro número de pedido pero de otra captura: no es el pago de este pedido.
  const alien = { id: 'REFUNDX1', status: 'COMPLETED', custom_id: order.orderId, invoice_id: order.orderId, links: [{ rel: 'up', href: 'https://api-m.sandbox.paypal.com/v2/payments/captures/0THERCAPTURE' }] };
  assert.deepEqual((await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', alien)).results.map((r) => r.outcome), ['IGNORED']);
  s.pp.settleCapture(id, 'PARTIALLY_REFUNDED');
  assert.deepEqual((await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id))).results.map((r) => r.outcome), ['PROCESSED']);
  assert.equal((await row(order)).status, 'PAID', 'a partial refund keeps the license');
  // El aviso se adelanta a la orden: espera y se aplica después.
  s.pp.settleCapture(id, 'COMPLETED');
  const early = await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id));
  assert.deepEqual(early.results.map((r) => [r.outcome, r.code]), [['RETRY', 'REFUND_NOT_VISIBLE']]);
  s.pp.settleCapture(id, 'REFUNDED');
  assert.deepEqual((await s.retryNow()).filter((r) => r.eventId === early.id).map((r) => r.outcome), ['PROCESSED']);
  assert.deepEqual([(await row(order)).status, await slots(s, order)], ['REFUNDED', []]);
  assert.deepEqual((await pool.query('SELECT slot_key FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2', [B.userId, copy.beatId])).rows.map((r) => r.slot_key), ['MASTER']);
  // Un «cobrado» atrasado no lo reabre.
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id));
  assert.equal((await row(order)).status, 'REFUNDED');

  const quiet = await approved('EXCLUSIVE', 49900, s);
  await s.paypal.look(quiet.order.orderId);
  s.pp.settleCapture(quiet.id, 'REFUNDED');
  await passOn(s, quiet.order);
  assert.deepEqual([(await row(quiet.order)).status, (await row(quiet.order)).refund_state], ['REFUNDED', null]);
  assert.ok((await s.buy(quiet.A, quiet.beat, 'EXCLUSIVE', 49900)).orderId, 'a refunded exclusive is for sale again');
  const back = await approved('BASIC', 2900, s);
  await s.paypal.look(back.order.orderId);
  await s.paypalNotice('PAYMENT.CAPTURE.REVERSED', s.pp.refundResource(back.id));
  assert.equal((await row(back.order)).status, 'REVOKED');
});

test('disputa: antes del pago espera; pausa, se gana o se pierde aunque haya una devolución en marcha; una vieja no pisa a una nueva', async () => {
  const s = shop({ paypal: 'AR' });
  const at = (min) => new Date(Date.now() + min * 60_000).toISOString();
  const { order, id } = await approved('PREMIUM', 4900, s);
  s.pp.script.push('PENDING');
  await s.paypal.look(order.orderId);
  const early = await s.paypalNotice('CUSTOMER.DISPUTE.CREATED', s.pp.disputeResource(id, { update_time: at(1) }));
  assert.deepEqual(early.results.map((r) => [r.outcome, r.code]), [['RETRY', 'PAYMENT_UNKNOWN']]);
  s.pp.settleCapture(id, 'COMPLETED');
  await s.paypal.look(order.orderId);
  await s.retryNow();
  assert.deepEqual([(await row(order)).status, await slots(s, order)], ['DISPUTED', []]);
  await s.paypalNotice('CUSTOMER.DISPUTE.RESOLVED', s.pp.disputeResource(id, { status: 'RESOLVED', update_time: at(10), dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' } }));
  await s.paypalNotice('CUSTOMER.DISPUTE.UPDATED', s.pp.disputeResource(id, { status: 'UNDER_REVIEW', update_time: at(5) }));
  assert.deepEqual([(await row(order)).status, await slots(s, order)], ['PAID', ['FILES:0', 'MASTER']]);

  const lostBy = { outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' }, accepted: { outcome_code: 'ACCEPTED' }, money: { outcome_code: 'NONE', amount_refunded: { currency_code: 'USD', value: '49.00' } } };
  for (const [why, dispute_outcome] of Object.entries(lostBy)) {
    const l = await approved('PREMIUM', 4900, s);
    await s.paypal.look(l.order.orderId);
    await s.paypalNotice('CUSTOMER.DISPUTE.CREATED', s.pp.disputeResource(l.id, { update_time: at(1) }));
    // Una devolución avisada y aún sin ver no tapa el final de la disputa.
    const refund = await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(l.id));
    assert.equal(refund.results[0].outcome, 'RETRY');
    await s.paypalNotice('CUSTOMER.DISPUTE.RESOLVED', s.pp.disputeResource(l.id, { status: 'RESOLVED', update_time: at(10), dispute_outcome }));
    assert.deepEqual([(await row(l.order)).status, await slots(s, l.order)], ['REVOKED', []], why);
    assert.deepEqual((await s.retryNow()).filter((r) => r.eventId === refund.id).map((r) => r.outcome), ['PROCESSED']);
  }
});

test('cobrado un pedido que ya estaba cerrado: no se entrega y queda para el operador; crear la orden falla → no queda pedido abierto', async () => {
  const { s, A, beat, order, id } = await approved();
  s.pp.script.push({ status: 422, code: 'TRANSACTION_REFUSED' });
  await s.paypal.look(order.orderId);
  assert.equal((await row(order)).status, 'EXPIRED');
  s.pp.unitOf(id).payments = { captures: [s.pp.capture(s.pp.unitOf(id), 'COMPLETED')] };
  await s.paypalNotice('PAYMENT.CAPTURE.COMPLETED', s.pp.captureResource(id));
  const late = await row(order);
  assert.deepEqual([late.status, late.refund_state, late.delivered_at], ['EXPIRED', 'PENDING', null]);
  assert.deepEqual((await storeIssues(pool)).pendingRefunds.filter((r) => r.orderId === order.orderId).map((r) => [r.provider, r.payment]), [['PAYPAL', s.pp.captureResource(id).id]]);
  assert.deepEqual(s.stripe.refunds, []);
  // Se lo decimos al productor, una vez, y el comprador lee quién se lo devuelve; cuando lo hace, que ya volvió.
  await passOn(s, order);
  const due1 = (await s.store.sales({ userId: A.userId })).sales.find((x) => x.orderId === order.orderId);
  assert.deepEqual([await refundNotices(A), (await shown(s, order)).refund, due1.refundDue], [[order.orderId], 'SELLER', true]);
  s.pp.settleCapture(id, 'REFUNDED');
  await s.paypalNotice('PAYMENT.CAPTURE.REFUNDED', s.pp.refundResource(id));
  const due2 = (await s.store.sales({ userId: A.userId })).sales.find((x) => x.orderId === order.orderId);
  assert.deepEqual([(await shown(s, order)).refund, due2.refundDue, (await refundNotices(A)).length], ['DONE', undefined, 1]);

  s.pp.state.down = true;
  await rejects(s.buy(A, beat, 'PREMIUM', 4900), 'PAYMENT_PROVIDER_UNAVAILABLE', (e) => e.detail.providerCode === 'NETWORK');
  s.pp.state.down = false;
  assert.equal((await one("SELECT count(*)::int AS n FROM store_orders WHERE seller_user_id = $1 AND status = 'PENDING'", [A.userId])).n, 0);
  // La base no deja cambiar de proveedor un pedido.
  await assert.rejects(pool.query("UPDATE store_orders SET provider = 'STRIPE' WHERE order_id = $1", [order.orderId]));
});

test('store-close: un pedido atascado se cierra a mano y suelta su exclusiva, pero nunca si PayPal enseña un cobro, puede hacerlo o no contesta', async () => {
  const s = shop({ paypal: 'AR' });
  const api = createPaypalClient({ clientId: 'paypal-test-client-id', clientSecret: 'paypal-test-client-secret', webhookId: 'WH0TEST1234567890', fetchImpl: s.pp.fetch });
  const cli = createModerationCli({ pool, confirm: async () => true, paypal: () => api });
  const close = (order, ...more) => cli.run(['store-close', order.orderId, '--note', 'checked in PayPal', '--moderator', 'owner', ...more]);
  const held = async (order) => (await one('SELECT count(*)::int AS n FROM store_exclusive_holds WHERE order_id = $1', [order.orderId])).n;

  // Se pidió el cobro, no hubo respuesta y PayPal ya no tiene la orden: la tienda no se atreve a cerrarlo.
  const lost = await approved('EXCLUSIVE', 49900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(lost.order.orderId), 'NETWORK');
  await rejects(close(lost.order, '--apply'), 'PAYPAL_MAY_HAVE_CHARGED'); // sigue aprobada: aún se puede cobrar
  const kept = s.pp.orders.get(lost.id);
  s.pp.orders.delete(lost.id);
  await age(lost.order, '2 days');
  await passOn(s, lost.order);
  assert.deepEqual([(await row(lost.order)).status, await held(lost.order), (await storeIssues(pool)).openCaptures.some((x) => x.orderId === lost.order.orderId)], ['PENDING', 1, true]);
  s.pp.state.down = true;
  await rejects(close(lost.order, '--apply'), 'PAYMENT_PROVIDER_UNAVAILABLE');
  s.pp.state.down = false;
  const dry = await close(lost.order);
  assert.deepEqual([dry.result.mode, dry.result.plan.paypal, dry.result.plan.becomes, (await row(lost.order)).status], ['dry-run', 'NOT_FOUND', 'EXPIRED', 'PENDING']);
  assert.equal((await close(lost.order, '--apply')).result.result.status, 'EXPIRED');
  assert.deepEqual([(await row(lost.order)).status, await held(lost.order)], ['EXPIRED', 0]);
  assert.deepEqual(JSON.parse((await one("SELECT detail_json FROM store_order_events WHERE order_id = $1 AND kind = 'EXPIRED'", [lost.order.orderId])).detail_json), { reason: 'CLOSED_BY_OPERATOR', note: 'checked in PayPal', moderator: 'owner' });
  assert.ok((await s.buy(lost.A, lost.beat, 'EXCLUSIVE', 49900)).orderId, 'it can be sold again');
  await rejects(close(lost.order, '--apply'), 'ORDER_NOT_OPEN');
  // Y si al final sí se había cobrado: no se entrega y el productor sabe que tiene que devolverlo.
  s.pp.orders.set(lost.id, kept);
  s.pp.unitOf(lost.id).payments = { captures: [s.pp.capture(s.pp.unitOf(lost.id), 'COMPLETED')] };
  await s.paypal.look(lost.order.orderId);
  assert.deepEqual([(await row(lost.order)).refund_state, await refundNotices(lost.A)], ['PENDING', [lost.order.orderId]]);

  // Cobrado otra cosa (MISMATCH) o en revisión: se niega. Cuando el productor lo devuelve, se cierra solo.
  const odd = await approved('EXCLUSIVE', 49900, s);
  s.pp.script.push('CUT_BEFORE');
  await rejects(s.paypal.look(odd.order.orderId), 'NETWORK');
  s.pp.unitOf(odd.id).payments = { captures: [s.pp.capture(s.pp.unitOf(odd.id), 'COMPLETED', { amount: { currency_code: 'USD', value: '1.00' } })] };
  await passOn(s, odd.order);
  assert.equal((await row(odd.order)).capture_state, 'MISMATCH');
  await rejects(close(odd.order, '--apply'), 'PAYPAL_SHOWS_A_CHARGE', (e) => e.detail.captures[0].status === 'COMPLETED');
  const inReview = await approved('EXCLUSIVE', 49900, s);
  s.pp.script.push('PENDING');
  await s.paypal.look(inReview.order.orderId);
  await rejects(close(inReview.order, '--apply'), 'PAYPAL_SHOWS_A_CHARGE');
  s.pp.orders.delete(inReview.id);
  await rejects(close(inReview.order, '--apply'), 'PAYPAL_MAY_HAVE_CHARGED');
  assert.deepEqual([await held(odd.order), await held(inReview.order)], [1, 1]);
  s.pp.settleCapture(odd.id, 'REFUNDED');
  await passOn(s, odd.order);
  assert.deepEqual([(await row(odd.order)).status, await held(odd.order)], ['EXPIRED', 0]);
  // Un pedido de Stripe, uno que no existe o algo que no es un pedido.
  await rejects(close({ orderId: '11111111-1111-4111-8111-111111111111' }), 'NOT_FOUND');
  await rejects(close({ orderId: 'nope' }), 'NOT_FOUND');
});
