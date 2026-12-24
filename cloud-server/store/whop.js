'use strict';
// Ola 7 · Whop por HTTP (sin SDK): la vía de pago para compradores de la Unión Europea y el Reino Unido. Cada productor cobra en su propia
// subcuenta, sin comisión de BeatGaler; Whop suma el impuesto al precio y lo gestiona. Todo lo demás de la tienda es común.
//  - createWhopClient: las llamadas que usa la tienda, con una sola versión de la API. La clave llega del entorno y nunca va a logs ni a errores.
//  - Cada pedido tiene su producto (el nombre que ve el comprador), su variante (un solo uso, solo tarjeta y siempre en dólares) y su página
//    de pago. El id de la variante es la «sesión de pago» del pedido, y con él se encuentran sus pagos. Al cerrar un pedido sin pagar se borran.
//  - verifyWhopWebhook: la firma de Whop (Standard Webhooks). El aviso solo dice qué pago o cuenta mirar: el estado se lee siempre de la API.

const crypto = require('crypto');
const { PaymentError } = require('./payment-error');

const API_BASE = Object.freeze({ on: 'https://api.whop.com/api/v1', sandbox: 'https://sandbox-api.whop.com/api/v1' });
const API_VERSION = '2026-12-23';
const TIMEOUT_MS = 15_000;
const SIGNATURE_TOLERANCE_S = 300;
// Los países que se cobran por Whop: los 27 de la Unión Europea y el Reino Unido. Nunca van por Stripe.
const EUROPE = Object.freeze(new Set(['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']));
const TAX_CATEGORY = 'bundle'; // la que corresponde a una licencia de música; si Whop pone otra, no se vende
const CARD_ONLY = Object.freeze({ enabled: ['card'], include_platform_defaults: false });
const ID_RE = { account: /^biz_[A-Za-z0-9]{1,64}$/, product: /^prod_[A-Za-z0-9]{1,64}$/, variant: /^plan_[A-Za-z0-9]{1,64}$/, payment: /^pay_[A-Za-z0-9]{1,64}$/ };
const isWhopAccount = (account) => ID_RE.account.test(String(account));

const upper2 = (v) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);
// { amount: '10.43', currency: 'usd' } → centavos, o null si no hay importe o no es exacto al centavo.
function minorOf(money) {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(money?.amount ?? ''));
  if (!m || /[1-9]/.test((m[2] || '').slice(2))) return null;
  return Number(m[1]) * 100 + Number((m[2] || '').slice(0, 2).padEnd(2, '0'));
}

// Lo que la tienda mira de una subcuenta. READY = puede cobrar en Europa; CHECKING = Whop aún revisa algo; ACTION = falta algo del productor.
// taxed: Whop gestiona el impuesto y lo suma al precio. Con una versión anterior de la API esos dos campos van sueltos en la cuenta.
function accountFacts(a) {
  const taxed = (a.tax?.remitted_by ?? a.tax_remitted_by) === 'whop' && (a.tax?.price_behavior ?? a.tax_type) === 'exclusive';
  const checks = [a.verification?.individual?.status, a.verification?.business?.status];
  const verified = checks.includes('approved');
  const ready = verified && taxed && a.status === 'active' && a.capabilities?.accept_card_payments === 'active' && a.negative_balance_liability === 'whop';
  const waiting = a.status !== 'suspended' && (verified || checks.includes('pending') || checks.includes('manual_review'));
  return { id: String(a.id), taxed, state: ready ? 'READY' : waiting ? 'CHECKING' : 'ACTION' };
}

const REFUNDED = new Set(['refunded', 'auto_refunded']);
const DISPUTED = new Set(['open_dispute', 'dispute_needs_response', 'dispute_under_review']); // los avisos previos (dispute_warning…) no pausan nada
// Lo que la tienda mira de un pago. amountMinor: el precio sin impuesto; currency: null si se cobró en una moneda distinta de la del precio.
function paymentFacts(p) {
  const [subtotal, charged] = [p.subtotal?.currency, p.amount_charged?.currency].map((c) => String(c ?? '').toLowerCase());
  const total = minorOf(p.total);
  const refunded = minorOf(p.refunded_amount);
  const address = p.billing_address || {};
  return {
    id: String(p.id), orderId: p.metadata?.beatgaler_order_id ?? null, account: p.account_id ?? null, session: p.variant_id ?? null, paid: p.status === 'paid', pending: p.status === 'pending' || p.status === 'authorized',
    amountMinor: minorOf(p.subtotal), currency: subtotal && subtotal === charged ? subtotal : null, taxMinor: minorOf(p.tax?.charged_amount) ?? 0,
    country: upper2(address.country), region: typeof address.state === 'string' && address.state ? address.state.slice(0, 64) : null,
    card: upper2(p.payment_instrument?.card?.issuing_country),
    refunded: REFUNDED.has(p.substatus) || (total > 0 && refunded !== null && refunded >= total),
    dispute: p.substatus === 'dispute_lost' ? 'LOST' : DISPUTED.has(p.substatus) ? 'OPEN' : null,
  };
}

