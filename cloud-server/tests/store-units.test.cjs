'use strict';
// Ola 7 · piezas puras de la tienda: la tabla de las 5 licencias y su contrato (store/licenses.js sobre store/license-v2.en.md) y el
// cliente de Stripe por HTTP con un `fetch` doble (store/stripe.js). Sin red ni base de datos.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const licenses = require('../store/licenses');
const { createStripeClient, verifyWebhook, signPayload, StripeError, API_VERSION } = require('../store/stripe');
const { createStripeFake } = require('./helpers/stripe-fake.cjs');
const { createWhopClient, verifyWhopWebhook, signWhopPayload, EUROPE } = require('../store/whop');
const { createWhopFake } = require('./helpers/whop-fake.cjs');
const { buildStoreServices } = require('../store');
const { testKeyring } = require('./helpers/catalog-file-keys.cjs');

const base = { sellerName: 'Ana Seller', sellerHandle: 'ana', sellerCountry: 'US', sellerSignedAt: '2026-12-01T10:00:00Z', buyerName: 'Bo Buyer', beatTitle: 'Haze', date: '2026-12-24T12:30:00Z', orderId: 'order-1' };

const ALL = ['MP3', 'WAV', 'STEMS', 'PROJECT'];
const filesFor = (tier, has = ALL, opts) => licenses.filesOf(tier, has, opts);

test('las 5 licencias: precios sugeridos, archivos y límites aprobados; comisión 0 en un solo valor', () => {
  assert.deepEqual(licenses.TIERS.map((t) => [t, licenses.licenseOf(t).suggestedPriceMinor, filesFor(t)]), [
    ['BASIC', 2900, ['MP3']], ['PREMIUM', 4900, ['MP3', 'WAV']], ['TRACKOUT', 9900, ['MP3', 'WAV', 'STEMS']], ['UNLIMITED', 19900, ['MP3', 'WAV', 'STEMS']], ['EXCLUSIVE', 49900, ['MP3', 'WAV', 'STEMS']]]);
  assert.deepEqual(filesFor('EXCLUSIVE', ALL, { includeProject: true }), ['MP3', 'WAV', 'STEMS', 'PROJECT']);
  assert.deepEqual(filesFor('UNLIMITED', ALL, { includeProject: true }), ['MP3', 'WAV', 'STEMS'], 'the project only travels with the exclusive');
  const l = (t) => licenses.licenseOf(t).limits;
  assert.deepEqual([l('BASIC').audioStreams, l('BASIC').sales, l('BASIC').videoStreams, l('BASIC').contentId], [100_000, 2_000, 0, 'NONE']);
  assert.deepEqual([l('PREMIUM').audioStreams, l('TRACKOUT').audioStreams, l('UNLIMITED').audioStreams, l('EXCLUSIVE').exclusive], [250_000, 500_000, null, true]);
  assert.deepEqual([licenses.PLATFORM_FEE_BPS, licenses.feeOf(49900)], [0, 0]);
  assert.deepEqual([['MASTER', 'MASTER'], ['ARTWORK', 'ARTWORK'], ['FILES:0', 'WAV'], ['FILES:1', 'STEMS'], ['FILES:2', 'SAMPLES'], ['PROJECT', 'PROJECT']].map(([slotKey, role]) => licenses.fileClassOf({ slotKey, role })),
    ['MP3', 'MP3', 'WAV', 'STEMS', null, 'PROJECT']);
  assert.throws(() => licenses.licenseOf('GOLD'));
});

