'use strict';
// La tienda montada sobre el laboratorio del catálogo (catalog-copies-lab.cjs) para las pruebas con PostgreSQL: las piezas reales
// y tres DOBLES: Stripe (el cliente real de store/stripe.js sobre un Stripe de mentira por HTTP, stripe-fake.cjs; la firma del webhook sí
// es la real), PayPal (igual, paypal-fake.cjs; solo con `paypal`, la lista de sus países) y Telegram (FAKE).
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Readable } = require('stream');
const { insertDoorInTx } = require('../../catalog/door-store');
const { ensureProfileInTx } = require('../../catalog/profiles');
const { createLibraryTx } = require('../../catalog/library-tx');
const { createInbox } = require('../../social/inbox');
const { buildStoreServices } = require('../../store');
const { signPayload, createStripeClient } = require('../../store/stripe');
const { createStripeFake } = require('./stripe-fake.cjs');
const { createCardsFake } = require('./stripe-cards-fake.cjs');
const { createPaypalClient } = require('../../store/paypal');
const { createPaypalFake } = require('./paypal-fake.cjs');
const licenses = require('../../store/licenses');
const { modules, nativeLibrary, hdrOf, drain, sharing, key, sha } = require('./catalog-copies-lab.cjs');
const { testKeyring } = require('./catalog-file-keys.cjs');

const SECRET = 'whsec_test_0123456789abcdef';
const WEB = 'https://beatgaler.com';

// → { shop(opciones), seedBeat(m, lib, nombre), stop() } sobre ese pool (migraciones aplicadas y laboratorio preparado).
function storeLab(pool) {
const stops = [];
const one = async (sql, args) => (await pool.query(sql, args)).rows[0];

// El doble de Stripe: el cliente real contra el Stripe de mentira, anotando lo que la tienda le pide. `fake.set(cuenta, estado)` cambia
// lo que Stripe dice de una cuenta; `cards`: los dos cobros con tarjeta de una compra con impuesto (stripe-cards-fake.cjs).
function stripeDouble() {
  const fake = createStripeFake();
  const client = createStripeClient({ secretKey: 'sk_test_lab0123456789', fetchImpl: fake.fetch });
  const cards = createCardsFake();
  const cardsClient = createStripeClient({ secretKey: 'sk_test_lab0123456789', fetchImpl: cards.fetch });
  const d = { ...cardsClient, fake, cards, accounts: [], sessions: [], refunds: [], failNext: null,
    async createAccount(input) { const made = await client.createAccount(input); d.accounts.push({ id: made.id, ...input }); return made; },
    createAccountLink: client.createAccountLink, retrieveAccount: client.retrieveAccount, paidCardCountry: client.paidCardCountry,
    async createCheckoutSession(input) {
      if (d.failNext) { const e = d.failNext; d.failNext = null; throw e; }
      const made = await client.createCheckoutSession(input); d.sessions.push({ id: made.id, ...input }); return made;
    },
    async refundPayment(input) { const made = await (cards.payments.has(input.paymentIntent) ? cardsClient : client).refundPayment(input); d.refunds.push(input); return made; },
  };
  return d;
}

// Un beat subido como el navegador: MP3 (MASTER), WAV (FILES:0) y, si se pide, stems (FILES:1) y proyecto (PROJECT).
async function seedBeat(m, lib, name, { stems = false } = {}) {
  const hdr = hdrOf(lib);
  const files = [['m0', 'MASTER', 'MASTER', 'beat.mp3', 'audio/mpeg'], ['w0', 'FILES:0', 'WAV', 'beat.wav', 'audio/wav'], ...(stems ? [['s0', 'FILES:1', 'STEMS', 'stems.zip', 'application/zip']] : [])]
    .map(([partKey, slotKey, role, filename, mime]) => ({ partKey, slotKey, role, filename, mime, bytes: crypto.randomBytes(3000) }));
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT', metadata: { name, bpm: '140', tags: ['drill'] },
    parts: files.map((f) => ({ partKey: f.partKey, slotKey: f.slotKey, role: f.role, partIndex: 0, size: f.bytes.length, sha256: sha(f.bytes), filename: f.filename, mime: f.mime })) } });
  for (const f of files) {
    const cap = await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: f.partKey });
    assert.equal((await m.transport.uploadPart({ ...hdr, token: cap.token, stream: Readable.from([f.bytes]) })).status, 200);
  }
  await drain(m, pool, lib, ['TRANSFER_VERIFY']);
  assert.equal((await m.ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 200);
  return op.beatId;
}

