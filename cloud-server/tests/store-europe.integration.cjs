'use strict';
// Ola 7 · compradores de la Unión Europea y el Reino Unido (CONTRATO §13) sobre el PostgreSQL desechable de `run-cloud-tests --integration`:
// la tienda real y el cliente real de Whop contra un Whop de mentira por HTTP (helpers/whop-fake.cjs). Nada sale de la máquina.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { storeIssues } = require('../store/store');
const { StripeError } = require('../store/stripe');
const { prepareLab, hdrOf } = require('./helpers/catalog-copies-lab.cjs');
const { storeLab, WEB } = require('./helpers/store-lab.cjs');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
const { shop, stop } = storeLab(pool);
test.before(async () => { await applyMigrations(pool); await prepareLab(pool); });
test.after(async () => { await stop(); await pool.end(); });

const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const orderRow = async (order) => (await pool.query('SELECT * FROM store_orders WHERE order_id = $1', [order.orderId])).rows[0];
const stateOf = async (order) => { const r = await orderRow(order); return [r.status, r.refund_state, r.delivered_at !== null]; };
const kinds = async (order) => (await pool.query('SELECT kind FROM store_order_events WHERE order_id = $1 ORDER BY event_seq', [order.orderId])).rows.map((r) => r.kind);
const older = (order, minutes) => pool.query(`UPDATE store_orders SET created_at = created_at - $2 * interval '1 minute' WHERE order_id = $1`, [order.orderId, minutes]);
const euro = { country: 'de', withdrawal: true };
const sessionOf = async (order) => (await orderRow(order)).provider_session_id;
// Un productor con Stripe y Europa listos y un beat a la venta.
async function ready(s, tiers = { BASIC: 2900 }) {
  const A = await s.seller();
  A.europe = await s.openEurope(A);
  return { A, beat: await s.forSale(A, 'Midnight Drive', tiers) };
}

test('alta: un botón crea su cuenta, activa el impuesto y lleva a verificarse; Europa solo abre con todo en regla', async () => {
  const s = shop({ europe: 'sandbox' });
  const A = await s.seller();
  const beat = await s.forSale(A, 'Haze', { BASIC: 2900 });
  const europe = async () => (await s.store.refreshSeller({ userId: A.userId })).seller.europe;
  const countries = async () => (await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).europeCountries;
  assert.equal(await europe(), 'NONE');
  assert.match((await s.store.startEurope({ userId: A.userId })).url, /account_onboarding/);
  const [account] = s.whop.accounts.values();
  assert.deepEqual([account.external_id, account.title, account.country, account.negative_balance_liability, account.tax], [A.userId, 'Ana Seller', 'MX', 'whop', { remitted_by: 'whop', price_behavior: 'exclusive' }]);
  assert.deepEqual([await europe(), await countries()], ['ACTION', []]);
  await s.store.startEurope({ userId: A.userId });
  assert.equal(s.whop.accounts.size, 1, 'the same producer never gets two accounts');
  s.whop.verify(account.id, 'pending');
  assert.equal(await europe(), 'CHECKING');
  s.whop.verify(account.id);
  assert.deepEqual([await europe(), (await countries()).length, (await countries()).includes('GB')], ['READY', 28, true]);
  assert.match((await s.store.startEurope({ userId: A.userId })).url, /payouts_portal/);

  // Cada condición por separado cierra Europa, y se vuelve a mirar justo antes de cobrar.
  for (const [field, value, state] of [['status', 'suspended', 'ACTION'], ['capabilities', { accept_card_payments: 'inactive' }, 'CHECKING'], ['negative_balance_liability', null, 'CHECKING'], ['verification', { individual: { status: 'rejected' } }, 'ACTION']]) {
    await europe();
    const before = account[field];
    account[field] = value;
    await rejects(s.buy(A, beat, 'BASIC', 2900, euro), 'COUNTRY_NOT_AVAILABLE');
    assert.equal(await europe(), state, field);
    account[field] = before;
  }
  assert.equal(await europe(), 'READY');
  // Sin impuesto no se cobra. Un aviso solo lo anota; lo vuelve a activar el productor al entrar.
  account.tax = { remitted_by: 'none', price_behavior: null };
  assert.deepEqual((await s.sendWhop('account.updated', {}, { account: account.id })).results.map((r) => r.outcome), ['PROCESSED']);
  assert.deepEqual([await countries(), account.tax.remitted_by], [[], 'none']);
  assert.deepEqual([await europe(), account.tax.remitted_by], ['READY', 'whop']);
  // Whop cambia la categoría de lo que se vende: no hay página de pago y no queda nada suelto.
  s.whop.taxCategory = 'downloads';
  await rejects(s.buy(A, beat, 'BASIC', 2900, euro), 'PAYMENT_PROVIDER_UNAVAILABLE', (e) => e.detail.providerCode === 'TAX_CATEGORY');
  assert.deepEqual([s.whop.products.size, s.whop.variants.size], [0, 0]);
  assert.ok(s.whop.calls.every((c) => c.host === 'sandbox-api.whop.com'));
});