test('qué hace falta para vender cada licencia, y qué se incluye solo si el beat lo tiene', () => {
  const sells = (has) => licenses.TIERS.filter((t) => !licenses.missingFiles(t, has).length);
  assert.deepEqual(sells(['MP3']), ['BASIC']);
  assert.deepEqual(sells(['MP3', 'WAV']), ['BASIC', 'PREMIUM', 'UNLIMITED', 'EXCLUSIVE']);
  assert.deepEqual(sells(['MP3', 'WAV', 'STEMS']), licenses.TIERS);
  assert.deepEqual(sells(['MP3', 'STEMS']), ['BASIC'], 'stems alone open nothing');
  assert.deepEqual([licenses.missingFiles('TRACKOUT', ['MP3']), licenses.missingFiles('TRACKOUT', ['MP3', 'WAV'])], [['WAV', 'STEMS'], ['STEMS']]);
  for (const t of ['UNLIMITED', 'EXCLUSIVE']) assert.deepEqual([filesFor(t, ['MP3', 'WAV']), filesFor(t, ['MP3', 'WAV', 'STEMS'])], [['MP3', 'WAV'], ['MP3', 'WAV', 'STEMS']], t);
  assert.deepEqual(filesFor('PREMIUM'), ['MP3', 'WAV'], 'what a license does not include is never added');
  assert.deepEqual(filesFor('EXCLUSIVE', ['MP3', 'WAV'], { includeProject: true }), ['MP3', 'WAV'], 'a project the beat does not have is not promised');
  // El resumen y la fila «Files» del contrato dicen esos mismos archivos; nada que no se entrega.
  const files = filesFor('UNLIMITED', ['MP3', 'WAV']);
  const text = licenses.renderTerms({ ...base, tier: 'UNLIMITED', files, priceMinor: 19900 }).text;
  assert.match(text, /\| \*\*Files\*\* \| MP3, WAV \|/);
  assert.ok(!text.includes('Track stems'));
  assert.deepEqual(licenses.summaryOf('UNLIMITED', { files }).files, ['MP3', 'WAV']);
  assert.throws(() => licenses.renderTerms({ ...base, tier: 'TRACKOUT', files, priceMinor: 9900 }), TypeError, 'no contract without the files it needs');
});

test('el contrato sale de license-v2.en.md: sin huecos, con huella, igual que el resumen; la exclusiva nunca dice «perpetual»', () => {
  // Los valores por licencia del código son, palabra por palabra, los del documento legal.
  const flat = (o) => (typeof o === 'string' ? [o] : Object.values(o).flatMap(flat));
  assert.deepEqual(flat(licenses.TEXT).filter((t) => t && t !== licenses.TEXT.noLimits && !licenses.LICENSE_SOURCE.includes(t)), []);
  for (const tier of licenses.TIERS) {
    for (const sellerCountry of ['US', 'MX']) {
      const priceMinor = licenses.licenseOf(tier).suggestedPriceMinor;
      const files = filesFor(tier);
      const t = licenses.renderTerms({ ...base, tier, files, sellerCountry, priceMinor, priorLicenses: 2 });
      const again = licenses.renderTerms({ ...base, tier, files, sellerCountry, priceMinor, priorLicenses: 2 });
      assert.deepEqual([t.version, t.sha256, t.sha256], ['v2', again.sha256, crypto.createHash('sha256').update(t.text).digest('hex')]);
      assert.ok(!/\{\{|\}\}|undefined|perpetual/i.test(t.text), `${tier} has no gaps`);
      const summary = licenses.summaryOf(tier, { files, sellerCountry });
      // Lo que promete el resumen está en el contrato: cada límite y el plazo.
      for (const line of summary.highlights.filter((h) => !h.startsWith('Term:'))) assert.ok(t.text.includes(line), `${tier}: ${line}`);
      assert.ok(t.text.includes(licenses.termOf(tier, sellerCountry).clause));
      assert.ok(summary.highlights.includes(`Term: ${summary.term}.`));
      for (const piece of ['Ana Seller (@ana)', sellerCountry === 'MX' ? 'Mexico' : 'United States', 'Bo Buyer', 'Haze', 'order-1', '2026-12-24', 'Licensor: Ana Seller, 2026-12-01 10:00 UTC', 'Licensee: Bo Buyer, 2026-12-24 12:30 UTC', '50% of the songwriting']) {
        assert.ok(t.text.includes(piece), `${tier}: ${piece}`);
      }
    }
  }
  assert.deepEqual(['BASIC', 'EXCLUSIVE'].flatMap((t) => ['US', 'MX'].map((c) => licenses.termOf(t, c).label)), ['10 years', '10 years', 'As long as copyright lasts', '15 years']);
  const ex = licenses.renderTerms({ ...base, tier: 'EXCLUSIVE', files: filesFor('EXCLUSIVE', ALL, { includeProject: true }), priceMinor: 49900, priorLicenses: 3 }).text;
  assert.ok(ex.includes('3 earlier licenses') && ex.includes('Project file') && !ex.includes('When a limit is reached'));
  assert.ok(licenses.renderTerms({ ...base, tier: 'BASIC', files: ['MP3'], priceMinor: 2900 }).text.includes('**When a limit is reached,**'));
  assert.notEqual(licenses.renderTerms({ ...base, tier: 'BASIC', files: ['MP3'], priceMinor: 2900 }).sha256, licenses.renderTerms({ ...base, tier: 'BASIC', files: ['MP3'], priceMinor: 3000 }).sha256);
  // Un nombre con llaves o saltos de línea no puede colar texto en el contrato.
  for (const bad of ['{{price}}', 'a\nb', 'a|b', '']) assert.throws(() => licenses.renderTerms({ ...base, tier: 'BASIC', files: ['MP3'], priceMinor: 2900, buyerName: bad }), TypeError);
  assert.throws(() => licenses.renderTerms({ ...base, tier: 'BASIC', files: ['MP3'], priceMinor: 50 }), TypeError);
  assert.match(licenses.SELLER_TERMS.sha256, /^[0-9a-f]{64}$/);
});

