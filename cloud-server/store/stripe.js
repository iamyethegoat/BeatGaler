'use strict';
// Ola 7 · Stripe Connect por HTTP (sin SDK): lo justo para que cada productor cobre con su propia cuenta (cargo directo).
//  - createStripeClient: las cinco llamadas que usa la tienda. La clave llega del entorno (STRIPE_SECRET_KEY) y nunca va a logs ni a
//    errores; `fetchImpl` se inyecta (las pruebas usan un doble del cliente entero, no este módulo).
//  - Cuenta conectada tipo Standard por sus propiedades de `controller`: las pérdidas las asume Stripe, las comisiones de Stripe las paga
//    la cuenta, el alta la recoge Stripe y el productor tiene su panel completo. BeatGaler no responde por saldos negativos.
//  - verifyWebhook: la firma de Stripe (cabecera Stripe-Signature: t=…,v1=…; HMAC-SHA256 de `${t}.${cuerpo}` con el secreto del endpoint),
//    con tolerancia de reloj. Solo SHA-256 y comparación en tiempo constante.
// La tienda nunca guarda tarjetas, ni mueve dinero entre cuentas, ni tiene saldo propio.

const crypto = require('crypto');

const API_BASE = 'https://api.stripe.com';
const TIMEOUT_MS = 15_000;
const SIGNATURE_TOLERANCE_S = 300;
const ACCOUNT_RE = /^acct_[A-Za-z0-9]{1,64}$/;

class StripeError extends Error {
  constructor(code, { status = null, retryable = false } = {}) {
    super(`stripe request failed (${code})`);
    this.name = 'StripeError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

// { a: { b: 1 }, c: [x] } → a[b]=1&c[0]=x (el formato de formulario de Stripe).
function formEncode(value, prefix = '', out = new URLSearchParams()) {
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof v === 'object') formEncode(v, name, out);
    else out.append(name, String(v));
  }
  return out;
}

