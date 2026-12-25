'use strict';
// Stripe Connect por HTTP (sin SDK): lo justo para que cada productor cobre con su propia cuenta (cargo directo).
//  - createStripeClient: las llamadas que usa la tienda, todas con la misma versión de la API (API_VERSION). La clave llega del entorno
//    (STRIPE_SECRET_KEY) y nunca va a logs ni a errores; `fetchImpl` se inyecta (las pruebas usan un doble del cliente entero, no este módulo).
//  - Cuenta conectada por Accounts v2 (Stripe rechaza POST /v1/accounts en plataformas nuevas), con la configuración «merchant»: las
//    pérdidas las asume Stripe, las comisiones de Stripe las paga la cuenta, el alta la recoge Stripe y el productor tiene su panel
//    completo (lo que en v1 era una cuenta Standard). BeatGaler no responde por saldos negativos. La cuenta, su enlace de alta y su
//    estado van por /v2/core (cuerpo JSON); el pago y la devolución siguen en /v1 sobre la cuenta (cabecera Stripe-Account).
//  - Compra con impuesto (tax-payment.js): dos pagos con una tarjeta. La tarjeta llega ya hecha por el formulario de Stripe (pm_…); aquí nunca hay
//    datos de tarjeta. Un pago se crea sin cobrar y se confirma aparte, por su id: repetir una confirmación no puede cobrar dos veces.
//  - verifyWebhook: la firma de Stripe (cabecera Stripe-Signature: t=…,v1=…; HMAC-SHA256 de `${t}.${cuerpo}` con el secreto del endpoint),
//    con tolerancia de reloj. Solo SHA-256 y comparación en tiempo constante.
// La tienda nunca guarda tarjetas, ni mueve dinero entre cuentas, ni tiene saldo propio.

const crypto = require('crypto');
const { PaymentError } = require('./payment-error');

const API_BASE = 'https://api.stripe.com';
const API_VERSION = '2026-12-16.endive';
const TIMEOUT_MS = 15_000;
const SIGNATURE_TOLERANCE_S = 300;
const ACCOUNT_RE = /^acct_[A-Za-z0-9]{1,64}$/;

class StripeError extends PaymentError {
  constructor(code, opts) { super('stripe', code, opts); }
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
  if (typeof secretKey !== 'string' || !/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(secretKey)) {
    throw new Error('createStripeClient requires a Stripe secret key');
  }
  if (typeof fetchImpl !== 'function') throw new Error('createStripeClient requires fetch');