test('samples sin limpiar: el contrato licencia solo lo del productor, prohíbe publicar y Content ID hasta limpiarlos; sin declararlos, la garantía de siempre', () => {
  for (const tier of licenses.TIERS) {
    const files = filesFor(tier);
    const at = { ...base, tier, files, priceMinor: licenses.licenseOf(tier).suggestedPriceMinor };
    const clean = licenses.renderTerms(at).text;
    assert.match(clean, /\| \*\*Samples\*\* \| None that need to be cleared \|/);
    assert.match(clean, /the Beat contains no recording or composition by someone else without permission/);
    assert.match(clean, /without saying that it has a sample that is not cleared breaks this promise/);
    assert.ok(!clean.includes('uncleared samples'), `${tier}: nothing about uncleared samples when there are none`);
    assert.ok(!licenses.summaryOf(tier, { files }).highlights.some((h) => /sample/i.test(h)));

    const dirty = licenses.renderTerms({ ...at, samples: true }).text;
    assert.ok(!/\{\{|\}\}|undefined/.test(dirty));
    assert.match(dirty, /\| \*\*Samples\*\* \| Contains uncleared samples\. See section 9 \|/);
    assert.ok(!dirty.includes('the Beat contains no recording or composition by someone else'), `${tier}: the promise that is not true is gone`);
    for (const said of [/gives no rights in the samples/, /does not promise that their owners will give permission/, /Before releasing, selling or streaming the New Song.*must get written permission/, /it applies before everything else in this agreement/]) assert.match(dirty, said);
    // §8 vale para las cinco: la exclusiva puede registrar la canción, pero no hasta limpiarlos.
    assert.match(/## 8\. Content ID\n\n(.*)/.exec(dirty)[1], /Until the samples are cleared, the Licensee may not register the New Song/, tier);
    const summary = licenses.summaryOf(tier, { files, samples: true });
    assert.deepEqual([summary.samples, summary.highlights[0]], [true, 'Contains uncleared samples.']);
    assert.ok(dirty.includes(summary.highlights[0].slice(0, -1)));
  }
});

test('firma del webhook de Stripe: solo el cuerpo exacto, el secreto correcto y una hora reciente', () => {
  const secret = 'whsec_unit_0123456789';
  const rawBody = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'x.y', data: { object: { id: 'o' } } }));
  const now = () => 1_800_000_000_000;
  const t = Math.floor(now() / 1000);
  const good = signPayload({ rawBody, secret, timestamp: t });
  assert.equal(verifyWebhook({ rawBody, signatureHeader: good, secret, now }).id, 'evt_1');
  assert.equal(verifyWebhook({ rawBody, signatureHeader: `${signPayload({ rawBody, secret: 'whsec_old_secret_00', timestamp: t })},${good.split(',')[1]}`, secret, now }).id, 'evt_1', 'several v1 during a secret rotation');
  const bad = [undefined, 42, '', 'v1=abc', `t=${t}`, `t=${t},v1=${'0'.repeat(64)}`, good.replace(/v1=./, 'v1=g'), signPayload({ rawBody, secret: 'whsec_other_secret_0', timestamp: t }),
    signPayload({ rawBody, secret, timestamp: t - 301 }), signPayload({ rawBody, secret, timestamp: t + 301 }), `${good},${'x'.repeat(3000)}`];
  for (const signatureHeader of bad) assert.throws(() => verifyWebhook({ rawBody, signatureHeader, secret, now }), (e) => e instanceof StripeError && e.code === 'SIGNATURE_INVALID');
  assert.throws(() => verifyWebhook({ rawBody: Buffer.concat([rawBody, Buffer.from('\n')]), signatureHeader: good, secret, now }), StripeError);
  assert.throws(() => verifyWebhook({ rawBody: rawBody.toString(), signatureHeader: good, secret, now }), StripeError, 'only the raw bytes');
  const notEvent = Buffer.from('{"id":1}');
  assert.throws(() => verifyWebhook({ rawBody: notEvent, signatureHeader: signPayload({ rawBody: notEvent, secret, timestamp: t }), secret, now }), StripeError);
});