test('el país decide la vía: Europa por Whop y nunca por Stripe; sin exclusiva, sin samples y con la casilla', async () => {
  const s = shop({ europe: 'on', buyers: 'US,MX,ES' }); // ES en la lista no la abre por Stripe
  const { A, beat } = await ready(s, { BASIC: 2900, EXCLUSIVE: 50000 });
  const offer = await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' });
  assert.deepEqual([offer.buyerCountries, offer.europeCountries.length], [['MX', 'US'], 28]);
  await rejects(s.buy(A, beat, 'BASIC', 2900, { country: 'de' }), 'INPUT_INVALID', (e) => e.detail.reason === 'WITHDRAWAL_REQUIRED');
  await rejects(s.buy(A, beat, 'EXCLUSIVE', 50000, euro), 'COUNTRY_NOT_AVAILABLE');
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  assert.equal(s.stripe.sessions.length, 0);
  assert.match(order.checkoutUrl, /^https:\/\/sandbox\.whop\.test\/checkout\/ch_/);
  const row = await orderRow(order);
  const [variant] = s.whop.variants.values(); const [product] = s.whop.products.values(); const [page] = s.whop.pages.values();
  assert.deepEqual([row.seller_account_id, row.provider_session_id, row.buyer_country], [A.europe, variant.id, 'DE']);
  assert.deepEqual([variant.initial_price, variant.currency, variant.stock, variant.adaptive_pricing_enabled, variant.payment_method_configuration], [29, 'usd', 1, false, { enabled: ['card'], include_platform_defaults: false }]);
  assert.deepEqual([product.title, product.tax_category, product.visibility, page.redirect_url], ['Midnight Drive — Basic license', 'bundle', 'hidden', `${WEB}${order.orderPath}`]);
  assert.deepEqual(JSON.parse((await pool.query("SELECT detail_json FROM store_order_events WHERE order_id = $1 AND kind = 'CHECKOUT_STARTED'", [order.orderId])).rows[0].detail_json), { tier: 'BASIC', amountMinor: 2900, withdrawal: true });
  // Fuera de Europa, como siempre.
  await s.buy(A, beat, 'EXCLUSIVE', 50000);
  assert.equal(s.stripe.sessions.length, 1);
  // Con samples sin limpiar, Europa no.
  const dirty = await s.forSale(A, 'Chop', { BASIC: 2900 });
  await s.store.putListing({ ...hdrOf(A), beatId: dirty, tiers: { BASIC: { priceMinor: 2900 } }, samples: true });
  assert.deepEqual((await s.store.offer({ handle: A.handle, beatId: dirty, limitKey: 'o' })).europeCountries, []);
  await rejects(s.buy(A, dirty, 'BASIC', 2900, euro), 'COUNTRY_NOT_AVAILABLE');

  // Apagada: nadie en Europa compra y nada cambia para los demás.
  const off = shop();
  const C = await off.seller(); const other = await off.forSale(C, 'Off', { BASIC: 2900 });
  assert.deepEqual([(await off.store.sellerStatus({ userId: C.userId })).seller.europe, (await off.store.offer({ handle: C.handle, beatId: other, limitKey: 'o' })).europeCountries], [null, []]);
  await rejects(off.store.startEurope({ userId: C.userId }), 'STORE_PAYMENTS_UNAVAILABLE');
  await rejects(off.buy(C, other, 'BASIC', 2900, euro), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([(await off.buy(C, other, 'BASIC', 2900)).orderId.length, off.whop.calls.length], [36, 0]);
});

test('Stripe: decide la facturación, también con Europa apagada; la tarjeta y otro país abierto solo se anotan; una exclusiva devuelta sigue a la venta', async () => {
  const s = shop();
  const A = await s.seller(); const beat = await s.forSale(A, 'Loop', { BASIC: 2900, EXCLUSIVE: 50000 });
  const pay = async (tier, price, billing, card) => {
    const order = await s.buy(A, beat, tier, price);
    const [object, opts] = s.paidEvent(order, { customer_details: { address: billing ? { country: billing } : {} } });
    await s.send('checkout.session.completed', object, opts);
    await s.send('charge.succeeded', { id: 'ch_1', payment_intent: object.payment_intent, payment_method_details: { card: { country: card } } }, opts);
    return order;
  };
  for (const [billing, card] of [['DE', 'US'], ['GB', 'GB'], ['BR', 'US'], [null, 'US']]) {
    const order = await pay('BASIC', 2900, billing, card);
    assert.deepEqual(await stateOf(order), ['REVOKED', 'DONE', false], `${billing}/${card}`);
    const shown = (await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order;
    assert.deepEqual([shown.refund, shown.countryClosed, shown.files], ['DONE', true, []]);
  }
  await pay('EXCLUSIVE', 50000, 'DE', 'DE');
  assert.equal(s.stripe.refunds.length, 5);
  // Una tarjeta de fuera no prueba dónde vive nadie, y otro país abierto vale: se entrega y se anota.
  const noted = async (order) => (await pool.query("SELECT detail_json FROM store_order_events WHERE order_id = $1 AND kind = 'COUNTRY_MISMATCH' ORDER BY event_seq", [order.orderId])).rows.map((r) => JSON.parse(r.detail_json));
  for (const [billing, card, notes] of [['US', 'US', []], ['US', 'FR', [{ declared: 'US', card: 'FR' }]], ['MX', 'US', [{ declared: 'US', billing: 'MX' }]]]) {
    const order = await pay('BASIC', 2900, billing, card);
    assert.deepEqual([await stateOf(order), await noted(order)], [['PAID', null, true], notes], `${billing}/${card}`);
    assert.equal((await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order.countryClosed, false);
  }
  assert.deepEqual(await stateOf(await pay('EXCLUSIVE', 50000, 'US', 'US')), ['PAID', null, true]);
  assert.equal(s.stripe.refunds.length, 5);
  const odd = (await storeIssues(pool)).oddPayments.filter((p) => p.account === A.account).map((p) => p.kind).sort();
  assert.deepEqual(odd, [...Array(5).fill('COUNTRY_CLOSED'), 'COUNTRY_MISMATCH', 'COUNTRY_MISMATCH']);
});

test('pagar en Whop: entrega sea cual sea la facturación; avisos repetidos, falsos y en desorden; devolución y disputa', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  const buy = () => s.buy(A, beat, 'BASIC', 2900, euro);
  const outcomes = async (...args) => (await s.sendWhop(...args)).results.map((r) => r.outcome);

  const order = await buy();
  const p = s.whop.pay(await sessionOf(order), { country: 'US', tax: 0 }); // paga un estadounidense: Whop calculó su impuesto (o ninguno)
  await rejects(s.webhooks.receiveWhop({ rawBody: Buffer.from('{}'), headers: { id: 'msg_1', timestamp: '1', signature: 'v1,AAAA' } }), 'SIGNATURE_INVALID');
  const first = await s.sendWhop('payment.succeeded', p);
  assert.deepEqual([first.results.map((r) => r.outcome), await stateOf(order)], [['PROCESSED'], ['PAID', null, true]]);
  assert.equal((await s.sendWhop('payment.succeeded', p, { id: first.id })).received.duplicate, true);
  assert.deepEqual([await outcomes('payment.succeeded', p), (await kinds(order)).filter((k) => ['PAID', 'DELIVERED', 'TAX_ZERO'].includes(k))], [['PROCESSED'], ['PAID', 'TAX_ZERO', 'DELIVERED']]);
  const row = await orderRow(order);
  assert.deepEqual([row.billing_country, row.card_country, row.provider_payment_id], ['US', 'US', p.id]);
  assert.deepEqual(s.mails.map((m) => m.kind), ['store_purchase_europe']);
  assert.ok(!JSON.stringify((await pool.query("SELECT payload FROM store_webhook_events WHERE event_type LIKE 'whop.%'")).rows).includes('buyer.invalid'), 'the notice keeps no buyer data');

  // Disputa abierta, ganada, y devolución: siempre según cómo está el pago ahora.
  p.substatus = 'dispute_needs_response';
  await outcomes('dispute.created', { id: 'dspt_1', payment: { id: p.id } }, { account: A.europe });
  assert.equal((await stateOf(order))[0], 'DISPUTED');
  p.substatus = 'dispute_won';
  await outcomes('dispute.updated', { id: 'dspt_1', payment: { id: p.id } }, { account: A.europe });
  assert.equal((await stateOf(order))[0], 'PAID');
  s.whop.refund(p, 1000);
  await outcomes('refund.created', { id: 'rfnd_1', payment: { id: p.id } }, { account: A.europe });
  assert.equal((await stateOf(order))[0], 'PAID', 'a partial refund keeps the license');
  s.whop.refund(p);
  await outcomes('refund.updated', { id: 'rfnd_2', payment_id: p.id }, { account: A.europe });
  assert.equal((await stateOf(order))[0], 'REFUNDED');
  assert.deepEqual(await outcomes('payment.succeeded', p), ['IGNORED'], 'a late «paid» never reopens it');
  // La disputa llega antes que el «pagado», y se pierde.
  const lost = await buy(); const q = s.whop.pay(await sessionOf(lost)); q.substatus = 'dispute_needs_response';
  await outcomes('dispute.created', { id: 'dspt_2', payment: { id: q.id } }, { account: A.europe });
  assert.deepEqual(await stateOf(lost), ['DISPUTED', null, true]);
  q.substatus = 'dispute_lost';
  await outcomes('payment.succeeded', q);
  assert.equal((await stateOf(lost))[0], 'REVOKED');
  // Devuelto antes de que la tienda supiera del pago: nunca se entrega.
  const gone = await buy(); const g = s.whop.pay(await sessionOf(gone)); s.whop.refund(g);
  await outcomes('payment.succeeded', g);
  assert.deepEqual(await stateOf(gone), ['PENDING', null, false]);

  // Lo que no es de este pedido no lo paga: otra cuenta, otra página, otro importe u otra moneda.
  const mine = await buy();
  const B = await s.seller('Other Seller'); B.europe = await s.openEurope(B);
  assert.deepEqual(await outcomes('payment.succeeded', { ...p, metadata: { beatgaler_order_id: mine.orderId } }, { account: B.europe }), ['IGNORED']);
  const stray = s.whop.pay(await sessionOf(await buy())); stray.metadata = { beatgaler_order_id: mine.orderId };
  assert.deepEqual([await outcomes('payment.succeeded', stray), await stateOf(mine)], [['PROCESSED'], ['PENDING', null, false]], 'the page says whose it is, not the metadata');
  await outcomes('payment.succeeded', s.whop.pay(await sessionOf(mine), { currency: 'mxn' }));
  assert.deepEqual(await stateOf(mine), ['REVOKED', 'DONE', false], 'another currency is returned, never delivered blindly');
  const cheap = await buy();
  await outcomes('payment.succeeded', s.whop.pay(await sessionOf(cheap), { subtotal: 100 }));
  assert.deepEqual(await stateOf(cheap), ['REVOKED', 'DONE', false]);
  const coupon = await buy();
  await outcomes('payment.succeeded', s.whop.pay(await sessionOf(coupon), { discount: 1000 }));
  assert.deepEqual(await stateOf(coupon), ['REVOKED', 'DONE', false], 'less than the price of the order');
});

test('un pago sin metadatos encuentra su pedido: por su página, por una página cambiada, en la pasada y con la devolución en espera', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  const buy = () => s.buy(A, beat, 'BASIC', 2900, euro);
  const bare = (session, opts) => Object.assign(s.whop.pay(session, opts), { metadata: null });
  const order = await buy();
  await s.sendWhop('payment.succeeded', bare(await sessionOf(order)));
  assert.deepEqual(await stateOf(order), ['PAID', null, true]);
  // Por la página que se cambió por otra.
  const renewed = await buy(); const old = await sessionOf(renewed); const page = s.whop.variants.get(old);
  await s.store.payAgain({ token: s.tokenOf(renewed), limitKey: 'r' });
  s.whop.variants.set(old, page);
  await s.sendWhop('payment.succeeded', bare(old));
  assert.deepEqual(await stateOf(renewed), ['PAID', null, true]);
  // El aviso se perdió: lo encuentra la pasada.
  const quiet = await buy(); await older(quiet, 32); bare(await sessionOf(quiet));
  await s.store.closeUnpaidPages(); await s.webhooks.drain();
  assert.deepEqual(await stateOf(quiet), ['PAID', null, true]);
  // La devolución espera a que haya saldo; entretanto borran los metadatos.
  s.whop.balance = false;
  const wrong = await buy();
  const p = s.whop.pay(await sessionOf(wrong), { subtotal: 100 });
  assert.deepEqual((await s.sendWhop('payment.succeeded', p)).results.map((x) => x.code), ['WHOP_NOT_ENOUGH_BALANCE']);
  p.metadata = {};
  assert.deepEqual([(await s.retryNow()).map((x) => x.outcome), await stateOf(wrong)], [['RETRY'], ['REVOKED', 'PENDING', false]]);
  s.whop.balance = true;
  await s.retryNow();
  assert.deepEqual([await stateOf(wrong), p.substatus], [['REVOKED', 'DONE', false], 'refunded']);
});

test('una disputa perdida cierra la devolución que esperaba, en las dos vías: el dinero ya volvió', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  s.whop.balance = false;
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  const p = s.whop.pay(await sessionOf(order), { subtotal: 100 });
  await s.sendWhop('payment.succeeded', p);
  assert.deepEqual(await stateOf(order), ['REVOKED', 'PENDING', false]);
  p.substatus = 'dispute_lost';
  const refunds = () => s.whop.calls.filter((c) => c.route.endsWith('/refund')).length;
  const asked = refunds();
  await s.sendWhop('dispute.updated', { id: 'dspt_9', payment: { id: p.id } }, { account: A.europe });
  await s.retryNow();
  assert.deepEqual([await stateOf(order), refunds()], [['REVOKED', 'DONE', false], asked]);

  const other = await s.buy(A, beat, 'BASIC', 2900);
  const [object, opts] = s.paidEvent(other, { customer_details: { address: { country: 'BR' } } });
  const refund = s.stripe.refundPayment;
  s.stripe.refundPayment = async () => { throw new StripeError('CHARGE_DISPUTED', { status: 400 }); };
  await s.send('checkout.session.completed', object, opts);
  assert.deepEqual(await stateOf(other), ['REVOKED', 'PENDING', false]);
  await s.send('charge.dispute.closed', { id: 'dp_9', payment_intent: object.payment_intent, status: 'lost' }, opts);
  assert.deepEqual(await stateOf(other), ['REVOKED', 'DONE', false]);
  s.stripe.refundPayment = refund;
});

