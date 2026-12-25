'use strict';
// PayPal por HTTP (sin SDK): lo justo para que un productor de un país sin Stripe cobre en su propia cuenta (Orders v2, `payee`).
//  - Aprobar no cobra: el comprador aprueba en la página de PayPal y cobra (captura) nuestro servidor. Quién y cuándo, en paypal-orders.js.
//  - Las claves llegan del entorno y nunca van a logs ni a errores. `fetchImpl` se inyecta (pruebas: paypal-fake.cjs).
//  - La firma de un aviso la comprueba PayPal (verify-webhook-signature): se le devuelve el cuerpo tal como llegó, byte a byte.
// VISTO en el sandbox (24-dic-2026): sin ser socio se crea, se aprueba (también con tarjeta en su página) y se cobra una orden para otro
// productor (`payee.email_address`), con una o dos unidades. La orden dice COMPLETED aunque una captura siga PENDING: solo cuenta la
// captura del productor. Un correo sin cuenta de PayPal deja la captura PENDING (UNILATERAL): por eso la cuenta es la que aprueba una
// orden en PayPal, nunca un correo escrito. Una orden aprobada dice quién la aprobó (`payer.payer_id`), su país y si la cuenta está
// verificada, y PayPal deja crear otra orden para ese id (`payee.merchant_id`). Devolver una captura ajena: 403; devuelve el productor en
// su PayPal y aquí se reacciona. Cobrar la tarjeta por API a otro productor tampoco se puede (PAYEE_NOT_ENABLED_FOR_CARD_PROCESSING):
// solo se usa su página.
// SIN COMPROBAR (DISENO-PAYPAL.md); si uno falla, se cambia donde se indica y en ningún otro sitio:
//  A. COBRAR (no solo crear) la orden de un productor nombrado por `payee.merchant_id`: createOrder. orderFacts da por hecho que la orden
//     leída lo trae; si faltara, no se cobra. En real, además, cobrar a un tercero sin ser socio de PayPal (posible PAYEE_NOT_CONSENTED o
//     NOT_AUTHORIZED): el pedido se cerraría sin cobrar a nadie.
//  B. Los avisos de su cobro, su devolución y sus disputas: readNotice (paypal-orders.js). Si no llegan, la pasada periódica relee la orden,
//     que trae sus capturas y si se devolvieron; una disputa solo se sabe por su aviso.
//  C. Que una devolución hecha por el productor deje la captura en REFUNDED al releer la orden: apply (paypal-orders.js).
//  D. Conectar la cuenta con su propia página (LOGIN, CONTINUE) y con cuentas sin verificar, de empresa o de otros países: createConnectOrder
//     y readConnectOrder.
//  E. Pagar con tarjeta sin cuenta de PayPal, hasta el final: `experience_context` de createOrder.
//  F. Países que solo cobran a residentes: lo dice PayPal al crear o al cobrar (DOMESTIC_TRANSACTION_REQUIRED); el pedido se cierra sin cobrar.
//  G. Devolver el impuesto (nuestra captura) y que una orden con dos unidades cobre por `payee.merchant_id`: refundCapture y createOrder.

const crypto = require('crypto');
const { PaymentError } = require('./payment-error');

const API = { live: 'https://api-m.paypal.com', sandbox: 'https://api-m.sandbox.paypal.com' };
const TIMEOUT_MS = 15_000;
const TOKEN_MARGIN_MS = 60_000; // el token se renueva antes de caducar
const PAYER_ID_RE = /^[2-9A-HJ-NP-Z]{13}$/;
const ORDER_RE = /^[A-Z0-9]{1,36}$/;
// Las unidades de una orden: la licencia, que cobra el productor, y su impuesto si lo hay, que cobra la plataforma. Se buscan por su nombre.
const LICENSE_UNIT = 'license';
const TAX_UNIT = 'tax';
const CONNECT_UNIT = 'connect';