test('cliente de Stripe: la cuenta del productor por Accounts v2 (alta, enlace, estado), una sola versión de la API y país no admitido', async () => {
  const fake = createStripeFake();
  const stripe = createStripeClient({ secretKey: 'sk_test_unitkey0123456789', fetchImpl: fake.fetch });
  // Stripe ya no deja crear cuentas por v1 en plataformas nuevas.
  assert.equal((await fake.fetch('https://api.stripe.com/v1/accounts', { method: 'POST', headers: { authorization: 'Bearer sk_test_x' }, body: 'country=MX' })).status, 400);

  const { id } = await stripe.createAccount({ country: 'MX', userId: 'u1', displayName: 'Ana Seller' });
  assert.match(id, /^acct_/);
  assert.deepEqual([fake.calls.at(-1).route, fake.calls.at(-1).headers['stripe-version'], fake.calls.at(-1).headers['idempotency-key'], fake.calls.at(-1).headers['stripe-account'], fake.calls.at(-1).body],
    ['POST /v2/core/accounts', API_VERSION, `bg-seller-${crypto.createHash('sha256').update(JSON.stringify(['u1', null, fake.calls.at(-1).body])).digest('hex')}`, undefined, { display_name: 'Ana Seller', dashboard: 'full', identity: { country: 'mx' },
      configuration: { merchant: { capabilities: { card_payments: { requested: true } } } }, defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } }, metadata: { beatgaler_user_id: 'u1' } }]);
  assert.equal((await stripe.createAccount({ country: 'MX', userId: 'u1', displayName: 'Ana Seller' })).id, id, 'the same producer never gets two accounts');
  // Otro país u otro nombre es otra petición para Stripe (repetir la clave con otro cuerpo sería un error suyo).
  const keyOf = async (input) => { await stripe.createAccount(input).catch(() => {}); return fake.calls.at(-1).headers['idempotency-key']; };
  assert.equal(new Set([await keyOf({ country: 'MX', userId: 'u1', displayName: 'Ana Seller' }), await keyOf({ country: 'US', userId: 'u1', displayName: 'Ana Seller' }), await keyOf({ country: 'MX', userId: 'u1', displayName: 'Ana S.' })]).size, 3);
  // Recién creada: faltan los datos del productor. Tras el alta cobra; en revisión ni cobra ni se le pide nada.
  assert.deepEqual(await stripe.retrieveAccount(id), { id, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, country: 'MX', countrySupported: true });
  assert.deepEqual(fake.calls.at(-1).query, { 'include[0]': 'configuration.merchant', 'include[1]': 'identity' });
  const link = await stripe.createAccountLink({ account: id, refreshUrl: 'https://beatgaler.com/?store=onboarding-refresh', returnUrl: 'https://beatgaler.com/?store=onboarding-return' });
  assert.match(link.url, /^https:\/\/connect\.stripe\.test\/setup\//);
  assert.deepEqual(fake.calls.at(-1).body, { account: id, use_case: { type: 'account_onboarding', account_onboarding: { refresh_url: 'https://beatgaler.com/?store=onboarding-refresh', return_url: 'https://beatgaler.com/?store=onboarding-return' } } });
  assert.deepEqual(await stripe.retrieveAccount(id), { id, chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true, country: 'MX', countrySupported: true });
  fake.set(id, 'pending');
  assert.deepEqual(await stripe.retrieveAccount(id), { id, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: true, country: 'MX', countrySupported: true });
  // Un país en el que la cuenta se crea pero no podrá cobrar.
  const ar = await stripe.createAccount({ country: 'AR', userId: 'u-ar', displayName: 'X Y' });
  assert.deepEqual(await stripe.retrieveAccount(ar.id), { id: ar.id, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: true, country: 'AR', countrySupported: false });
  // Todas las llamadas llevan la misma versión, también las de /v1 sobre la cuenta.
  await stripe.refundPayment({ account: id, payment: 'pi_1', orderId: 'ord-1' });
  assert.deepEqual([...new Set(fake.calls.slice(1).map((c) => c.headers['stripe-version']))], [API_VERSION]);
  // País donde Stripe no abre cuentas (sin código, solo mensaje) o que no reconoce.
  for (const country of ['VE', 'ZZ']) await assert.rejects(stripe.createAccount({ country, userId: `u-${country}`, displayName: 'X Y' }), (e) => e instanceof StripeError && e.code === 'COUNTRY_UNSUPPORTED');
  await assert.rejects(stripe.retrieveAccount('acct_1Missing'), (e) => e.code === 'NOT_FOUND' && e.status === 404);
});