test('sin saldo para devolver: queda en camino y se insiste sin rendirse; una exclusiva vendida por Stripe mientras tanto devuelve la de Whop', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s, { BASIC: 2900, EXCLUSIVE: 50000 });
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  const p = s.whop.pay(await sessionOf(order));
  await s.pay(await s.buy(A, beat, 'EXCLUSIVE', 50000));
  s.whop.balance = false;
  const { id, results } = await s.sendWhop('payment.succeeded', p);
  assert.deepEqual([results.map((r) => [r.outcome, r.code]), await stateOf(order)], [[['RETRY', 'WHOP_NOT_ENOUGH_BALANCE']], ['REVOKED', 'PENDING', false]]);
  assert.equal((await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order.refund, 'PENDING');
  assert.ok((await storeIssues(pool)).pendingRefunds.some((r) => r.orderId === order.orderId));
  // Semanas después y agotados los intentos rápidos, sigue probando cada hora.
  await pool.query("UPDATE store_webhook_events SET attempts = 40, received_at = now() - interval '20 days' WHERE event_id = $1", [id]);
  assert.deepEqual((await s.retryNow()).map((r) => r.outcome), ['RETRY']);
  const wait = (await pool.query('SELECT state, extract(epoch FROM next_attempt_at - now())::int AS s FROM store_webhook_events WHERE event_id = $1', [id])).rows[0];
  assert.ok(wait.state === 'RECEIVED' && wait.s > 3000, JSON.stringify(wait));
  s.whop.balance = true;
  await s.retryNow();
  assert.deepEqual([await stateOf(order), p.substatus], [['REVOKED', 'DONE', false], 'refunded']);
});