function createStripeClient({ secretKey, fetchImpl = globalThis.fetch, apiBase = API_BASE, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof secretKey !== 'string' || !/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(secretKey)) throw new Error('createStripeClient requires a Stripe secret key');
  if (typeof fetchImpl !== 'function') throw new Error('createStripeClient requires fetch');
  const livemode = secretKey.includes('_live_');

  async function call(method, path, { body = null, account = null, idempotencyKey = null } = {}) {
    if (account !== null && !ACCOUNT_RE.test(String(account))) throw new StripeError('ACCOUNT_INVALID');
    const headers = { authorization: `Bearer ${secretKey}` };
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (account) headers['stripe-account'] = account;
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let res;
    try {
      res = await fetchImpl(`${apiBase}${path}`, { method, headers, body: body ? formEncode(body).toString() : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new StripeError('NETWORK', { retryable: true });
    }
    let json = null;
    try { json = await res.json(); } catch { /* cuerpo no JSON: se trata por el estado */ }
    if (!res.ok || !json || typeof json !== 'object') {
      // Solo el código de Stripe (p. ej. account_invalid): su mensaje puede citar datos del productor o del comprador.
      const code = String(json?.error?.code || json?.error?.type || `HTTP_${res.status}`).slice(0, 64).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      throw new StripeError(code, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
    }
    return json;
  }

  return Object.freeze({
    livemode,
    // La cuenta conectada del productor. `country` (ISO de 2 letras) no se puede cambiar después.
    async createAccount({ country, userId }) {
      const a = await call('POST', '/v1/accounts', { idempotencyKey: `bg-seller-${userId}`, body: {
        country,
        controller: { losses: { payments: 'stripe' }, fees: { payer: 'account' }, stripe_dashboard: { type: 'full' }, requirement_collection: 'stripe' },
        metadata: { beatgaler_user_id: userId },
      } });
      return { id: a.id };
    },
    async createAccountLink({ account, refreshUrl, returnUrl }) {
      const l = await call('POST', '/v1/account_links', { body: { account, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding' } });
      return { url: l.url };
    },
    async retrieveAccount(account) {
      if (!ACCOUNT_RE.test(String(account))) throw new StripeError('ACCOUNT_INVALID');
      return accountFacts(await call('GET', `/v1/accounts/${account}`));
    },
    // Página de pago de Stripe EN la cuenta del productor (cargo directo): el recibo y el cargo llevan su nombre. Importe, moneda y nombre
    // los pone el servidor; el cliente solo recibe la URL. feeMinor > 0 → comisión de la plataforma (hoy 0: no se envía).
    async createCheckoutSession({ account, orderId, amountMinor, feeMinor = 0, currency, productName, customerEmail, successUrl, cancelUrl, expiresAt }) {
      const metadata = { beatgaler_order_id: orderId };
      const s = await call('POST', '/v1/checkout/sessions', { account, idempotencyKey: `bg-order-${orderId}`, body: {
        mode: 'payment', billing_address_collection: 'required', client_reference_id: orderId, customer_email: customerEmail, success_url: successUrl, cancel_url: cancelUrl,
        expires_at: Math.floor(new Date(expiresAt).getTime() / 1000), metadata,
        line_items: [{ quantity: 1, price_data: { currency, unit_amount: amountMinor, product_data: { name: productName } } }],
        payment_intent_data: { metadata, ...(feeMinor > 0 ? { application_fee_amount: feeMinor } : {}) },
      } });
      return { id: s.id, url: s.url };
    },
    // Devuelve entero el pago (la segunda venta de una misma exclusiva), en la cuenta del productor.
    async refundPayment({ account, paymentIntent, orderId }) {
      const r = await call('POST', '/v1/refunds', { account, idempotencyKey: `bg-refund-${orderId}`, body: { payment_intent: paymentIntent, metadata: { beatgaler_order_id: orderId } } });
      return { id: r.id };
    },
  });
}

// Lo que la tienda guarda de una cuenta conectada (también llega en el webhook account.updated).
function accountFacts(a) {
  return {
    id: String(a.id), chargesEnabled: a.charges_enabled === true, payoutsEnabled: a.payouts_enabled === true, detailsSubmitted: a.details_submitted === true,
    country: typeof a.country === 'string' && /^[A-Za-z]{2}$/.test(a.country) ? a.country.toUpperCase() : null,
  };
}

// → el evento (objeto) si la firma vale; si no, lanza StripeError('SIGNATURE_INVALID'). rawBody: el Buffer tal como llegó.
function verifyWebhook({ rawBody, signatureHeader, secret, now = () => Date.now(), toleranceS = SIGNATURE_TOLERANCE_S } = {}) {
  const bad = () => new StripeError('SIGNATURE_INVALID', { status: 400 });
  if (typeof secret !== 'string' || secret.length < 8) throw new Error('verifyWebhook requires the endpoint secret');
  if (!Buffer.isBuffer(rawBody) || typeof signatureHeader !== 'string' || signatureHeader.length > 2048) throw bad();
  let t = null;
  const v1 = [];
  for (const part of signatureHeader.split(',')) {
    const i = part.indexOf('=');
    const key = part.slice(0, i).trim(); const value = part.slice(i + 1).trim();
    if (key === 't') t = value;
    else if (key === 'v1') v1.push(value);
  }
  if (!t || !/^[0-9]{1,12}$/.test(t) || !v1.length) throw bad();
  if (Math.abs(Math.floor(Number(now()) / 1000) - Number(t)) > toleranceS) throw bad();
  const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  const ok = v1.some((sig) => /^[0-9a-f]{64}$/.test(sig) && crypto.timingSafeEqual(Buffer.from(sig, 'hex'), expected));
  if (!ok) throw bad();
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw bad(); }
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.type !== 'string' || !event.data || typeof event.data.object !== 'object' || !event.data.object) throw bad();
  return event;
}

// Para las pruebas y el doble: la cabecera que Stripe pondría.
function signPayload({ rawBody, secret, timestamp = Math.floor(Date.now() / 1000) }) {
  return `t=${timestamp},v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

module.exports = { ACCOUNT_RE, StripeError, formEncode, createStripeClient, accountFacts, verifyWebhook, signPayload };