  // body → formulario (API v1); json → cuerpo JSON (API v2).
  async function call(method, path, { body = null, json: jsonBody = null, account = null, idempotencyKey = null } = {}) {
    if (account !== null && !ACCOUNT_RE.test(String(account))) throw new StripeError('ACCOUNT_INVALID');
    const headers = { authorization: `Bearer ${secretKey}`, 'stripe-version': API_VERSION };
    if (body || jsonBody) headers['content-type'] = jsonBody ? 'application/json' : 'application/x-www-form-urlencoded';
    if (account) headers['stripe-account'] = account;
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let res;
    try {
      res = await fetchImpl(`${apiBase}${path}`, {
        method, headers,
        body: jsonBody ? JSON.stringify(jsonBody) : body ? formEncode(body).toString() : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new StripeError('NETWORK', { retryable: true });
    }
    let json = null;
    try { json = await res.json(); } catch { /* cuerpo no JSON: se trata por el estado */ }
    if (!res.ok || !json || typeof json !== 'object') {
      // Solo el código de Stripe (p. ej. account_invalid): su mensaje puede citar datos del productor o del comprador.
      // Un país donde Stripe no abre cuentas llega sin código («… is currently unavailable in XX for your platform») o como valor no
      // reconocido de identity.country: del mensaje solo se mira eso.
      const message = String(json?.error?.message || '');
      const country = /\bunavailable in [A-Z]{2}\b/.test(message) || (json?.error?.code === 'invalid_fields' && message.includes("'identity.country:"));
      const code = country ? 'COUNTRY_UNSUPPORTED' : String(json?.error?.code || json?.error?.type || `HTTP_${res.status}`)
        .slice(0, 64).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      throw new StripeError(code, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
    }
    return json;
  }

  return Object.freeze({
    // La cuenta conectada del productor. `country` (ISO de 2 letras) no se puede cambiar después; sin nombre visible Stripe no deja abrir
    // su página de pago. Un país donde Stripe no abre cuentas → StripeError('COUNTRY_UNSUPPORTED').
    // replaces: la cuenta anterior de ese productor, a la que Stripe ya no da acceso → es otra petición (otra cuenta).
    // handle, profileUrl: su @ y la dirección pública de su perfil. Con ellos la cuenta nace con lo que ya sabemos (web, qué vende, categoría,
    // texto del cargo), para que el alta de Stripe no se lo pregunte. Nada privado: ni correo ni teléfono, ni si es persona o empresa.
    // Si Stripe rechaza alguno de esos datos opcionales, la cuenta se crea sin ellos.
    async createAccount({ country, userId, displayName, replaces = null, handle = null, profileUrl = null }) {
      const body = (known) => ({
        display_name: displayName, dashboard: 'full', identity: { country: String(country).toLowerCase() },
        configuration: { merchant: { capabilities: { card_payments: { requested: true } }, ...(known && {
          mcc: '5815', // bienes digitales: libros, películas, música
          // Lo que el comprador ve en su extracto: 5 a 22 caracteres, sin < > \ ' " *; el prefijo, 2 a 10.
          statement_descriptor: {
            descriptor: `BEATGALER ${String(handle).toUpperCase().replace(/[^A-Z0-9._]/g, '')}`.slice(0, 22).trim(), prefix: 'BEATGALER',
          },
          support: { url: profileUrl },
        }) } },
        defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' },
          ...(known && { profile: { business_url: profileUrl, product_description: 'Beat licenses (digital music files) sold through BeatGaler.' } }) },
        metadata: { beatgaler_user_id: userId },
      });
      // La clave resume la petición entera: repetir la misma devuelve la misma cuenta, y un cuerpo distinto nunca choca con el anterior.
      const create = (json) => call('POST', '/v2/core/accounts', { json,
        idempotencyKey: `bg-seller-${crypto.createHash('sha256').update(JSON.stringify([userId, replaces, json])).digest('hex')}` });
      const known = Boolean(handle && profileUrl);
      let a;
      try { a = await create(body(known)); } catch (error) {
        if (!known || !(error instanceof StripeError) || error.status !== 400 || error.code === 'COUNTRY_UNSUPPORTED') throw error;
        a = await create(body(false));
      }
      return { id: a.id };
    },
    // El alta alojada por Stripe; el enlace sirve una vez y caduca en minutos.
    async createAccountLink({ account, refreshUrl, returnUrl }) {
      const l = await call('POST', '/v2/core/account_links', { json: { account, use_case: {
        type: 'account_onboarding', account_onboarding: { refresh_url: refreshUrl, return_url: returnUrl },
      } } });
      return { url: l.url };
    },
    async retrieveAccount(account) {
      if (!ACCOUNT_RE.test(String(account))) throw new StripeError('ACCOUNT_INVALID');
      return accountFacts(await call('GET', `/v2/core/accounts/${account}?include[0]=configuration.merchant&include[1]=identity`));
    },
    // Página de pago de Stripe EN la cuenta del productor (cargo directo): el recibo y el cargo llevan su nombre. Importe, moneda y nombre
    // los pone el servidor; el cliente solo recibe la URL. Solo tarjeta (incluye Apple Pay y Google
    // Pay): el pago se sabe al momento. feeMinor > 0 → comisión de la plataforma (hoy 0: no se envía).
    async createCheckoutSession({ account, orderId, amountMinor, feeMinor = 0, currency, productName, customerEmail, successUrl, cancelUrl, expiresAt }) {
      const metadata = { beatgaler_order_id: orderId };
      const s = await call('POST', '/v1/checkout/sessions', { account, idempotencyKey: `bg-order-${orderId}`, body: {
        mode: 'payment', allowed_payment_method_types: ['card'], billing_address_collection: 'required',
        client_reference_id: orderId, customer_email: customerEmail, success_url: successUrl, cancel_url: cancelUrl,
        expires_at: Math.floor(new Date(expiresAt).getTime() / 1000), metadata,
        line_items: [{ quantity: 1, price_data: { currency, unit_amount: amountMinor, product_data: { name: productName } } }],
        payment_intent_data: { metadata, ...(feeMinor > 0 ? { application_fee_amount: feeMinor } : {}) },
      } });
      return { id: s.id, url: s.url };
    },
    // Devuelve entero el pago (la segunda venta de una misma exclusiva), en la cuenta del productor.
    async refundPayment({ account, paymentIntent, orderId }) {
      const r = await call('POST', '/v1/refunds', { account, idempotencyKey: `bg-refund-${orderId}`,
        body: { payment_intent: paymentIntent, metadata: { beatgaler_order_id: orderId } } });
      return { id: r.id };
    },

    // ---------- compra con impuesto ----------
    // `account`: la cuenta del productor, o null para la plataforma. `key`: la clave de idempotencia de ese intento.
    async createCustomer({ orderId, key }) {
      return { id: (await call('POST', '/v1/customers', { idempotencyKey: key, body: { metadata: { beatgaler_order_id: orderId } } })).id };
    },
    // Borra también sus tarjetas; los pagos hechos siguen ahí.
    async deleteCustomer(id) {
      await call('DELETE', `/v1/customers/${objectId(id, 'cus')}`);
    },
    // De una tarjeta, solo de dónde es. → { type, country, billingCountry, customerId }
    async retrieveCard(id) {
      const m = await call('GET', `/v1/payment_methods/${objectId(id, 'pm')}`);
      return {
        type: m.type, country: countryCode(m.card?.country), billingCountry: countryCode(m.billing_details?.address?.country),
        customerId: typeof m.customer === 'string' ? m.customer : null,
      };
    },
    async attachCard({ cardId, customerId }) {
      await call('POST', `/v1/payment_methods/${objectId(cardId, 'pm')}/attach`, { body: { customer: customerId } });
    },
    // La misma tarjeta en la cuenta del productor: vale para un solo pago.
    async copyCard({ account, customerId, cardId, key }) {
      return { id: (await call('POST', '/v1/payment_methods', { account, idempotencyKey: key, body: { customer: customerId, payment_method: cardId } })).id };
    },
    // Un pago con tarjeta sin confirmar: todavía no cobra nada. hold → al confirmarlo se reserva y se cobra con capturePayment.
    async createPayment({ account = null, orderId, amountMinor, currency, cardId, customerId = null, hold = false, description, key }) {
      return paymentFacts(await call('POST', '/v1/payment_intents', { account, idempotencyKey: key, body: {
        amount: amountMinor, currency, allowed_payment_method_types: ['card'], payment_method: cardId, customer: customerId,
        capture_method: hold ? 'manual' : 'automatic',
        description, metadata: { beatgaler_order_id: orderId },
      } }));
    },
    async retrievePayment({ account = null, id }) {
      return paymentFacts(await call('GET', `/v1/payment_intents/${objectId(id, 'pi')}`, { account }));
    },
    // De dónde es la tarjeta con la que ya se pagó en la página de Stripe; null si no lo dice.
    async paidCardCountry({ account, id }) {
      const intent = await call('GET', `/v1/payment_intents/${objectId(id, 'pi')}?expand[0]=latest_charge`, { account });
      const paidWith = intent.latest_charge?.payment_method_details;
      return countryCode(paidWith?.card?.country ?? paidWith?.link?.country);
    },
    async confirmPayment({ account = null, id }) {
      return paymentFacts(await call('POST', `/v1/payment_intents/${objectId(id, 'pi')}/confirm`, { account, body: { use_stripe_sdk: true } }));
    },
    async capturePayment({ account = null, id }) {
      return paymentFacts(await call('POST', `/v1/payment_intents/${objectId(id, 'pi')}/capture`, { account }));
    },
    async cancelPayment({ account = null, id }) {
      return paymentFacts(await call('POST', `/v1/payment_intents/${objectId(id, 'pi')}/cancel`, { account }));
    },
    // Devuelve entero uno de los dos pagos. Su clave es el propio pago: un pedido puede haber probado varias tarjetas.
    async refundWhole({ account = null, id, orderId }) {
      const refund = await call('POST', '/v1/refunds', { account, idempotencyKey: `bg-refund-${id}`,
        body: { payment_intent: id, metadata: { beatgaler_order_id: orderId } } });
      return { id: refund.id, status: refund.status };
    },
  });
}

// Lo que la tienda guarda de una cuenta conectada (objeto v2.core.account con configuration.merchant e identity). Cobra cuando la capacidad
// de tarjeta está «active»; «detailsSubmitted» = Stripe ya no espera datos del productor (si aún no cobra, está revisando o lo rechazó).
function accountFacts(a) {
  const caps = a?.configuration?.merchant?.capabilities || {};
  const card = caps.card_payments || null;
  const country = a?.identity?.country;
  return {
    id: String(a.id), chargesEnabled: card?.status === 'active', payoutsEnabled: caps.stripe_balance?.payouts?.status === 'active',
    detailsSubmitted: Boolean(card) && !(card.status_details || []).some((d) => d && d.resolution === 'provide_info'),
    country: typeof country === 'string' && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null,
    // Stripe crea la cuenta pero no la deja cobrar en ese país (capacidad «unsupported» por unsupported_country).
    countrySupported: !(card?.status === 'unsupported' && (card.status_details || []).some((d) => d && d.code === 'unsupported_country')),
  };
}

const countryCode = (v) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);
function objectId(id, prefix) {
  if (typeof id !== 'string' || !/^[a-z]{2,3}_[A-Za-z0-9_]{1,120}$/.test(id) || !id.startsWith(`${prefix}_`)) {
    throw new StripeError('ID_INVALID', { status: 400 });
  }
  return id;
}
// De un PaymentIntent, lo que decide el siguiente paso. clientSecret solo sirve para que el comprador confirme ese pago con su banco.
const paymentFacts = (p) => ({ id: p.id, status: p.status, amountMinor: p.amount, clientSecret: p.client_secret ?? null });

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
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.type !== 'string'
    || !event.data || typeof event.data.object !== 'object' || !event.data.object) throw bad();
  return event;
}

// Para las pruebas y el doble: la cabecera que Stripe pondría.
function signPayload({ rawBody, secret, timestamp = Math.floor(Date.now() / 1000) }) {
  return `t=${timestamp},v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

module.exports = { ACCOUNT_RE, API_VERSION, StripeError, createStripeClient, verifyWebhook, signPayload };