// La tienda sobre el laboratorio. stripe: el doble, o un cliente real en modo de prueba (scripts/prueba-manual/pago-iva-real.mjs). → { m, stripe, mails, store, delivery, webhooks, send(evento), seller(), … }
function shop({ buyers = 'US,MX,ES', sellers = 'MX,US', handles = '', paypal = '', taxes = '', publishableKey = 'pk_test_lab0123456789', stripe = stripeDouble(), sendMail = null } = {}) {
  const m = modules(pool);
  const pp = createPaypalFake();
  const mails = []; const logs = [];
  const svc = buildStoreServices({ pool, authority: m.a, keyring: testKeyring(), fileKeys: m.fileKeys, env: { STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, BEATGALER_STORE_BUYER_COUNTRIES: buyers, BEATGALER_STORE_SELLER_COUNTRIES: sellers, BEATGALER_STORE_SELLER_HANDLES: handles, BEATGALER_STORE_PAYPAL_COUNTRIES: paypal, BEATGALER_STORE_TAX_COUNTRIES: taxes, STRIPE_PUBLISHABLE_KEY: publishableKey }, webOrigin: WEB, stripe,
    paypal: createPaypalClient({ clientId: 'paypal-test-client-id', clientSecret: 'paypal-test-client-secret', webhookId: 'WH0TEST1234567890', fetchImpl: pp.fetch }), log: (line) => logs.push(line),
    inbox: createInbox({ pool }), sendMail: async (msg) => { await sendMail?.(msg); mails.push(msg); } });
  stops.push(svc.stop);
  let evt = 0;
  // Un evento firmado como lo firma Stripe; se recibe y se vacía la bandeja. → { received, results }
  async function send(type, object, { account, id = `evt_${crypto.randomBytes(6).toString('hex')}${++evt}`, created = Math.floor(Date.now() / 1000), signature } = {}) {
    const rawBody = Buffer.from(JSON.stringify({ id, type, created, account, data: { object } }));
    const received = await svc.webhooks.receive('STRIPE', { rawBody, headers: { 'stripe-signature': signature ?? signPayload({ rawBody, secret: SECRET }) } });
    const results = [];
    for (let r = await svc.webhooks.processOnce(); r; r = await svc.webhooks.processOnce()) results.push(r);
    return { id, received, results };
  }
  const retryNow = async () => {
    await pool.query("UPDATE store_webhook_events SET next_attempt_at = now() WHERE state = 'RECEIVED'");
    const results = [];
    for (let r = await svc.webhooks.processOnce(); r; r = await svc.webhooks.processOnce()) results.push(r);
    return results;
  };
  // Una biblioteca con perfil público que aún no vende, y la firma de quien empieza.
  async function producer() {
    const lib = await nativeLibrary(pool);
    await createLibraryTx({ pool, authority: m.a, variant: 'test' }).mutate(lib.userId, { era: lib.era, epoch: lib.epoch }, ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
    lib.handle = (await one('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).handle;
    return lib;
  }
  const sign = (lib, country, name = 'Ana Seller') => svc.store.startOnboarding({ userId: lib.userId, country, legalName: name, accept: true, termsVersion: licenses.SELLER_TERMS.version, ip: '198.51.100.7', ua: 'seller-agent' });
  const connectId = ({ url }) => new URL(url).searchParams.get('token');
  // Un productor listo para cobrar con PayPal: firma, aprueba en PayPal la orden que no se cobra y vuelve.
  async function paypalSeller(name = 'Alma Seller', country = 'ar') {
    const lib = await producer();
    lib.account = pp.approve(connectId(await sign(lib, country, name)), { country: country.toUpperCase() });
    assert.equal((await svc.store.finishPaypal({ userId: lib.userId })).seller.state, 'READY');
    return lib;
  }
  // Un aviso de PayPal recibido y procesado. → { received, results }
  async function paypalNotice(type, resource, opts) {
    const received = await svc.webhooks.receive('PAYPAL', pp.notice(type, resource, opts));
    const results = [];
    for (let r = await svc.webhooks.processOnce(); r; r = await svc.webhooks.processOnce()) results.push(r);
    return { id: received.eventId, received, results };
  }
  // Un productor listo para cobrar, con perfil público.
  async function seller(name = 'Ana Seller', country = 'mx') {
    const lib = await producer();
    const link = await sign(lib, country, name);
    assert.match(link.url, /^https:\/\/connect\.stripe\.test\//);
    assert.deepEqual([stripe.accounts.at(-1).handle, stripe.accounts.at(-1).profileUrl], [lib.handle, `${WEB}/${lib.handle}`], 'the account is born with the public profile as its website');
    assert.equal((await svc.store.refreshSeller({ userId: lib.userId })).seller.state, 'READY');
    lib.account = (await one('SELECT provider_account_id FROM store_sellers WHERE user_id = $1', [lib.userId])).provider_account_id;
    return lib;
  }
  // Un beat público a la venta con esas licencias ({TIER: precio | null = sugerido}).
  async function forSale(lib, name, tiers, { stems = false } = {}) {
    const beatId = await seedBeat(m, lib, name, { stems });
    await sharing(pool, lib, beatId, 'PUBLIC');
    await svc.store.putListing({ ...hdrOf(lib), beatId, tiers: Object.fromEntries(Object.entries(tiers).map(([t, p]) => [t, p === null ? {} : { priceMinor: p }])) });
    return beatId;
  }
  // Lo que un comprador ve en la hoja: los archivos que hoy trae esa licencia en ese beat y los samples declarados.
  const seen = async (lib, beatId, tier) => {
    const listing = (await svc.store.getListing({ userId: lib.userId, beatId }).catch(() => null))?.listing;
    return { files: listing?.tiers.find((t) => t.tier === tier)?.files ?? [], samples: listing?.samples ?? false };
  };
  const buy = async (lib, beatId, tier, priceMinor, over = {}) => svc.store.checkout({ handle: lib.handle, beatId, tier, priceMinor, ...await seen(lib, beatId, tier), termsVersion: licenses.TERMS_VERSION, accept: true,
    legalName: 'Bo Buyer', country: 'us', email: 'bo@buyer.invalid', ip: '203.0.113.9', ua: 'test-agent', limitKey: `k-${crypto.randomUUID()}`, ...over });
  const tokenOf = (order) => order.orderPath.split('/').pop();
  // El «pagado» de Stripe para un pedido, tal como lo creó la tienda (lo que cambie `over` es lo que falsea la prueba).
  const paidEvent = (order, over = {}) => {
    const s = stripe.sessions.find((x) => x.orderId === order.orderId);
    return [{ id: s.id, payment_status: 'paid', amount_total: s.amountMinor, currency: s.currency, payment_intent: `pi_${order.orderId.slice(0, 8)}`, customer_details: { address: { country: 'US', state: 'CA' } }, metadata: { beatgaler_order_id: order.orderId }, client_reference_id: order.orderId, ...over }, { account: s.account }];
  };
  const pay = async (order) => { const [object, opts] = paidEvent(order); return send('checkout.session.completed', object, opts); };
  return { m, stripe, pp, mails, logs, ...svc, producer, sign, connectId, paypalSeller, paypalNotice, send, retryNow, seller, forSale, buy, tokenOf, paidEvent, pay };
}
return { shop, seedBeat, stop: () => Promise.all(stops.map((stop) => stop())) };
}

module.exports = { storeLab, SECRET, WEB };