test('cliente de Stripe: cargo directo en la cuenta del productor, importe del servidor, sin comisión con 0; la clave nunca sale en un error', async () => {
  const calls = [];
  const secretKey = 'sk_test_unitkey0123456789';
  let reply = () => ({ ok: true, status: 200, json: async () => ({ id: 'obj_1', url: 'https://stripe.test/u' }) });
  const fetchImpl = async (url, init) => { calls.push({ url, ...init, form: Object.fromEntries(new URLSearchParams(init.body || '')) }); return reply(); };
  const stripe = createStripeClient({ secretKey, fetchImpl });

  const order = { account: 'acct_1A', orderId: 'ord-1', amountMinor: 4900, currency: 'usd', productName: 'Haze — Premium license', customerEmail: 'bo@buyer.invalid', successUrl: 'https://beatgaler.com/o/t', cancelUrl: 'https://beatgaler.com/o/t?canceled=1', expiresAt: new Date(1_800_000_000_000) };
  assert.deepEqual(await stripe.createCheckoutSession(order), { id: 'obj_1', url: 'https://stripe.test/u' });
  const c = calls.at(-1);
  assert.deepEqual([c.headers['stripe-account'], c.headers['idempotency-key'], c.headers.authorization, c.form.mode, c.form['line_items[0][price_data][unit_amount]'], c.form['line_items[0][price_data][currency]'],
    c.form['metadata[beatgaler_order_id]'], c.form['payment_intent_data[metadata][beatgaler_order_id]'], c.form.client_reference_id, c.form.expires_at],
  ['acct_1A', 'bg-order-ord-1', `Bearer ${secretKey}`, 'payment', '4900', 'usd', 'ord-1', 'ord-1', 'ord-1', '1800000000']);
  assert.ok(!Object.keys(c.form).some((k) => k.includes('application_fee')), 'commission 0 sends no fee');
  assert.deepEqual(Object.entries(c.form).filter(([k]) => k.includes('payment_method_types')), [['allowed_payment_method_types[0]', 'card']], 'card only: the payment is known at once');
  await stripe.createCheckoutSession({ ...order, feeMinor: 490 });
  assert.equal(calls.at(-1).form['payment_intent_data[application_fee_amount]'], '490', 'the single switch for a future commission');
  await stripe.refundPayment({ account: 'acct_1A', payment: 'pi_1', orderId: 'ord-1' });
  assert.deepEqual([calls.at(-1).url, calls.at(-1).headers['stripe-account'], calls.at(-1).form.payment_intent], ['https://api.stripe.com/v1/refunds', 'acct_1A', 'pi_1']);

  // Errores: solo el código; ni la clave ni el mensaje de Stripe (puede citar datos de personas).
  reply = () => ({ ok: false, status: 400, json: async () => ({ error: { code: 'account_invalid', message: `secret ${secretKey} bo@buyer.invalid` } }) });
  await assert.rejects(stripe.createCheckoutSession(order), (e) => e instanceof StripeError && e.code === 'ACCOUNT_INVALID' && !JSON.stringify([e.message, e]).includes('sk_test') && !e.message.includes('buyer'));
  reply = () => { throw new Error(`connect failed ${secretKey}`); };
  await assert.rejects(stripe.retrieveAccount('acct_1A'), (e) => e.code === 'NETWORK' && e.retryable && !e.message.includes('sk_test'));
  await assert.rejects(stripe.createCheckoutSession({ ...order, account: 'acct_1A/../x' }), (e) => e.code === 'ACCOUNT_INVALID');
  assert.throws(() => createStripeClient({ secretKey: 'pk_test_notasecretkey' }));
});