test('volver a pagar: una página cerrada a medio pago se cambia por otra del mismo pedido; nunca dos cobros', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  const again = (order) => s.store.payAgain({ token: s.tokenOf(order), limitKey: 'r' });
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  const old = await sessionOf(order);
  s.whop.variants.get(old).stock = 0; // cerró la página mientras se procesaba: no hay pago y el enlace ya no sirve
  const page = await again(order);
  const fresh = await sessionOf(order);
  assert.ok(page.checkoutUrl !== order.checkoutUrl && page.orderPath === order.orderPath && fresh !== old);
  assert.deepEqual([[...s.whop.variants.keys()], s.whop.products.size], [[fresh], 1], 'the old page is gone');
  // El pago del enlace viejo aparece tarde: es del mismo pedido, se entrega y el enlace nuevo se cierra.
  s.whop.variants.set(old, { id: old, account: { id: A.europe }, product: { id: 'prod_old' }, initial_price: 29 });
  const late = s.whop.pay(old);
  await s.sendWhop('payment.succeeded', late);
  assert.deepEqual([await stateOf(order), s.whop.variants.has(fresh)], [['PAID', null, true], false]);
  assert.equal((await again(order)).checkoutUrl, `${WEB}${order.orderPath}`, 'already paid: back to the order');

  // Pagó por las dos: la segunda se devuelve.
  const twice = await s.buy(A, beat, 'BASIC', 2900, euro);
  const one = await sessionOf(twice); const kept = s.whop.variants.get(one);
  await again(twice);
  const second = s.whop.pay(await sessionOf(twice));
  s.whop.variants.set(one, kept);
  const firstPaid = s.whop.pay(one);
  await s.sendWhop('payment.succeeded', second);
  s.whop.balance = false;
  await s.sendWhop('payment.succeeded', firstPaid);
  await s.retryNow();
  assert.deepEqual([firstPaid.substatus, (await kinds(twice)).filter((k) => k === 'DUPLICATE_PAYMENT').length], ['succeeded', 1], 'the operator sees it while the refund waits');
  s.whop.balance = true;
  await s.sendWhop('payment.succeeded', firstPaid);
  assert.deepEqual([await stateOf(twice), second.substatus, firstPaid.substatus], [['PAID', null, true], 'succeeded', 'refunded']);
  assert.equal((await kinds(twice)).filter((k) => k === 'DUPLICATE_PAYMENT').length, 1);

  // Whop aún lo procesa, o ya se pagó y el aviso no llegó: no se abre otra página.
  const slow = await s.buy(A, beat, 'BASIC', 2900, euro);
  const pending = s.whop.pay(await sessionOf(slow), { status: 'pending' });
  assert.equal((await again(slow)).checkoutUrl, `${WEB}${slow.orderPath}`);
  Object.assign(pending, { status: 'paid', substatus: 'succeeded' });
  assert.equal((await again(slow)).checkoutUrl, `${WEB}${slow.orderPath}`);
  await s.webhooks.drain();
  assert.deepEqual(await stateOf(slow), ['PAID', null, true]);

  // Ya no se vende: no se abre otra página y el pedido se cierra.
  const none = await s.buy(A, beat, 'BASIC', 2900, euro);
  await s.store.putListing({ ...hdrOf(A), beatId: beat, tiers: {} });
  await rejects(again(none), 'ORDER_NOT_AVAILABLE');
  assert.equal((await stateOf(none))[0], 'EXPIRED');
  await rejects(s.store.payAgain({ token: 'A'.repeat(22), limitKey: 'r' }), 'NOT_FOUND');
});

