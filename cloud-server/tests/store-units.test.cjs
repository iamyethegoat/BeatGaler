'use strict';
// Ola 7 · piezas puras de la tienda: la tabla de las 5 licencias y su contrato (store/licenses.js sobre store/license-v1.en.md) y el
// cliente de Stripe por HTTP con un `fetch` doble (store/stripe.js). Sin red ni base de datos.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const licenses = require('../store/licenses');
const { createStripeClient, verifyWebhook, signPayload, StripeError } = require('../store/stripe');

const base = { sellerName: 'Ana Seller', sellerHandle: 'ana', sellerCountry: 'US', sellerSignedAt: '2026-12-01T10:00:00Z', buyerName: 'Bo Buyer', beatTitle: 'Haze', date: '2026-12-24T12:30:00Z', orderId: 'order-1' };

test('las 5 licencias: precios sugeridos, archivos y límites aprobados; comisión 0 en un solo valor', () => {
  assert.deepEqual(licenses.TIERS.map((t) => [t, licenses.licenseOf(t).suggestedPriceMinor, licenses.filesOf(t)]), [
    ['BASIC', 2900, ['MP3']], ['PREMIUM', 4900, ['MP3', 'WAV']], ['TRACKOUT', 9900, ['MP3', 'WAV', 'STEMS']], ['UNLIMITED', 19900, ['MP3', 'WAV', 'STEMS']], ['EXCLUSIVE', 49900, ['MP3', 'WAV', 'STEMS']]]);
  assert.deepEqual(licenses.filesOf('EXCLUSIVE', { includeProject: true }), ['MP3', 'WAV', 'STEMS', 'PROJECT']);
  assert.deepEqual(licenses.filesOf('UNLIMITED', { includeProject: true }), ['MP3', 'WAV', 'STEMS'], 'the project only travels with the exclusive');
  const l = (t) => licenses.licenseOf(t).limits;
  assert.deepEqual([l('BASIC').audioStreams, l('BASIC').sales, l('BASIC').videoStreams, l('BASIC').contentId], [100_000, 2_000, 0, 'NONE']);
  assert.deepEqual([l('PREMIUM').audioStreams, l('TRACKOUT').audioStreams, l('UNLIMITED').audioStreams, l('EXCLUSIVE').exclusive], [250_000, 500_000, null, true]);
  assert.deepEqual([licenses.PLATFORM_FEE_BPS, licenses.feeOf(49900)], [0, 0]);
  assert.deepEqual([['MASTER', 'MASTER'], ['ARTWORK', 'ARTWORK'], ['FILES:0', 'WAV'], ['FILES:1', 'STEMS'], ['FILES:2', 'SAMPLES'], ['PROJECT', 'PROJECT']].map(([slotKey, role]) => licenses.fileClassOf({ slotKey, role })),
    ['MP3', 'MP3', 'WAV', 'STEMS', null, 'PROJECT']);
  assert.throws(() => licenses.licenseOf('GOLD'));
});