test('correo de una compra: el enlace del pedido es un enlace, no un código, y no dice «si no lo pediste»', () => {
  const { renderAccountEmail } = require('../account-email-ses');
  const url = 'https://beatgaler.com/o/AAAAAAAAAAAAAAAAAAAAAA';
  assert.match(renderAccountEmail('store_purchase_europe', url).text, /14-day right to cancel\.$/);
  const mail = renderAccountEmail('store_purchase', url);
  assert.ok(mail.html.includes(`<a href="${url}"`) && mail.text.includes(url));
  assert.doesNotMatch(mail.html + mail.text, /did not request|letter-spacing:6px/);
  // Los correos con código siguen igual.
  assert.match(renderAccountEmail('password_reset', '123456').html, /letter-spacing:6px[^>]*>123456</);
});

test('alta de vendedor: la cuenta nace con lo que ya sabemos para que Stripe no lo pregunte; nada privado; un dato opcional rechazado no impide el alta', async () => {
  const calls = [];
  let reject = false;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ key: init.headers['idempotency-key'], body });
    if (reject && body.configuration.merchant.mcc) return { ok: false, status: 400, json: async () => ({ error: { code: 'invalid_fields', message: "Some fields in the request were invalid: 'configuration.merchant.mcc: nope'" } }) };
    return { ok: true, status: 200, json: async () => ({ id: 'acct_1New' }) };
  };
  const stripe = createStripeClient({ secretKey: 'sk_test_unitkey0123456789', fetchImpl });
  const input = { country: 'MX', userId: 'u1', displayName: 'Ana Seller', handle: 'a.very_long.producer77', profileUrl: 'https://beatgaler.com/a.very_long.producer77' };
  await stripe.createAccount(input);
  const { body } = calls[0];
  assert.deepEqual([body.configuration.merchant.mcc, body.configuration.merchant.statement_descriptor, body.configuration.merchant.support, body.defaults.profile],
    ['5815', { descriptor: 'BEATGALER A.VERY_LONG.', prefix: 'BEATGALER' }, { url: input.profileUrl }, { business_url: input.profileUrl, product_description: 'Beat licenses (digital music files) sold through BeatGaler.' }]);
  // Lo que ve el comprador en su extracto cumple las reglas de Stripe con cualquier @ (3 a 20 caracteres de [a-z0-9._]).
  for (const handle of ['abc', '123', 'a.b', 'x'.repeat(20), '9._9._9._9._9._9._9.']) {
    await stripe.createAccount({ ...input, handle });
    const { descriptor, prefix } = calls.at(-1).body.configuration.merchant.statement_descriptor;
    assert.ok(/^[A-Z0-9._ ]{5,22}$/.test(descriptor) && /[A-Z]/.test(descriptor) && descriptor === descriptor.trim() && /^[A-Z]{2,10}$/.test(prefix), descriptor);
  }
  // Ni correo, ni teléfono, ni tipo de persona: eso lo contesta el productor en Stripe.
  assert.doesNotMatch(JSON.stringify(body), /email|phone|entity_type|individual|company/);
  // Stripe rechaza un dato opcional → la cuenta se crea igual, sin ellos, y como otra petición (otra clave).
  reject = true; calls.length = 0;
  assert.deepEqual(await stripe.createAccount(input), { id: 'acct_1New' });
  assert.deepEqual([calls.length, calls[1].body.configuration.merchant, calls[1].body.defaults.profile, calls[0].key !== calls[1].key], [2, { capabilities: { card_payments: { requested: true } } }, undefined, true]);
  // Repetir la misma petición lleva la misma clave (Stripe devuelve la misma cuenta); un país no admitido no se reintenta.
  reject = false; calls.length = 0;
  await stripe.createAccount(input); await stripe.createAccount(input);
  assert.equal(calls[0].key, calls[1].key);
});