test('páginas sin pagar: se cierran a los 31 minutos o al borrar la tienda; un pago que se cruza se entrega o se devuelve', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  const buy = () => s.buy(A, beat, 'BASIC', 2900, euro);
  const [idle, paid, recent] = [await buy(), await buy(), await buy()];
  const p = s.whop.pay(await sessionOf(paid)); // pagado, pero el aviso de Whop se perdió
  for (const order of [idle, paid]) await older(order, 32);
  const gone = await sessionOf(idle);
  s.whop.failNext = 'GET /payments'; // un fallo de Whop solo lo deja para la siguiente pasada
  await s.store.closeUnpaidPages();
  await s.store.closeUnpaidPages();
  await s.webhooks.drain();
  assert.deepEqual([await stateOf(idle), await stateOf(paid), await stateOf(recent)], [['EXPIRED', null, false], ['PAID', null, true], ['PENDING', null, false]]);
  assert.deepEqual([s.whop.variants.has(gone), s.whop.variants.has(await sessionOf(recent))], [false, true]);
  assert.equal((await orderRow(paid)).provider_payment_id, p.id);
  // Una página recién renovada tiene sus propios 31 minutos.
  await older(recent, 32);
  await s.store.payAgain({ token: s.tokenOf(recent), limitKey: 'r' });
  assert.equal(await s.store.closeUnpaidPages(), 0);

  // El vendedor borra su cuenta: sus pedidos se cierran y sus páginas también; el pago que se cruza vuelve entero.
  const crossed = await buy();
  await pool.query('SELECT store_close_seller($1)', [A.userId]);
  s.whop.pay(await sessionOf(crossed));
  assert.ok(await s.store.closeUnpaidPages() >= 2);
  await s.webhooks.drain();
  assert.deepEqual([await stateOf(recent), await stateOf(crossed)], [['EXPIRED', null, false], ['EXPIRED', 'DONE', false]]);
  assert.equal(s.whop.variants.has(await sessionOf(recent)), false);
  assert.equal(await s.store.closeUnpaidPages(), 0, 'done once');
  await rejects(s.store.startEurope({ userId: A.userId }), 'SELLER_NOT_READY');
  assert.deepEqual(await stateOf(paid), ['PAID', null, true], 'what was bought stays');
});