const paypalError = (code, opts) => new PaymentError('paypal', code, opts);
const codeText = (v) => String(v).slice(0, 64).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
// Céntimos ↔ «49.00», sin pasar por decimales. Un importe que no tenga esa forma → null (no coincide con ningún pedido).
const valueOf = (minor) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
const minorOf = (value) => { const m = /^(\d{1,9})\.(\d{2})$/.exec(String(value)); return m ? Number(m[1]) * 100 + Number(m[2]) : null; };
const money = (amount) => ({ amountMinor: minorOf(amount?.value), currency: String(amount?.currency_code || '').toLowerCase() });

const isCharged = (capture) => ['COMPLETED', 'PARTIALLY_REFUNDED'].includes(capture?.status);
// De las capturas de una unidad, la que cuenta. Una rechazada puede ir seguida de otra buena.
const mainCapture = (captures) => captures.find(isCharged) || captures.find((c) => c.status === 'PENDING') || captures.at(-1) || null;

// Lo que la tienda lee de una orden: su estado, lo que cobra el productor y las capturas de esa unidad; y lo mismo de su impuesto (null: no lleva).
function orderFacts(o) {
  const units = Array.isArray(o.purchase_units) ? o.purchase_units : [];
  const capturesOf = (unit) => (unit.payments?.captures || []).map((c) => ({ id: String(c.id), status: String(c.status), ...money(c.amount) }));
  const unit = units.find((u) => u && u.reference_id === LICENSE_UNIT) || {};
  const tax = units.find((u) => u && u.reference_id === TAX_UNIT);
  return {
    id: String(o.id), status: String(o.status), orderId: unit.custom_id ?? null, account: unit.payee?.merchant_id ?? null, ...money(unit.amount),
    billingCountry: o.payer?.address?.country_code ?? null, captures: capturesOf(unit),
    tax: tax ? { ...money(tax.amount), captures: capturesOf(tax) } : null,
  };
}

// Un aviso con la forma de los de PayPal, sin comprobar aún su firma. → { signed, raw, event }; si no la tiene, SIGNATURE_INVALID (400)
const SIGNED = Object.freeze({
  auth_algo: ['paypal-auth-algo', /^[A-Za-z0-9]{1,64}$/], cert_url: ['paypal-cert-url', /^https:\/\/([a-z0-9-]+\.)+paypal\.com\/\S{1,900}$/],
  transmission_id: ['paypal-transmission-id', /^[A-Za-z0-9-]{1,128}$/], transmission_sig: ['paypal-transmission-sig', /^[A-Za-z0-9+/=_-]{1,1024}$/],
  transmission_time: ['paypal-transmission-time', /^\d{4}-\d\d-\d\dT[\d:.]{5,20}(Z|[+-]\d\d:?\d\d)$/],
});
function noticeParts({ rawBody, headers = {} } = {}) {
  const bad = () => paypalError('SIGNATURE_INVALID', { status: 400 });
  const signed = Object.fromEntries(Object.entries(SIGNED).map(([field, [header]]) => [field, headers[header]]));
  if (!Buffer.isBuffer(rawBody) || !Object.entries(SIGNED).every(([field, [, re]]) => typeof signed[field] === 'string' && re.test(signed[field]))) throw bad();
  const raw = rawBody.toString('utf8');
  let event;
  try { event = JSON.parse(raw); } catch { throw bad(); }
  if (typeof event?.id !== 'string' || typeof event.event_type !== 'string' || !event.resource || typeof event.resource !== 'object') throw bad();
  return { signed, raw, event };
}