test('firma del webhook de Whop: el ejemplo oficial, el cuerpo exacto y una hora reciente; de qué pago habla cada aviso', () => {
  const secret = 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const rawBody = Buffer.from('{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}');
  const headers = { id: 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', timestamp: '1786381404', signature: 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=' };
  const now = () => 1786381404000;
  assert.deepEqual(verifyWhopWebhook({ rawBody, headers, secret, now }), { id: headers.id, type: 'payment.succeeded', account: null, payment: null });
  assert.equal(verifyWhopWebhook({ rawBody, headers: { ...headers, signature: `v1,AAAA ${headers.signature}` }, secret, now }).id, headers.id, 'several signatures during a rotation');
  for (const over of [{ signature: undefined }, { signature: 'v1,AAAA' }, { signature: headers.signature.slice(3) }, { id: 'msg_other' }, { timestamp: '1786381405' }, { timestamp: undefined }]) {
    assert.throws(() => verifyWhopWebhook({ rawBody, headers: { ...headers, ...over }, secret, now }), (e) => e.code === 'SIGNATURE_INVALID', JSON.stringify(over));
  }
  assert.throws(() => verifyWhopWebhook({ rawBody, headers, secret, now: () => now() + 301_000 }), (e) => e.code === 'SIGNATURE_INVALID');
  assert.throws(() => verifyWhopWebhook({ rawBody: Buffer.concat([rawBody, Buffer.from(' ')]), headers, secret, now }), (e) => e.code === 'SIGNATURE_INVALID');
  const read = (type, data) => {
    const body = Buffer.from(JSON.stringify({ id: 'msg_1', type, account_id: 'biz_1A', data }));
    return verifyWhopWebhook({ rawBody: body, headers: signWhopPayload({ rawBody: body, secret, id: 'msg_1' }), secret });
  };
  assert.deepEqual([read('payment.succeeded', { id: 'pay_1' }), read('refund.updated', { id: 'rf_1', payment_id: 'pay_2' }), read('dispute.created', { id: 'dp_1', payment: { id: 'pay_3' } }), read('account.updated', { id: 'biz_1A' })].map((e) => [e.account, e.payment]),
    [['biz_1A', 'pay_1'], ['biz_1A', 'pay_2'], ['biz_1A', 'pay_3'], ['biz_1A', null]]);
  // Un webhook creado sin fijar la versión llama a la cuenta de otra manera.
  const old = Buffer.from(JSON.stringify({ id: 'msg_2', type: 'payment.succeeded', company_id: 'biz_1A', data: { id: 'pay_1' } }));
  assert.equal(verifyWhopWebhook({ rawBody: old, headers: signWhopPayload({ rawBody: old, secret, id: 'msg_2' }), secret }).account, 'biz_1A');
});