test('lo que se cruza con la pasada: una página recién abierta nunca queda sin vigilar', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  // El comprador vuelve a pagar justo mientras la pasada cierra su página vieja: la nueva es la buena.
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  const old = await sessionOf(order);
  await older(order, 32);
  let again = null;
  s.whop.on = async (route) => {
    if (route !== `DELETE /variants/${old}`) return;
    s.whop.on = null;
    again = await s.store.payAgain({ token: s.tokenOf(order), limitKey: 'r' });
  };
  await s.store.closeUnpaidPages();
  const fresh = await sessionOf(order);
  assert.ok(fresh !== old && s.whop.variants.has(fresh) && again.checkoutUrl.includes('/checkout/'));
  assert.deepEqual([await stateOf(order), (await kinds(order)).includes('CHECKOUT_CLOSED')], [['PENDING', null, false], false]);
  await pool.query('ALTER TABLE store_order_events DISABLE TRIGGER USER');
  await pool.query("UPDATE store_order_events SET at = at - interval '32 minutes' WHERE order_id = $1", [order.orderId]);
  await pool.query('ALTER TABLE store_order_events ENABLE TRIGGER USER');
  await s.store.closeUnpaidPages();
  assert.deepEqual([(await stateOf(order))[0], s.whop.variants.has(fresh)], ['EXPIRED', false], 'and it gets closed in its turn');

  // El vendedor cierra la tienda mientras se abre la página: el comprador no la recibe y la pasada la cierra.
  s.whop.on = async (route) => {
    if (route !== 'POST /checkout_configurations') return;
    s.whop.on = null;
    await pool.query('SELECT store_close_seller($1)', [A.userId]);
  };
  await rejects(s.buy(A, beat, 'BASIC', 2900, euro), 'NOT_FOR_SALE');
  await s.store.closeUnpaidPages();
  assert.equal(s.whop.variants.size, 0);
});