// mode: 'on' (real) o 'sandbox'. Las claves de Whop no dicen de cuál son: por eso el servidor sale del modo y no de la clave.
function createWhopClient({ apiKey, mode = 'on', fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{16,512}$/.test(apiKey)) throw new Error('createWhopClient requires a Whop API key');
  if (!Object.hasOwn(API_BASE, mode)) throw new Error('createWhopClient requires a mode');

  async function call(method, path, body = null) {
    const headers = { authorization: `Bearer ${apiKey}`, 'api-version-date': API_VERSION };
    if (body) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(`${API_BASE[mode]}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new PaymentError('WHOP', 'NETWORK', { retryable: true });
    }
    let json = null;
    try { json = await res.json(); } catch { /* cuerpo no JSON: se trata por el estado */ }
    if (!res.ok || !json || typeof json !== 'object') {
      const code = String(json?.error?.code || json?.error?.type || `HTTP_${res.status}`).slice(0, 64).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      throw new PaymentError('WHOP', code, { status: res.status, retryable: res.status === 409 || res.status === 429 || res.status >= 500 });
    }
    return json;
  }
  // Un id de Whop va en la ruta: solo con su forma.
  const id = (kind, value) => {
    if (!ID_RE[kind].test(String(value))) throw new PaymentError('WHOP', `${kind.toUpperCase()}_INVALID`);
    return value;
  };

  return Object.freeze({
    // La subcuenta del productor. Repetible: el mismo external_id con el mismo correo devuelve la misma. Lo que quede a deber lo asume Whop.
    async createAccount({ userId, email, displayName, country }) {
      const a = await call('POST', '/accounts', { email, title: displayName, external_id: userId, country, negative_balance_liability: 'whop' });
      return { id: id('account', a.id) };
    },
    async retrieveAccount(account) { return accountFacts(await call('GET', `/accounts/${id('account', account)}`)); },
    // Una subcuenta nace sin impuesto: hay que activarlo después.
    async enableTax(account) { await call('PATCH', `/accounts/${id('account', account)}`, { tax_remitted_by: 'whop', tax_type: 'exclusive' }); },
    // Páginas de Whop para el productor: 'account_onboarding' (verificarse) o 'payouts_portal' (retirar su dinero).
    async createAccountLink({ account, useCase, refreshUrl, returnUrl }) {
      const l = await call('POST', '/account_links', { account_id: id('account', account), use_case: useCase, refresh_url: refreshUrl, return_url: returnUrl });
      return { url: l.url };
    },
    // La página de pago de un pedido, en la subcuenta del productor. Importe, moneda y textos los pone el servidor. Si el producto no queda
    // en su categoría de impuesto (Whop puede cambiarla), no hay página → 'TAX_CATEGORY'. Lo que quede a medias se borra.
    async createCheckoutSession({ account, orderId, amountMinor, currency, productName, description, successUrl }) {
      const metadata = { beatgaler_order_id: orderId };
      const product = await call('POST', '/products', { account_id: id('account', account), title: productName, description, visibility: 'hidden', tax_category: TAX_CATEGORY });
      let variant = null;
      try {
        variant = await call('POST', '/variants', { account_id: account, product_id: id('product', product.id), billing_type: 'one_time', initial_price: amountMinor / 100, currency,
          adaptive_pricing_enabled: false, stock: 1, unlimited_stock: false, allow_multiple_quantity: false, visibility: 'hidden', payment_method_configuration: CARD_ONLY, metadata });
        const [page, now] = await Promise.all([
          call('POST', '/checkout_configurations', { account_id: account, variant_id: id('variant', variant.id), redirect_url: successUrl, metadata }),
          call('GET', `/products/${product.id}`),
        ]);
        if (now.tax_category !== TAX_CATEGORY) throw new PaymentError('WHOP', 'TAX_CATEGORY');
        return { id: variant.id, url: page.purchase_url };
      } catch (error) {
        if (variant) await call('DELETE', `/variants/${variant.id}`).catch(() => {});
        await call('DELETE', `/products/${product.id}`).catch(() => {});
        throw error;
      }
    },
    // La página de pago deja de servir (Whop no la caduca sola) y su producto se borra; uno con una compra se queda. Repetible.
    async closeCheckoutSession(session) {
      let variant;
      try {
        variant = await call('GET', `/variants/${id('variant', session)}`);
        await call('DELETE', `/variants/${session}`);
      } catch (error) {
        if (error instanceof PaymentError && error.status === 404) return;
        throw error;
      }
      const product = variant.product?.id;
      if (ID_RE.product.test(String(product))) await call('DELETE', `/products/${product}`).catch(() => {});
    },
    async retrievePayment(payment) { return paymentFacts(await call('GET', `/payments/${id('payment', payment)}`)); },
    async sessionPayments({ account, session }) {
      const query = new URLSearchParams({ account_id: id('account', account), variant_id: id('variant', session) });
      return (await call('GET', `/payments?${query}`)).data.map(paymentFacts);
    },
    // Devuelve entero un pago. Termina solo cuando Whop lo da por devuelto; hasta entonces falla y quien llama lo repite: recién cobrado,
    // el dinero aún no está disponible en la subcuenta ('NOT_ENOUGH_BALANCE'). Sin clave de idempotencia: Whop repetiría ese «no» durante
    // un día, y un pago ya devuelto no se devuelve otra vez.
    async refundPayment({ payment }) {
      if ((await this.retrievePayment(payment)).refunded) return;
      const after = paymentFacts(await call('POST', `/payments/${payment}/refund`, {}));
      if (!after.refunded) throw new PaymentError('WHOP', 'REFUND_PENDING', { retryable: true });
    },
  });
}

// headers: { id, timestamp, signature }, los tres de Standard Webhooks. → { id, type, account, payment } o PaymentError('SIGNATURE_INVALID').
// payment: el pago del que habla el aviso (el propio, o el de su devolución o disputa), o null.
function verifyWhopWebhook({ rawBody, headers = {}, secret, now = () => Date.now(), toleranceS = SIGNATURE_TOLERANCE_S } = {}) {
  const bad = () => new PaymentError('WHOP', 'SIGNATURE_INVALID', { status: 400 });
  if (typeof secret !== 'string' || secret.length < 8) throw new Error('verifyWhopWebhook requires the webhook secret');
  const { id, timestamp, signature } = headers;
  if (!Buffer.isBuffer(rawBody) || typeof id !== 'string' || id.length > 255 || !/^[0-9]{1,12}$/.test(timestamp ?? '') || typeof signature !== 'string' || signature.length > 2048) throw bad();
  if (Math.abs(Math.floor(Number(now()) / 1000) - Number(timestamp)) > toleranceS) throw bad();
  const expected = Buffer.from(signWhopPayload({ rawBody, secret, id, timestamp }).signature);
  const ok = signature.split(' ').some((sig) => { const given = Buffer.from(sig); return given.length === expected.length && crypto.timingSafeEqual(given, expected); });
  if (!ok) throw bad();
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw bad(); }
  if (!event || event.id !== id || typeof event.type !== 'string') throw bad();
  const data = event.data || {};
  const payment = event.type.startsWith('payment.') ? data.id : data.payment_id ?? data.payment?.id;
  return { id, type: event.type, account: isWhopAccount(event.account_id) ? event.account_id : null, payment: ID_RE.payment.test(String(payment)) ? payment : null };
}

// Las cabeceras que Whop pondría (y la cuenta de la firma).
function signWhopPayload({ rawBody, secret, id, timestamp = Math.floor(Date.now() / 1000) }) {
  const mac = crypto.createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
  return { id, timestamp: String(timestamp), signature: `v1,${mac}` };
}

module.exports = { API_BASE, API_VERSION, EUROPE, TAX_CATEGORY, CARD_ONLY, isWhopAccount, createWhopClient, verifyWhopWebhook, signWhopPayload };