test('cliente de Whop: el servidor sale del modo, los importes son exactos y un error solo lleva su código', async () => {
  const apiKey = 'whop_lab_0123456789abcdef';
  const fake = createWhopFake();
  const whop = createWhopClient({ apiKey, mode: 'sandbox', fetchImpl: fake.fetch });
  const account = (await whop.createAccount({ userId: 'u1', email: 'ana@seller.invalid', displayName: 'Ana', country: 'MX' })).id;
  const order = { account, orderId: 'ord-1', amountMinor: 2999, currency: 'usd', productName: 'Haze — Basic license', description: 'd', successUrl: 'https://beatgaler.com/o/t' };
  const page = await whop.createCheckoutSession(order);
  assert.deepEqual([fake.variants.get(page.id).initial_price, new Set(fake.calls.map((c) => c.host)).size, fake.calls[0].host], [29.99, 1, 'sandbox-api.whop.com']);
  const p = await whop.retrievePayment(fake.pay(page.id, { country: 'DE' }).id);
  assert.deepEqual([p.orderId, p.session, p.amountMinor, p.taxMinor, p.currency, p.country, p.card, p.paid, p.refunded], ['ord-1', page.id, 2999, 570, 'usd', 'DE', 'DE', true, false]);
  const cheaper = await whop.retrievePayment(fake.pay(page.id, { country: 'DE', discount: 1000 }).id);
  assert.deepEqual([cheaper.amountMinor, cheaper.taxMinor], [1999, 380], 'what was paid for the license, not its list price');
  // Un fallo a medias no deja nada a la venta.
  fake.failNext = 'POST /checkout_configurations';
  await assert.rejects(whop.createCheckoutSession(order), (e) => e.code === 'INTERNAL_SERVER_ERROR' && e.retryable && !JSON.stringify([e.message, e]).match(/whop_lab|buyer/));
  assert.equal(fake.variants.size, 1);
  await assert.rejects(whop.retrieveAccount('biz_1/../x'), (e) => e.code === 'ACCOUNT_INVALID');
  assert.throws(() => createWhopClient({ apiKey, mode: 'test' }));
  assert.throws(() => createWhopClient({ apiKey: '' }));
  assert.deepEqual([EUROPE.size, EUROPE.has('CH'), EUROPE.has('NO')], [28, false, false]);
});

test('interruptor de Europa: apagada por defecto; el entorno de prueba nunca en producción ni con Stripe real; una clave mala no impide arrancar', () => {
  const run = (env) => {
    const lines = [];
    const services = buildStoreServices({ pool: { connect() {}, query: async () => ({ rows: [] }) }, authority: {}, keyring: testKeyring(), fileKeys: { rewrapForHolder() {} }, webOrigin: 'https://beatgaler.com', stripe: null, env, log: (line) => lines.push(line) });
    services.stop();
    return [services.europe, lines];
  };
  const keys = { WHOP_API_KEY: 'whop_lab_0123456789abcdef', WHOP_WEBHOOK_SECRET: 'ws_test_0123456789abcdef' };
  assert.deepEqual([run({}), run(keys)], [[null, []], [null, []]]);
  for (const BEATGALER_STORE_EUROPE of ['on', 'off', 'sandbox']) assert.deepEqual(run({ ...keys, BEATGALER_STORE_EUROPE }), [BEATGALER_STORE_EUROPE, []]);
  for (const env of [{ BEATGALER_STORE_EUROPE: 'yes' }, { BEATGALER_STORE_EUROPE: 'sandbox', NODE_ENV: 'production' }, { BEATGALER_STORE_EUROPE: 'sandbox', STRIPE_SECRET_KEY: 'sk_live_0123456789' },
    { BEATGALER_STORE_EUROPE: 'on', WHOP_API_KEY: '' }, { BEATGALER_STORE_EUROPE: 'on', WHOP_WEBHOOK_SECRET: 'whsec_test_0123456789abcdef' }]) {
    const [open, lines] = run({ ...keys, ...env });
    assert.deepEqual([open, lines.length], [null, 1], JSON.stringify(env));
    assert.doesNotMatch(lines.join(), /0123456789/);
  }
});