test('cincuenta pedidos que fallan siempre no tapan a los demás', async () => {
  const s = shop({ europe: 'on' });
  const { A, beat } = await ready(s);
  const order = await s.buy(A, beat, 'BASIC', 2900, euro);
  await older(order, 32);
  await pool.query(`INSERT INTO store_orders SELECT (jsonb_populate_record(o, jsonb_build_object('order_id', gen_random_uuid(), 'provider_session_id', 'plan_stuck' || n,
    'token_hash', encode(sha256(convert_to('stuck' || n, 'UTF8')), 'hex'), 'created_at', o.created_at - interval '1 day'))).* FROM store_orders o, generate_series(1, 60) n WHERE o.order_id = $1`, [order.orderId]);
  s.whop.on = async (route, query) => (query.get('variant_id')?.startsWith('plan_stuck') ? new Response('{}', { status: 500 }) : undefined);
  for (let i = 0; i < 3; i++) await s.store.closeUnpaidPages();
  assert.equal((await stateOf(order))[0], 'EXPIRED');
  s.whop.on = null; // Whop se recupera: los que fallaban se cierran también
  for (let i = 0; i < 4; i++) await s.store.closeUnpaidPages();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM store_orders WHERE seller_user_id = $1 AND status = 'PENDING'", [A.userId])).rows[0].n, 0);
});