test('el contrato sale de license-v1.en.md: sin huecos, con huella, igual que el resumen; la exclusiva nunca dice «perpetual»', () => {
  // Los valores por licencia del código son, palabra por palabra, los del documento legal.
  const flat = (o) => (typeof o === 'string' ? [o] : Object.values(o).flatMap(flat));
  assert.deepEqual(flat(licenses.TEXT).filter((t) => t && t !== licenses.TEXT.noLimits && !licenses.LICENSE_SOURCE.includes(t)), []);
  for (const tier of licenses.TIERS) {
    for (const sellerCountry of ['US', 'MX']) {
      const priceMinor = licenses.licenseOf(tier).suggestedPriceMinor;
      const t = licenses.renderTerms({ ...base, tier, sellerCountry, priceMinor, priorLicenses: 2 });
      const again = licenses.renderTerms({ ...base, tier, sellerCountry, priceMinor, priorLicenses: 2 });
      assert.deepEqual([t.version, t.sha256, t.sha256], ['v1', again.sha256, crypto.createHash('sha256').update(t.text).digest('hex')]);
      assert.ok(!/\{\{|\}\}|undefined|perpetual/i.test(t.text), `${tier} has no gaps`);
      const summary = licenses.summaryOf(tier, { sellerCountry });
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
  const ex = licenses.renderTerms({ ...base, tier: 'EXCLUSIVE', includeProject: true, priceMinor: 49900, priorLicenses: 3 }).text;
  assert.ok(ex.includes('3 earlier licenses') && ex.includes('Project file') && !ex.includes('When a limit is reached'));
  assert.ok(licenses.renderTerms({ ...base, tier: 'BASIC', priceMinor: 2900 }).text.includes('**When a limit is reached,**'));
  assert.notEqual(licenses.renderTerms({ ...base, tier: 'BASIC', priceMinor: 2900 }).sha256, licenses.renderTerms({ ...base, tier: 'BASIC', priceMinor: 3000 }).sha256);
  // Un nombre con llaves o saltos de línea no puede colar texto en el contrato.
  for (const bad of ['{{price}}', 'a\nb', 'a|b', '']) assert.throws(() => licenses.renderTerms({ ...base, tier: 'BASIC', priceMinor: 2900, buyerName: bad }), TypeError);
  assert.throws(() => licenses.renderTerms({ ...base, tier: 'BASIC', priceMinor: 50 }), TypeError);
  assert.match(licenses.SELLER_TERMS.sha256, /^[0-9a-f]{64}$/);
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

test('cliente de Stripe: cargo directo en la cuenta del productor, importe del servidor, sin comisión con 0; la clave nunca sale en un error', async () => {
  const calls = [];
  const secretKey = 'sk_test_unitkey0123456789';
  let reply = () => ({ ok: true, status: 200, json: async () => ({ id: 'obj_1', url: 'https://stripe.test/u', charges_enabled: true, payouts_enabled: false, details_submitted: true, country: 'mx' }) });
  const fetchImpl = async (url, init) => { calls.push({ url, ...init, form: Object.fromEntries(new URLSearchParams(init.body || '')) }); return reply(); };
  const stripe = createStripeClient({ secretKey, fetchImpl });
  assert.equal(stripe.livemode, false);

  await stripe.createAccount({ country: 'MX', userId: 'u1' });
  assert.deepEqual([calls[0].url, calls[0].headers['stripe-account'], calls[0].form], ['https://api.stripe.com/v1/accounts', undefined, {
    country: 'MX', 'controller[losses][payments]': 'stripe', 'controller[fees][payer]': 'account', 'controller[stripe_dashboard][type]': 'full', 'controller[requirement_collection]': 'stripe', 'metadata[beatgaler_user_id]': 'u1' }]);
  assert.deepEqual(await stripe.retrieveAccount('acct_1A'), { id: 'obj_1', chargesEnabled: true, payoutsEnabled: false, detailsSubmitted: true, country: 'MX' });

  const order = { account: 'acct_1A', orderId: 'ord-1', amountMinor: 4900, currency: 'usd', productName: 'Haze — Premium license', customerEmail: 'bo@buyer.invalid', successUrl: 'https://beatgaler.com/o/t', cancelUrl: 'https://beatgaler.com/o/t?canceled=1', expiresAt: new Date(1_800_000_000_000) };
  assert.deepEqual(await stripe.createCheckoutSession(order), { id: 'obj_1', url: 'https://stripe.test/u' });
  const c = calls.at(-1);
  assert.deepEqual([c.headers['stripe-account'], c.headers['idempotency-key'], c.headers.authorization, c.form.mode, c.form['line_items[0][price_data][unit_amount]'], c.form['line_items[0][price_data][currency]'],
    c.form['metadata[beatgaler_order_id]'], c.form['payment_intent_data[metadata][beatgaler_order_id]'], c.form.client_reference_id, c.form.expires_at],
  ['acct_1A', 'bg-order-ord-1', `Bearer ${secretKey}`, 'payment', '4900', 'usd', 'ord-1', 'ord-1', 'ord-1', '1800000000']);
  assert.ok(!Object.keys(c.form).some((k) => k.includes('application_fee')), 'commission 0 sends no fee');
  await stripe.createCheckoutSession({ ...order, feeMinor: 490 });
  assert.equal(calls.at(-1).form['payment_intent_data[application_fee_amount]'], '490', 'the single switch for a future commission');
  await stripe.refundPayment({ account: 'acct_1A', paymentIntent: 'pi_1', orderId: 'ord-1' });
  assert.deepEqual([calls.at(-1).url, calls.at(-1).headers['stripe-account'], calls.at(-1).form.payment_intent], ['https://api.stripe.com/v1/refunds', 'acct_1A', 'pi_1']);

  // Errores: solo el código; ni la clave ni el mensaje de Stripe (puede citar datos de personas).
  reply = () => ({ ok: false, status: 400, json: async () => ({ error: { code: 'account_invalid', message: `secret ${secretKey} bo@buyer.invalid` } }) });
  await assert.rejects(stripe.createCheckoutSession(order), (e) => e instanceof StripeError && e.code === 'ACCOUNT_INVALID' && !JSON.stringify([e.message, e]).includes('sk_test') && !e.message.includes('buyer'));
  reply = () => { throw new Error(`connect failed ${secretKey}`); };
  await assert.rejects(stripe.retrieveAccount('acct_1A'), (e) => e.code === 'NETWORK' && e.retryable && !e.message.includes('sk_test'));
  await assert.rejects(stripe.createCheckoutSession({ ...order, account: 'acct_1A/../x' }), (e) => e.code === 'ACCOUNT_INVALID');
  assert.throws(() => createStripeClient({ secretKey: 'pk_test_notasecretkey' }));
});