// live: true → PayPal real; false → sandbox. webhookId: el del destino de avisos de esta app.
function createPaypalClient({
  clientId, clientSecret, webhookId, live = false, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, now = () => Date.now(),
} = {}) {
  if (![clientId, clientSecret].every((v) => typeof v === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(v))) {
    throw new Error('createPaypalClient requires a client id and secret');
  }
  if (typeof webhookId !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(webhookId)) throw new Error('createPaypalClient requires the webhook id');
  if (typeof fetchImpl !== 'function') throw new Error('createPaypalClient requires fetch');
  const env = live ? 'live' : 'sandbox';
  const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;

  // → el JSON de la respuesta. Falla con el motivo concreto de PayPal (details[0].issue) si lo da.
  async function request(method, path, { authorization, body, headers = {} }) {
    let res;
    try {
      res = await fetchImpl(`${API[env]}${path}`, { method, headers: { authorization, ...headers }, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw paypalError('NETWORK', { retryable: true });
    }
    let json = null;
    try { json = await res.json(); } catch { /* cuerpo no JSON: se trata por el estado */ }
    if (!res.ok || !json || typeof json !== 'object') {
      throw paypalError(codeText(json?.details?.[0]?.issue || json?.name || json?.error || `HTTP_${res.status}`),
        { status: res.status, retryable: res.ok || [401, 409, 429].includes(res.status) || res.status >= 500 });
    }
    return json;
  }
  // El token de la app: uno para todas las llamadas hasta que caduca; varias a la vez comparten la petición.
  let token = null; let asking = null;
  async function appToken() {
    if (token && token.until > now()) return token.value;
    asking ||= request('POST', '/v1/oauth2/token', {
      authorization: basic,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    })
      .then((t) => { token = { value: t.access_token, until: now() + Number(t.expires_in) * 1000 - TOKEN_MARGIN_MS }; return token.value; })
      .finally(() => { asking = null; });
    return asking;
  }
  // body: objeto → JSON; texto → tal cual (ya es JSON).
  async function call(method, path, { body, headers } = {}) {
    const authorization = `Bearer ${await appToken()}`;
    try {
      return await request(method, path, {
        authorization,
        headers: { 'content-type': 'application/json', ...headers },
        body: body && typeof body !== 'string' ? JSON.stringify(body) : body,
      });
    } catch (error) {
      if (error.status === 401) token = null; // retirado antes de tiempo: el siguiente intento pide otro
      throw error;
    }
  }
  const orderUrl = (id) => {
    if (!ORDER_RE.test(String(id))) throw paypalError('ORDER_INVALID');
    return `/v2/checkout/orders/${id}`;
  };

  // Crea una orden y dice a qué página de PayPal hay que ir a aprobarla.
  async function create(requestId, units, context) {
    const o = await call('POST', '/v2/checkout/orders', { headers: { 'paypal-request-id': requestId }, body: {
      intent: 'CAPTURE', purchase_units: units,
      payment_source: { paypal: { experience_context: { brand_name: 'BeatGaler', shipping_preference: 'NO_SHIPPING', ...context } } },
    } });
    const url = (o.links || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve')?.href;
    if (!url || !ORDER_RE.test(String(o.id))) throw paypalError('ORDER_WITHOUT_LINK');
    return { id: o.id, url };
  }

  return Object.freeze({
    // La orden que el comprador aprueba. Cobra el productor (`payee`); el importe y el nombre los pone el servidor. tax (vat.quote): el impuesto,
    // en otra unidad que cobra la plataforma con la misma aprobación.
    async createOrder({ account, orderId, amountMinor, currency, productName, tax = null, returnUrl, cancelUrl }) {
      if (!PAYER_ID_RE.test(String(account))) throw paypalError('ACCOUNT_INVALID');
      const amount = (minor) => ({ currency_code: currency.toUpperCase(), value: valueOf(minor) });
      return create(`bg-order-${orderId}`, [{ reference_id: LICENSE_UNIT, custom_id: orderId, invoice_id: orderId, description: productName.slice(0, 127),
        amount: amount(amountMinor), payee: { merchant_id: account } },
      ...(tax ? [{
        reference_id: TAX_UNIT, custom_id: orderId, invoice_id: `${orderId}-tax`,
        description: `${tax.name} ${tax.rateBps / 100}%`, amount: amount(tax.taxMinor),
      }] : [])],
      { user_action: 'PAY_NOW', landing_page: 'GUEST_CHECKOUT', return_url: returnUrl, cancel_url: cancelUrl });
    },
    // → orderFacts, o null si PayPal ya no la tiene (nadie la aprobó a tiempo).
    async retrieveOrder(id) {
      try { return orderFacts(await call('GET', orderUrl(id))); } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    // Cobra. No devuelve nada: lo que pasó de verdad se lee después con retrieveOrder. La misma clave en cada intento: PayPal no cobra dos veces.
    async captureOrder({ id, orderId }) {
      await call('POST', `${orderUrl(id)}/capture`, { headers: { 'paypal-request-id': `bg-capture-${orderId}` }, body: {} });
    },
    // Devuelve entera una captura NUESTRA (el impuesto); las del productor, PayPal no nos deja. → el id de la devolución; null si ya estaba devuelta
    async refundCapture({ id, orderId }) {
      if (!ORDER_RE.test(String(id))) throw paypalError('CAPTURE_INVALID');
      try {
        const refund = await call('POST', `/v2/payments/captures/${id}/refund`, { headers: { 'paypal-request-id': `bg-tax-refund-${orderId}` }, body: {} });
        if (!['COMPLETED', 'PENDING'].includes(refund.status)) throw paypalError('REFUND_FAILED', { retryable: true });
        return String(refund.id);
      } catch (error) {
        if (error.code === 'CAPTURE_FULLY_REFUNDED') return null;
        throw error;
      }
    },
    // Conectar la cuenta de un productor: aprueba 1 USD para BeatGaler y así PayPal dice quién es. NUNCA se cobra: no es un pedido, no lleva
    // número de pedido y su id solo está en store_paypal_connects, que nadie que cobre lee.
    createConnectOrder: ({ returnUrl, cancelUrl }) => create(`bg-connect-${crypto.randomUUID()}`,
      [{ reference_id: CONNECT_UNIT, description: 'Connects your PayPal to BeatGaler. Never charged.', amount: { currency_code: 'USD', value: '1.00' } }],
      { user_action: 'CONTINUE', landing_page: 'LOGIN', return_url: returnUrl, cancel_url: cancelUrl }),
    // Quién la aprobó. → { approved, account, verified, country }; account: null si no fue con una cuenta de PayPal (tarjeta o invitado).
    async readConnectOrder(id) {
      const o = await call('GET', orderUrl(id));
      const source = o.payment_source || {};
      const own = Object.keys(source).length === 1 && source.paypal && PAYER_ID_RE.test(String(o.payer?.payer_id));
      return {
        approved: o.status === 'APPROVED', account: own ? o.payer.payer_id : null,
        verified: source.paypal?.account_status === 'VERIFIED', country: o.payer?.address?.country_code ?? null,
      };
    },
    // → el evento si PayPal dice que la firma vale; si no, SIGNATURE_INVALID (400). Sin respuesta de PayPal → un fallo que se reintenta.
    async verifyWebhook(notice) {
      const bad = () => paypalError('SIGNATURE_INVALID', { status: 400 });
      const { signed, raw, event } = noticeParts(notice);
      const envelope = JSON.stringify({ ...signed, webhook_id: webhookId });
      let answer;
      try {
        answer = await call('POST', '/v1/notifications/verify-webhook-signature', { body: `${envelope.slice(0, -1)},"webhook_event":${raw}}` });
      } catch (error) {
        if (error.status === 400 || error.status === 422) throw bad(); // ni siquiera tiene forma de aviso de PayPal
        throw error;
      }
      if (answer.verification_status !== 'SUCCESS') throw bad();
      return event;
    },
  });
}

module.exports = { createPaypalClient, noticeParts, isCharged, mainCapture, minorOf };
