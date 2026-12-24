'use strict';
// Ola 7 · tienda de beats: vender (alta del productor en Stripe o PayPal, precios por beat y licencia), ofrecer (lo que ve el público) y comprar
// (checkout). Contrato: docs/plans/tienda/CONTRATO.md. El pago confirmado, la entrega y el acceso a los archivos viven en delivery.js y
// webhooks.js; aquí nada entrega archivos.
// Reglas:
//  - Cada productor cobra con SU cuenta, de Stripe (cargo directo) o de PayPal según su país: uno solo. BeatGaler no toca el dinero; su comisión es licenses.PLATFORM_FEE_BPS (0).
//  - Solo se vende un beat que sale en público (public-visibility.publicBeatSql), de un productor con la cuenta lista, y solo las licencias
//    cuyos archivos necesarios existen de verdad en el beat (licenses.missingFiles); los extras (stems, proyecto) se incluyen si los hay. Un beat privado, en la papelera o retirado deja de venderse sin borrar sus precios.
//  - Importe, licencia, archivos y texto del contrato los fija el servidor al crear el pedido; del cliente solo se acepta lo que eligió
//    (beat, licencia) y lo que vio (precio, archivos y versión de los términos), para negarse si ya no coincide.
//  - Exclusiva: una reserva única por beat dentro de la transacción que crea el pedido; dos compradores a la vez → uno recibe 409.
//  - El pedido no depende del vendedor (sin claves foráneas): sobrevive a que borre el beat o la cuenta.
// Sin esperas externas dentro de una transacción: al proveedor se le llama entre dos transacciones cortas.

const crypto = require('crypto');
const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const { createLibraryTx, sharedTx } = require('../catalog/library-tx');
const { resolveHandle } = require('../catalog/profiles');
const { publicBeatSql } = require('../catalog/public-visibility');
const { createShareLimits } = require('../catalog/share-limits');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');
const licenses = require('./licenses');
const { PaymentError } = require('./payment-error');
const { freezeTax } = require('./tax-payment');
const { createTaxRules } = require('./vat');

const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const ORDER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[^\s@<>"'.]{2,63}$/;
const CHECKOUT_TTL_MS = 31 * 60_000; // Stripe exige al menos 30 min de vida para su página de pago
const HOLD_TTL_MS = 35 * 60_000; // la reserva de una exclusiva dura algo más que su página de pago
// Un pedido sin pagar lo cierra el aviso de Stripe de que su página caducó. Esto es solo la red de seguridad, y espera más de lo que Stripe
// reintenta un aviso (3 días): cerrarlo antes convertiría un «pagado» que llega tarde en una devolución.
const PENDING_TTL_MS = 4 * 24 * 3_600_000;
const PAYPAL_TAX_MS = 3 * 3_600_000; // lo que PayPal guarda una aprobación
const PAYPAL_CONNECT_TTL_MS = 30 * 60_000; // ir a PayPal, aprobar y volver
const BEATS_MAX = 48;
const LIST_MAX = 200;
const MINUTE = 60_000;
const STORE_LIMITS = Object.freeze({
  checkout: Object.freeze({ max: 10, windowMs: 10 * MINUTE }), // por cuenta u origen
  offer: Object.freeze({ max: 120, windowMs: MINUTE }),
  open: Object.freeze({ max: 30, windowMs: MINUTE }),
  access: Object.freeze({ max: 240, windowMs: MINUTE }), // archivos por pedido
  pay: Object.freeze({ max: 10, windowMs: 10 * MINUTE }), // tarjetas y repeticiones por pedido
  payStatus: Object.freeze({ max: 60, windowMs: MINUTE }), // preguntas de la página que paga, por pedido
  notFound: Object.freeze({ max: 20, windowMs: 10 * MINUTE, blockMs: 10 * MINUTE }), // enlaces de pedido inexistentes por origen
  paypalNudge: Object.freeze({ max: 1, windowMs: 5_000 }), // mirar un pedido en PayPal mientras su página espera
  paypalNotice: Object.freeze({ max: 300, windowMs: MINUTE }), // comprobar una firma cuesta una llamada a PayPal
  paypalNoticeFrom: Object.freeze({ max: 100, windowMs: MINUTE }), // de ellas, por origen
  playedMs: 1,
});

const conflict = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);
const rateLimited = (retryAfterMs) => new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs });
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const orderHolder = (orderId) => `order:${orderId}`;
const orderPath = (token) => `/o/${token}`;

// Nombre legal para el contrato: una línea, sin llaves (licenses.renderTerms las usa de relleno).
function legalNameOf(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 120 || /[{}<>]/.test(name)) throw inputInvalid('LEGAL_NAME', { min: 2, max: 120 });
  return name;
}
function emailOf(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (email.length > 320 || !EMAIL_RE.test(email)) throw inputInvalid('EMAIL');
  return email;
}
function tierOf(raw) {
  if (!licenses.isTier(raw)) throw inputInvalid('TIER', { tiers: licenses.TIERS });
  return raw;
}
function priceOf(raw) {
  if (!Number.isSafeInteger(raw) || raw < licenses.PRICE_MIN_MINOR || raw > licenses.PRICE_MAX_MINOR) throw inputInvalid('PRICE', { min: licenses.PRICE_MIN_MINOR, max: licenses.PRICE_MAX_MINOR });
  return raw;
}

// El enlace personal de un pedido se DERIVA (como los de packs y enlaces): HMAC de una clave del anillo del servidor sobre el id del pedido,
// 128 bits. Solo se guarda su sha256; el Cloud puede volver a calcularlo para el correo o para «mis compras».
function createOrderTokens({ keyring }) {
  if (!keyring || typeof keyring.resolveKey !== 'function' || !Number.isInteger(keyring.activeKeyVersion)) throw new Error('the store requires the server keyring');
  const keys = new Map();
  const keyOf = (v) => {
    if (!keys.has(v)) keys.set(v, Buffer.from(crypto.hkdfSync('sha256', keyring.resolveKey(v), Buffer.alloc(0), 'bg-store-order-token:v1', 32)));
    return keys.get(v);
  };
  const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
  function tokenFor(orderId, kekVersion = keyring.activeKeyVersion) {
    const token = crypto.createHmac('sha256', keyOf(kekVersion)).update(orderId).digest().subarray(0, 16).toString('base64url');
    return { token, tokenHash: hashOf(token), kekVersion };
  }
  return Object.freeze({ tokenFor, hashOf });
}

// El correo del comprador, cifrado con el anillo del servidor y ligado a su pedido.
function createEmailBox({ keyring }) {
  const aad = (orderId) => `bg-store-buyer-email:v1|${orderId}`;
  return Object.freeze({
    seal(orderId, email) {
      const s = encryptSecretForStorage(email, { key: keyring.encryptKey, keyVersion: keyring.activeKeyVersion, aad: aad(orderId) });
      return `${s.keyVersion}.${s.nonce.toString('base64url')}.${s.ciphertext.toString('base64url')}`;
    },
    open(orderId, stored) {
      const [v, nonce, ciphertext] = String(stored).split('.');
      return decryptSecretFromStorage({ nonce: Buffer.from(nonce, 'base64url'), ciphertext: Buffer.from(ciphertext, 'base64url'), keyVersion: Number(v) },
        { resolveKey: keyring.resolveKey, aad: aad(orderId) });
    },
  });
}

// Lo que la tienda necesita saber de unos beats del dueño, en su generación activa: si salen en público, si son copias, y qué clases de
// archivo tienen (MP3, WAV, STEMS, PROJECT) con archivo vigente y verificado.
const BEAT_FACTS_SQL = `SELECT b.beat_id, b.version::text AS version, b.legacy_json,
    coalesce(s.beat_id IS NOT NULL AND ${publicBeatSql('b', 's')}, false) AS is_public,
    EXISTS (SELECT 1 FROM catalog_beat_copies c WHERE c.user_id = b.user_id AND c.generation_id = b.generation_id AND c.beat_id = b.beat_id) AS is_copy,
    ARRAY(SELECT DISTINCT CASE WHEN cf.slot_key = 'MASTER' THEN 'MP3' WHEN cf.slot_key = 'PROJECT' THEN 'PROJECT' ELSE fv.role END
      FROM catalog_current_files cf JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
      WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND fv.status = 'VERIFIED'
        AND (cf.slot_key IN ('MASTER', 'PROJECT') OR (cf.slot_key LIKE 'FILES:%' AND fv.role IN ('WAV', 'STEMS')))) AS classes
  FROM catalog_beats b LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = ANY($3::text[]) AND b.state = 'ACTIVE'`;
const LISTINGS_SQL = 'SELECT beat_id, tier, price_minor, include_project FROM store_listings WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])';
const SAMPLES_SQL = 'SELECT beat_id FROM store_beat_samples WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])';
// Exclusiva vendida (expires_at NULL) o reservada todavía.
const HOLDS_SQL = 'SELECT beat_id, expires_at FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = ANY($2::text[]) AND (expires_at IS NULL OR expires_at > $3::timestamptz)';
const SELLER_SQL = `SELECT user_id, provider, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, disconnected_at,
    terms_version, signed_at, closed_at, (SELECT p.handle FROM catalog_public_profiles p WHERE p.user_id = store_sellers.user_id) AS handle
  FROM store_sellers WHERE user_id = $1`;

// Lo que el pedido enseña del beat además del nombre: BPM (número) y tonalidad, o null.
function beatFactsOf({ bpm, key }) {
  const n = Number(bpm);
  return { bpm: bpm !== '' && bpm !== null && Number.isFinite(n) && n > 0 ? n : null, key: typeof key === 'string' && key.trim() ? key.trim().slice(0, 32) : null };
}
// El título del beat en una línea, apto para el contrato (sin llaves ni barras de tabla).
const titleOf = (name) => name.replace(/[{}|\r\n]/g, ' ');
const nameOfDoc = (legacyJson) => {
  let doc = {};
  try { doc = JSON.parse(legacyJson) || {}; } catch { /* sin documento: sin nombre */ }
  const name = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Untitled';
  return { name, bpm: doc.bpm ?? '', key: doc.key ?? '', tags: Array.isArray(doc.tags) ? doc.tags : [] };
};
// Licencias no exclusivas de un beat que siguen vivas: pagadas (o en disputa) y dentro de su plazo.
const PRIOR_SQL = `SELECT count(*)::int AS n FROM store_orders WHERE seller_user_id = $1 AND beat_id = $2 AND tier <> 'EXCLUSIVE' AND status IN ('PAID', 'DISPUTED')
  AND paid_at > $3::timestamptz - interval '10 years'`;
// «AA,bb , cc» → Set de países ISO en mayúsculas. Vacío o ausente → ninguno (la tienda queda cerrada).
function countrySet(raw) {
  return new Set(String(raw ?? '').split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)));
}
// «ana:MX, @bo:ar» → Map de @ → Set de países: productores concretos que pueden vender desde un país que seguimos teniendo cerrado.
function sellerExceptions(raw) {
  const out = new Map();
  for (const item of String(raw ?? '').split(',')) {
    const [handle, country] = item.trim().replace(/^@/, '').toLowerCase().split(':');
    if (handle && /^[a-z]{2}$/.test(country || '')) out.set(handle, (out.get(handle) || new Set()).add(country.toUpperCase()));
  }
  return out;
}
function countryOf(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z]{2}$/.test(raw)) throw inputInvalid('COUNTRY');
  return raw.toUpperCase();
}

// Las licencias de un beat tal como están guardadas y si hoy se pueden vender. → [{ tier, priceMinor, includeProject, files, missing, available }]
function tiersOf(rows, classes, { sold, ready, isPublic }) {
  return rows.map((r) => {
    const files = licenses.filesOf(r.tier, classes, { includeProject: r.include_project });
    const missing = licenses.missingFiles(r.tier, classes);
    return { tier: r.tier, priceMinor: r.price_minor, includeProject: r.include_project, files, missing, available: missing.length === 0 && !sold && ready && isPublic };
  }).sort((a, b) => licenses.TIERS.indexOf(a.tier) - licenses.TIERS.indexOf(b.tier));
}

// stripe: el cliente (store/stripe.js) o un doble con sus mismos métodos; null → vender y comprar responden 503 STORE_PAYMENTS_UNAVAILABLE.
// paypal: el cliente de store/paypal.js, o null: apagado. webOrigin: el origen de la Web (las páginas a las que vuelve el proveedor).
// tax: vat.createTaxRules (qué países de compradores están abiertos y su impuesto). sellerCountries: los abiertos a vendedores (Set de ISO).
// Vacíos → nadie compra ni vende (falla cerrado). publishableKey: la de Stripe, para pagar en la página del pedido.
// sellerHandles: excepciones a sellerCountries (sellerExceptions); solo saltan ese filtro, nada más.
// paypalCountries: los países cuyos productores cobran con PayPal; en uno que está en las dos listas gana Stripe.
function createStore({ pool, authority, keyring, stripe = null, paypal = null, webOrigin, sellerCountries = new Set(), sellerHandles = new Map(), paypalCountries = new Set(), tax = createTaxRules(), publishableKey = null, limits = null, now = () => new Date(), randomUUID = () => crypto.randomUUID(), log = () => {} } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createStore requires a pool');
  if (!authority) throw new Error('createStore requires the catalog authority');
  if (typeof webOrigin !== 'string' || !/^https?:\/\/[^/]+$/.test(webOrigin)) throw new Error('createStore requires the Web origin');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'store' });
  const tokens = createOrderTokens({ keyring });
  const emails = createEmailBox({ keyring });
  const lim = limits || createShareLimits({ limits: STORE_LIMITS, now: () => new Date(now()).getTime() });
  const take = (name, key, n = 1) => { const ms = lim.take(name, key, n); if (ms) throw rateLimited(ms); };
  // Con qué proveedor empieza a cobrar un productor de ese país, o null si está cerrado. Quien ya empezó conserva el suyo.
  const stripeOpen = (country, handle) => sellerCountries.has(country) || Boolean(sellerHandles.get(handle)?.has(country));
  const providerFor = (country, handle) => (stripeOpen(country, handle) ? 'STRIPE' : paypalCountries.has(country) ? 'PAYPAL' : null);
  const sellerCountryOpen = (s) => (s.provider === 'PAYPAL' ? paypalCountries.has(s.country) : stripeOpen(s.country, s.handle));
  // Vende quien tiene la cuenta de cobro lista, firmó las condiciones vigentes y está en un país abierto a vendedores.
  function sellerState(s) {
    if (!s) return 'NONE';
    if (s.closed_at) return 'CLOSED';
    if (s.disconnected_at) return 'DISCONNECTED';
    if (!sellerCountryOpen(s)) return 'COUNTRY_NOT_AVAILABLE';
    if (s.terms_version !== licenses.SELLER_TERMS.version) return 'SIGNATURE_REQUIRED';
    if (s.charges_enabled) return 'READY';
    return s.details_submitted ? 'RESTRICTED' : 'ONBOARDING';
  }
  const sellerReady = (s) => sellerState(s) === 'READY';
  const sellerDto = (s) => (s ? { state: sellerState(s), provider: s.provider, country: s.country, legalName: s.legal_name, chargesEnabled: s.charges_enabled, payoutsEnabled: s.payouts_enabled,
    detailsSubmitted: s.details_submitted, signedAt: iso(s.signed_at), signedTermsVersion: s.terms_version } : null);
  // El cliente del proveedor; sin decir cuál, el que haya. Ninguno → 503.
  const payments = (provider) => {
    const client = provider === 'PAYPAL' ? paypal : provider === 'STRIPE' ? stripe : stripe || paypal;
    if (!client) throw new CatalogQueryError('STORE_PAYMENTS_UNAVAILABLE', 503, 'payments are not configured', {});
    return client;
  };
  const providerError = (error) => {
    if (!(error instanceof PaymentError)) return error;
    log(`[store] ${error.provider} code=${error.code}`);
    return new CatalogQueryError('PAYMENT_PROVIDER_UNAVAILABLE', 502, 'the payment provider did not accept the request', { providerCode: error.code });
  };
  // La lectura del vendedor: lo que diga de su biblioteca (sin aprovisionar, en cuarentena) no se distingue de «no existe».
  async function sellerRead(sellerId, fn) {
    try {
      return await libraryTx.read(sellerId, ({ client, uid, ctx }) => fn(client, uid, ctx.active_generation_id));
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409) && !(error instanceof CatalogQueryError)) throw notFound('beat');
      throw error;
    }
  }
  // Hechos de venta de unos beats del vendedor, en su instantánea. → Map(beatId → { name, version, isPublic, isCopy, sold, samples, tiers })
  async function saleFacts(client, uid, gen, beatIds) {
    const seller = (await client.query(SELLER_SQL, [uid])).rows[0] || null;
    const beats = (await client.query(BEAT_FACTS_SQL, [uid, gen, beatIds])).rows;
    const listings = (await client.query(LISTINGS_SQL, [uid, beatIds])).rows;
    const samples = new Set((await client.query(SAMPLES_SQL, [uid, beatIds])).rows.map((r) => r.beat_id));
    const country = seller ? seller.country : null;
    const sold = new Set((await client.query(HOLDS_SQL, [uid, beatIds, new Date(now())])).rows.filter((h) => h.expires_at === null).map((h) => h.beat_id));
    const out = new Map();
    for (const b of beats) {
      const meta = nameOfDoc(b.legacy_json);
      out.set(b.beat_id, { ...meta, country, version: b.version, isPublic: b.is_public === true, isCopy: b.is_copy === true, sold: sold.has(b.beat_id), classes: b.classes, samples: samples.has(b.beat_id),
        tiers: tiersOf(listings.filter((l) => l.beat_id === b.beat_id), b.classes, { sold: sold.has(b.beat_id), ready: sellerReady(seller), isPublic: b.is_public === true }) });
    }
    return { seller, beats: out };
  }

  // ---------- vendedor ----------
  // GET /store/v1/seller
  async function sellerStatus({ userId }) {
    const s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    // Los países en los que ESTA cuenta puede vender: los abiertos y, si tiene excepción, los suyos.
    const own = sellerHandles.size ? sellerHandles.get((await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [userId])).rows[0]?.handle) : null;
    return { seller: sellerDto(s), feeBps: licenses.PLATFORM_FEE_BPS, currency: licenses.CURRENCY, paymentsConfigured: Boolean(s ? (s.provider === 'PAYPAL' ? paypal : stripe) : stripe || paypal),
      sellerCountries: [...new Set([...sellerCountries, ...paypalCountries, ...(own || [])])].sort(),
      // De esos, los que cobran con PayPal; los demás, con Stripe.
      paypalCountries: [...paypalCountries].filter((c) => !sellerCountries.has(c) && !own?.has(c)).sort(), sellerTerms: licenses.SELLER_TERMS };
  }
  // POST /store/v1/seller/onboarding {country, legalName, accept: true, termsVersion} → { url } del alta de Stripe, o { url: null } si su
  // cuenta ya cobra (solo vuelve a firmar). Es la FIRMA del productor:
  // guarda la versión y la huella de las condiciones (licenses.SELLER_TERMS), la fecha, la IP y el navegador. Repetible: reutiliza la
  // cuenta conectada y renueva la firma (así se vuelve a firmar cuando cambian las condiciones). El país no cambia después.
  // En un país de PayPal, `url` es la de la orden de 1 USD que nunca se cobra, y lo termina finishPaypal.
  async function startOnboarding({ userId, country, legalName, accept, termsVersion, ip = null, ua = null } = {}) {
    payments();
    const name = legalNameOf(legalName);
    if (accept !== true) throw inputInvalid('ACCEPT_REQUIRED');
    if (termsVersion !== licenses.SELLER_TERMS.version) throw conflict('TERMS_CHANGED', 'the store terms changed; read them again', { termsVersion: licenses.SELLER_TERMS.version });
    let s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    const at = new Date(now());
    const signature = [licenses.SELLER_TERMS.version, licenses.SELLER_TERMS.sha256, at, ip ? String(ip).slice(0, 64) : null, ua ? String(ua).slice(0, 512) : null];
    const handle = s ? s.handle : (await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [userId])).rows[0]?.handle;
    const provider = s ? sellerCountryOpen(s) && s.provider : providerFor(countryOf(country), handle);
    if (!provider) throw conflict('COUNTRY_NOT_AVAILABLE', "the store isn't available in your country yet", { role: 'SELLER' });
    const api = payments(provider);
    if (!s) {
      if (!handle) throw conflict('PROFILE_REQUIRED', 'create your public profile before selling');
      if (provider === 'PAYPAL') {
        let order;
        try { order = await api.createConnectOrder({ returnUrl: `${webOrigin}/?store=paypal-return`, cancelUrl: `${webOrigin}/?store=paypal-canceled` }); } catch (error) { throw providerError(error); }
        await pool.query(`INSERT INTO store_paypal_connects(user_id, paypal_order_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10::timestamptz)
          ON CONFLICT (user_id) DO UPDATE SET (paypal_order_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua, expires_at)
            = (EXCLUDED.paypal_order_id, EXCLUDED.country, EXCLUDED.legal_name, EXCLUDED.terms_version, EXCLUDED.terms_sha256, EXCLUDED.signed_at, EXCLUDED.signed_ip, EXCLUDED.signed_ua, EXCLUDED.expires_at)`,
        [userId, order.id, countryOf(country), name, ...signature, new Date(at.getTime() + PAYPAL_CONNECT_TTL_MS)]);
        return { url: order.url };
      }
      const noStripe = () => conflict('COUNTRY_NOT_AVAILABLE', "Stripe can't open a seller account in your country yet", { role: 'SELLER', provider: true });
      let account;
      try { account = await api.createAccount({ country: countryOf(country), userId, displayName: name, handle, profileUrl: `${webOrigin}/${handle}` }); } catch (error) {
        // Stripe no abre cuentas en ese país, aunque esté en nuestra lista: el mismo aviso que un país cerrado.
        if (error && error.code === 'COUNTRY_UNSUPPORTED') throw noStripe();
        throw providerError(error);
      }
      // Hay países en los que la cuenta se crea pero nunca podrá cobrar: se dice ahora, no tras rellenar el alta.
      let facts;
      try { facts = await api.retrieveAccount(account.id); } catch (error) { throw providerError(error); }
      if (!facts.countrySupported) throw noStripe();
      await pool.query(`INSERT INTO store_sellers(user_id, provider_account_id, country, legal_name, terms_version, terms_sha256, signed_at, signed_ip, signed_ua)
        VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9) ON CONFLICT (user_id) DO NOTHING`, [userId, account.id, countryOf(country), name, ...signature]);
      s = (await pool.query(SELLER_SQL, [userId])).rows[0];
    } else {
      // Desconectó BeatGaler de su Stripe y vuelve («Connect again»): si Stripe ya no deja ver aquella cuenta, se le abre una nueva. Los
      // pedidos ya hechos conservan la cuenta con la que se cobraron.
      if (s.disconnected_at) {
        let gone = false;
        try { await api.retrieveAccount(s.provider_account_id); } catch (error) {
          if (!(error instanceof PaymentError) || error.retryable) throw providerError(error);
          gone = true;
        }
        if (gone) {
          let account;
          try { account = await api.createAccount({ country: s.country, userId, displayName: name, replaces: s.provider_account_id, handle: s.handle, profileUrl: `${webOrigin}/${s.handle}` }); } catch (error) { throw providerError(error); }
          await pool.query(`UPDATE store_sellers SET provider_account_id = $2, charges_enabled = false, payouts_enabled = false, details_submitted = false, disconnected_at = NULL, updated_at = now()
            WHERE user_id = $1`, [userId, account.id]);
          s = (await pool.query(SELLER_SQL, [userId])).rows[0];
        }
      }
      await pool.query(`UPDATE store_sellers SET legal_name = $2, terms_version = $3, terms_sha256 = $4, signed_at = $5::timestamptz, signed_ip = $6, signed_ua = $7, closed_at = NULL, updated_at = now()
        WHERE user_id = $1`, [userId, name, ...signature]);
      if (s.charges_enabled && !s.disconnected_at) return { url: null };
    }
    try {
      const link = await api.createAccountLink({ account: s.provider_account_id, refreshUrl: `${webOrigin}/?store=onboarding-refresh`, returnUrl: `${webOrigin}/?store=onboarding-return` });
      return { url: link.url };
    } catch (error) { throw providerError(error); }
  }
  // POST /store/v1/seller/paypal: el productor vuelve de aprobar en PayPal la orden que creó startOnboarding. Se lee la de ESE usuario, que
  // guardamos nosotros (de la dirección no se cree nada), y vale una vez: se borra después de leerla, para que un corte con PayPal se pueda repetir. La cuenta que cobra es la que la aprobó, si está verificada y es del
  // país que declaró. La orden no se cobra nunca.
  async function finishPaypal({ userId } = {}) {
    const api = payments('PAYPAL');
    const trip = (await pool.query('SELECT * FROM store_paypal_connects WHERE user_id = $1 AND expires_at > $2::timestamptz', [userId, new Date(now())])).rows[0];
    const again = () => conflict('PAYPAL_CONNECT_EXPIRED', 'connect PayPal again');
    if (!trip) throw again();
    let who;
    try { who = await api.readConnectOrder(trip.paypal_order_id); } catch (error) { throw providerError(error); }
    if (!(await pool.query('DELETE FROM store_paypal_connects WHERE user_id = $1 AND paypal_order_id = $2 RETURNING 1', [userId, trip.paypal_order_id])).rowCount) throw again();
    const { account } = who;
    const reason = !who.approved ? 'NOT_APPROVED' : !account ? 'NO_ACCOUNT' : !who.verified ? 'NOT_VERIFIED' : who.country !== trip.country || !paypalCountries.has(trip.country) ? 'OTHER_COUNTRY' : null;
    if (reason) throw conflict('PAYPAL_NOT_CONNECTED', 'that PayPal account cannot be connected', { reason });
    try {
      await pool.query(`INSERT INTO store_sellers(user_id, provider, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, terms_version, terms_sha256, signed_at, signed_ip, signed_ua)
        VALUES ($1, 'PAYPAL', $2, $3, $4, true, true, true, $5, $6, $7, $8, $9) ON CONFLICT (user_id) DO NOTHING`,
      [userId, account, trip.country, trip.legal_name, trip.terms_version, trip.terms_sha256, trip.signed_at, trip.signed_ip, trip.signed_ua]);
    } catch (error) {
      if (error.code === '23505') throw conflict('ACCOUNT_IN_USE', 'that PayPal account already sells on BeatGaler');
      throw error;
    }
    return sellerStatus({ userId });
  }
  // POST /store/v1/seller/refresh: vuelve a leer la cuenta en Stripe (al volver del alta, sin esperar al webhook). La de PayPal no tiene
  // estado que leer.
  async function refreshSeller({ userId }) {
    const s = (await pool.query(SELLER_SQL, [userId])).rows[0] || null;
    if (!s) throw notFound('seller');
    if (s.provider === 'PAYPAL') return sellerStatus({ userId });
    let facts;
    try { facts = await payments('STRIPE').retrieveAccount(s.provider_account_id); } catch (error) { throw providerError(error); }
    await applyAccountFacts(pool, facts);
    return sellerStatus({ userId });
  }
  // Los hechos de una cuenta conectada (leídos de Stripe) → store_sellers. Una cuenta que vuelve a operar deja de estar desconectada.
  function applyAccountFacts(queryable, facts) {
    return queryable.query(`UPDATE store_sellers SET charges_enabled = $2, payouts_enabled = $3, details_submitted = $4, updated_at = now(),
        disconnected_at = CASE WHEN $2 THEN NULL ELSE disconnected_at END
      WHERE provider_account_id = $1`, [facts.id, facts.chargesEnabled, facts.payoutsEnabled, facts.detailsSubmitted]);
  }

  // ---------- precios de un beat (dueño) ----------
  const listingDto = (beatId, f) => ({
    beatId, public: f.isPublic, soldExclusive: f.sold, samples: f.samples,
    tiers: f.tiers.map(({ tier, priceMinor, includeProject, files, missing, available }) => ({ tier, priceMinor, includeProject, files, missing, available })),
  });
  // GET /store/v1/beats/:beatId/listing
  async function getListing({ userId, beatId } = {}) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    return sellerRead(userId, async (client, uid, gen) => {
      const { seller, beats } = await saleFacts(client, uid, gen, [beatId]);
      const f = beats.get(beatId);
      if (!f || f.isCopy) throw notFound('beat');
      return { listing: listingDto(beatId, f), sellerState: sellerState(seller), suggested: Object.fromEntries(licenses.TIERS.map((t) => [t, licenses.licenseOf(t).suggestedPriceMinor])) };
    });
  }
  // PUT /store/v1/beats/:beatId/listing {tiers: {BASIC: {priceMinor}, …}, includeProject?, samples?}: deja a la venta exactamente esas licencias
  // (ninguna = el beat deja de venderse). Sin precio, el sugerido. Solo beats propios, públicos y que no sean copias.
  // samples: si lleva samples sin limpiar; ausente = como estaba.
  async function putListing({ userId, era, epoch, beatId, tiers, includeProject = false, samples } = {}) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers) || typeof includeProject !== 'boolean') throw inputInvalid('TIERS');
    if (samples !== undefined && typeof samples !== 'boolean') throw inputInvalid('SAMPLES');
    const rows = Object.entries(tiers).filter(([, v]) => v !== null && v !== undefined).map(([tier, v]) => {
      tierOf(tier);
      if (typeof v !== 'object' || Array.isArray(v)) throw inputInvalid('TIERS');
      return { tier, price: v.priceMinor === undefined || v.priceMinor === null ? licenses.licenseOf(tier).suggestedPriceMinor : priceOf(v.priceMinor) };
    });
    await libraryTx.mutate(userId, { era, epoch }, async ({ client, uid, ctx }) => {
      const f = (await saleFacts(client, uid, ctx.generation_id, [beatId])).beats.get(beatId);
      if (!f || f.isCopy) throw notFound('beat');
      if (rows.length && !f.isPublic) throw conflict('BEAT_NOT_PUBLIC', 'only a public beat can be for sale');
      await client.query('DELETE FROM store_listings WHERE owner_user_id = $1 AND beat_id = $2', [uid, beatId]);
      for (const r of rows) {
        await client.query('INSERT INTO store_listings(owner_user_id, beat_id, tier, price_minor, include_project) VALUES ($1, $2, $3, $4, $5)',
          [uid, beatId, r.tier, r.price, r.tier === 'EXCLUSIVE' && includeProject]);
      }
      if (samples === false) await client.query('DELETE FROM store_beat_samples WHERE owner_user_id = $1 AND beat_id = $2', [uid, beatId]);
      if (samples) await client.query('INSERT INTO store_beat_samples(owner_user_id, beat_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [uid, beatId]);
    });
    return getListing({ userId, beatId });
  }
  // GET /store/v1/listings: todos mis beats con precio (para pintar la píldora en mi galería). → { listings: [{ beatId, fromMinor, tiers }] }
  async function myListings({ userId }) {
    const rows = (await pool.query('SELECT beat_id, tier, price_minor FROM store_listings WHERE owner_user_id = $1 ORDER BY beat_id', [userId])).rows;
    const byBeat = new Map();
    for (const r of rows) byBeat.set(r.beat_id, [...(byBeat.get(r.beat_id) || []), r]);
    return { currency: licenses.CURRENCY, listings: [...byBeat].map(([beatId, list]) => ({ beatId, fromMinor: Math.min(...list.map((l) => l.price_minor)), tiers: list.map((l) => l.tier) })) };
  }

  // ---------- público: lo que se ofrece ----------
  async function publicSeller(handle) {
    const profile = isText(handle, 64) ? await resolveHandle(pool, handle) : null;
    if (!profile) throw notFound('profile');
    return profile;
  }
  // POST /store/v1/public/prices {handle, beatIds (1..48)} → { prices: { beatId: { fromMinor, soldExclusive } } } solo de los que se venden.
  async function prices({ handle, beatIds, limitKey } = {}) {
    if (!Array.isArray(beatIds) || beatIds.length < 1 || beatIds.length > BEATS_MAX || !beatIds.every((b) => isText(b))) throw inputInvalid('BEAT_IDS', { max: BEATS_MAX });
    take('offer', limitKey);
    const profile = await publicSeller(handle);
    return sellerRead(profile.ownerId, async (client, uid, gen) => {
      const { beats } = await saleFacts(client, uid, gen, [...new Set(beatIds)]);
      const out = {};
      for (const [beatId, f] of beats) {
        if (!f.isPublic) continue;
        const open = f.tiers.filter((t) => t.available);
        if (open.length) out[beatId] = { fromMinor: Math.min(...open.map((t) => t.priceMinor)), soldExclusive: false };
        else if (f.sold) out[beatId] = { fromMinor: null, soldExclusive: true };
      }
      return { currency: licenses.CURRENCY, prices: out };
    });
  }
  // Los hechos de la oferta de un beat público. → { profile, seller, f } o 404.
  async function offerFacts(handle, beatId) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    const profile = await publicSeller(handle);
    const { seller, f } = await sellerRead(profile.ownerId, async (client, uid, gen) => {
      const facts = await saleFacts(client, uid, gen, [beatId]);
      return { seller: facts.seller, f: facts.beats.get(beatId) };
    });
    if (!f || !f.isPublic) throw notFound('beat');
    return { profile, seller, f };
  }
  // El impuesto de un precio en cada país que lo lleva: { DE: 551 }. Falta el país donde esa licencia no se puede vender (PRICE_TOO_LOW).
  const taxesOn = (priceMinor) => Object.fromEntries(tax.taxes.flatMap(({ country }) => {
    try { return [[country, tax.quote(country, priceMinor).taxMinor]]; } catch { return []; }
  }));
  // POST /store/v1/public/offer {handle, beatId} → las licencias que hoy se pueden comprar, con su precio y, si los hay, los impuestos por país.
  async function offer({ handle, beatId, limitKey } = {}) {
    take('offer', limitKey);
    const { profile, seller, f } = await offerFacts(handle, beatId);
    return {
      beatId, name: f.name, seller: { handle: profile.handle, name: seller ? seller.legal_name : null, country: f.country }, currency: licenses.CURRENCY, soldExclusive: f.sold, samples: f.samples,
      termsVersion: licenses.TERMS_VERSION, buyerCountries: [...tax.open].sort(),
      ...(tax.active && { taxes: tax.taxes }),
      // Licencias anteriores de este beat que siguen vivas: quien compra la exclusiva lo ve antes de pagar.
      priorLicenses: (await pool.query(PRIOR_SQL, [profile.ownerId, beatId, new Date(now())])).rows[0].n,
      licenses: f.tiers.filter((t) => t.available).map((t) => ({ ...licenses.summaryOf(t.tier, { files: t.files, sellerCountry: f.country, samples: f.samples }), priceMinor: t.priceMinor,
        ...(tax.active && { taxMinor: taxesOn(t.priceMinor) }) })),
    };
  }
  // POST /store/v1/public/terms {handle, beatId, tier} → el contrato de esa licencia tal como quedará, con el nombre del comprador y el número por rellenar.
  async function termsPreview({ handle, beatId, tier, limitKey } = {}) {
    take('offer', limitKey);
    tierOf(tier);
    const { profile, seller, f } = await offerFacts(handle, beatId);
    const t = f.tiers.find((x) => x.tier === tier && x.available);
    if (!t) throw notFound('license');
    const terms = licenses.renderTerms({ tier, files: t.files, sellerName: seller.legal_name, sellerHandle: profile.handle, sellerCountry: seller.country,
      sellerSignedAt: seller.signed_at, buyerName: '[Your legal name]', beatTitle: titleOf(f.name), priceMinor: t.priceMinor, date: now(), orderId: '[assigned at checkout]', samples: f.samples,
      priorLicenses: (await pool.query(PRIOR_SQL, [profile.ownerId, beatId, new Date(now())])).rows[0].n });
    return { tier, termsVersion: terms.version, text: terms.text };
  }

  // ---------- comprar ----------
  // POST /store/v1/checkout (con sesión) y /store/v1/public/checkout (sin cuenta):
  //   {handle, beatId, tier, priceMinor, files, samples, termsVersion, accept: true, legalName, country, email?, deliverNow?} → { orderId, checkoutUrl, orderPath }
  // country: el país que declara el comprador; fuera de la lista de países abiertos (o con la lista vacía) → 409 COUNTRY_NOT_AVAILABLE.
  // priceMinor, files, samples y termsVersion son lo que el comprador vio: si ya no coinciden → 409 (PRICE_CHANGED, FILES_CHANGED,
  // SAMPLES_CHANGED, TERMS_CHANGED) y nada se crea. Así nadie acepta unos stems que ya no están ni unos samples de los que no se enteró.
  // Con impuesto (vat.js): su importe se congela con el pedido, el comprador tiene que haber pedido la entrega inmediata (deliverNow) y, si se
  // paga con Stripe, no hay página de pago suya: checkoutUrl es la del pedido, donde da su tarjeta (tax-payment.js).
  async function checkout({ buyerUserId = null, handle, beatId, tier, priceMinor, files, samples, termsVersion, accept, legalName, country, email = null, deliverNow = false, ip = null, ua = null, limitKey } = {}) {
    payments();
    take('checkout', limitKey);
    tierOf(tier);
    if (accept !== true) throw inputInvalid('ACCEPT_REQUIRED');
    const buyerName = legalNameOf(legalName);
    priceOf(priceMinor);
    // Antes que los archivos: una página abierta con los términos anteriores no los manda, y lo que le pasa es que cambiaron.
    if (termsVersion !== licenses.TERMS_VERSION) throw conflict('TERMS_CHANGED', 'the license terms changed; read them again', { termsVersion: licenses.TERMS_VERSION });
    if (!Array.isArray(files)) throw inputInvalid('FILES');
    const buyerCountry = countryOf(country);
    if (!tax.open.has(buyerCountry)) throw conflict('COUNTRY_NOT_AVAILABLE', "the store isn't available in your country yet", { role: 'BUYER' });
    if (tax.carriesTax(buyerCountry) && deliverNow !== true) throw inputInvalid('DELIVER_NOW_REQUIRED');
    let buyerEmail = email === null || email === undefined ? null : emailOf(email);
    if (!buyerEmail && buyerUserId) buyerEmail = (await pool.query('SELECT email FROM users WHERE id = $1', [buyerUserId])).rows[0]?.email?.toLowerCase() || null;
    if (!buyerEmail) throw inputInvalid('EMAIL');
    const { profile, seller, f } = await offerFacts(handle, beatId);
    if (buyerUserId !== null && buyerUserId === profile.ownerId) throw conflict('OWN_BEAT', 'you cannot buy your own beat');
    const t = f.tiers.find((x) => x.tier === tier);
    if (f.sold) throw conflict('SOLD_EXCLUSIVE', 'this beat was sold exclusively');
    if (!t || !t.available) throw conflict('NOT_FOR_SALE', 'this license is not for sale');
    if (t.priceMinor !== priceMinor) throw conflict('PRICE_CHANGED', 'the price changed', { priceMinor: t.priceMinor });
    if (files.length !== t.files.length || !t.files.every((file) => files.includes(file))) throw conflict('FILES_CHANGED', 'the files of this license changed', { files: t.files });
    if ((samples === true) !== f.samples) throw conflict('SAMPLES_CHANGED', 'whether this beat contains uncleared samples changed', { samples: f.samples });
    const taxed = tax.quote(buyerCountry, t.priceMinor);
    const viaPaypal = seller.provider === 'PAYPAL';
    const api = payments(seller.provider);

    const orderId = randomUUID();
    const at = new Date(now());
    const { token, tokenHash, kekVersion } = tokens.tokenFor(orderId);
    const beatTitle = titleOf(f.name);
    const priorLicenses = (await pool.query(PRIOR_SQL, [profile.ownerId, beatId, at])).rows[0].n;
    const terms = licenses.renderTerms({ tier, files: t.files, sellerName: seller.legal_name, sellerHandle: profile.handle, sellerCountry: seller.country, sellerSignedAt: seller.signed_at,
      buyerName, beatTitle, priceMinor: t.priceMinor, date: at, orderId, priorLicenses, samples: f.samples });
    const license = { ...licenses.summaryOf(tier, { files: t.files, sellerCountry: seller.country, samples: f.samples }), priceMinor: t.priceMinor, sellerHandle: profile.handle, sellerName: seller.legal_name,
      ...(tier === 'EXCLUSIVE' && { priorLicenses }), beat: beatFactsOf(f) };
    const fee = viaPaypal ? 0 : licenses.feeOf(t.priceMinor); // en PayPal la comisión es solo de socios

    await sharedTx(pool, 'store', async (client) => {
      // El borrado de la cuenta del vendedor (0120 store_close_seller) espera a esta fila: o este pedido nace antes y el borrado lo cierra, o no nace.
      if (!(await client.query('SELECT 1 FROM store_sellers WHERE user_id = $1 AND closed_at IS NULL FOR SHARE', [profile.ownerId])).rowCount) throw conflict('NOT_FOR_SALE', 'this license is not for sale');
      if (tier === 'EXCLUSIVE') {
        // La reserva única: la clave primaria (vendedor, beat) deja pasar a uno solo; el otro espera al COMMIT y recibe 409.
        await client.query('DELETE FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2 AND expires_at IS NOT NULL AND expires_at <= $3::timestamptz', [profile.ownerId, beatId, at]);
      }
      await client.query(`INSERT INTO store_orders(order_id, seller_user_id, seller_account_id, beat_id, beat_name, tier, files, buyer_user_id, buyer_email_enc, buyer_legal_name,
          amount_minor, fee_minor, terms_version, terms_sha256, terms_text, license_json, accepted_at, accept_ip, accept_ua, token_hash, token_kek_version, created_at, buyer_country, provider, check_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::timestamptz, $18, $19, $20, $21, $17::timestamptz, $22, $23, $24::timestamptz)`,
      [orderId, profile.ownerId, seller.provider_account_id, beatId, f.name.slice(0, 512), tier, t.files, buyerUserId, emails.seal(orderId, buyerEmail), buyerName,
        t.priceMinor, fee, terms.version, terms.sha256, terms.text, JSON.stringify(license), at, ip ? String(ip).slice(0, 64) : null, ua ? String(ua).slice(0, 512) : null, tokenHash, kekVersion, buyerCountry,
        seller.provider, viaPaypal ? new Date(at.getTime() + MINUTE) : null]);
      if (tier === 'EXCLUSIVE') {
        const held = await client.query(`INSERT INTO store_exclusive_holds(seller_user_id, beat_id, order_id, expires_at) VALUES ($1, $2, $3, $4::timestamptz)
          ON CONFLICT (seller_user_id, beat_id) DO NOTHING RETURNING order_id`, [profile.ownerId, beatId, orderId, new Date(at.getTime() + HOLD_TTL_MS)]);
        if (!held.rowCount) throw conflict('EXCLUSIVE_UNAVAILABLE', 'someone else is buying this exclusive right now');
      } else if ((await client.query('SELECT 1 FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2 AND expires_at IS NULL', [profile.ownerId, beatId])).rowCount) {
        throw conflict('SOLD_EXCLUSIVE', 'this beat was sold exclusively');
      }
      if (taxed) await freezeTax(client, { orderId, provider: seller.provider, tax: taxed, expiresAt: new Date(at.getTime() + (viaPaypal ? PAYPAL_TAX_MS : CHECKOUT_TTL_MS)) });
      await recordEvent(client, orderId, 'CHECKOUT_STARTED', { ip, ua, detail: { tier, amountMinor: t.priceMinor, ...(taxed && { taxMinor: taxed.taxMinor, deliverNow: true }) } });
    });
    if (taxed && !viaPaypal) return { orderId, checkoutUrl: `${webOrigin}${orderPath(token)}`, orderPath: orderPath(token) };

    const sale = { account: seller.provider_account_id, orderId, amountMinor: t.priceMinor, currency: licenses.CURRENCY, productName: `${beatTitle} — ${licenses.licenseOf(tier).name} license`.slice(0, 250) };
    const [backUrl, cancelUrl] = [`${webOrigin}${orderPath(token)}`, `${webOrigin}${orderPath(token)}?canceled=1`];
    let session;
    try {
      session = viaPaypal ? await api.createOrder({ ...sale, tax: taxed, returnUrl: backUrl, cancelUrl })
        : await api.createCheckoutSession({ ...sale, feeMinor: fee, customerEmail: buyerEmail, successUrl: backUrl, cancelUrl, expiresAt: new Date(at.getTime() + CHECKOUT_TTL_MS) });
    } catch (error) {
      await expireOrder(orderId, 'CHECKOUT_FAILED').catch(() => {});
      throw providerError(error);
    }
    // El pedido se cerró mientras se creaba la página de pago (el vendedor borró su cuenta): no se manda a nadie a pagar.
    if (!(await pool.query("UPDATE store_orders SET provider_session_id = $2 WHERE order_id = $1 AND status = 'PENDING'", [orderId, session.id])).rowCount) throw conflict('NOT_FOR_SALE', 'this license is not for sale');
    return { orderId, checkoutUrl: session.url, orderPath: orderPath(token) };
  }

  // Un pedido sin pagar se cierra (la página de pago caducó o no se pudo crear) y suelta su reserva de exclusiva. → true si lo cerró
  async function expireOrder(orderId, reason) {
    return sharedTx(pool, 'store', async (client) => {
      const closed = await client.query("UPDATE store_orders SET status = 'EXPIRED', closed_at = now() WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
      if (!closed.rowCount) return false;
      await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1 AND expires_at IS NOT NULL', [orderId]);
      await recordEvent(client, orderId, 'EXPIRED', { detail: { reason } });
      return true;
    });
  }
  // Pasada periódica: pedidos de Stripe sin pagar desde hace más de PENDING_TTL_MS. Los de PayPal los cierra paypal-orders.js y los que llevan
  // impuesto, tax-payment.js. → cuántos cerró
  async function sweep() {
    const due = (await pool.query(`SELECT order_id::text AS order_id FROM store_orders WHERE status = 'PENDING' AND provider = 'STRIPE' AND created_at < $1::timestamptz
        AND NOT EXISTS (SELECT 1 FROM store_order_taxes t WHERE t.order_id = store_orders.order_id) ORDER BY created_at LIMIT 200`,
      [new Date(new Date(now()).getTime() - PENDING_TTL_MS)])).rows;
    let n = 0;
    for (const { order_id: id } of due) if (await expireOrder(id, 'TIMEOUT')) n++;
    return n;
  }

  // ---------- listas ----------
  // GET /store/v1/orders: mis compras (con cuenta), con el enlace de cada pedido.
  async function myOrders({ userId }) {
    const rows = (await pool.query(`SELECT order_id::text AS order_id, status, beat_id, beat_name, tier, amount_minor, currency, license_json, created_at, paid_at, delivered_at, copy_beat_id, token_kek_version
      FROM store_orders WHERE buyer_user_id = $1 AND status <> 'EXPIRED' ORDER BY created_at DESC LIMIT ${LIST_MAX}`, [userId])).rows;
    return { orders: rows.map((r) => ({ r, l: JSON.parse(r.license_json) })).map(({ r, l }) => ({
      orderId: r.order_id, status: r.status, beatId: r.beat_id, beatName: r.beat_name, bpm: l.beat?.bpm ?? null, key: l.beat?.key ?? null, tier: r.tier, amountMinor: r.amount_minor, currency: r.currency,
      sellerHandle: l.sellerHandle ?? null, createdAt: iso(r.created_at), paidAt: iso(r.paid_at), delivered: r.delivered_at !== null,
      copyBeatId: r.copy_beat_id, orderPath: orderPath(tokens.tokenFor(r.order_id, r.token_kek_version).token),
    })) };
  }
  // GET /store/v1/seller/sales: lo vendido (pagado alguna vez). El dinero de verdad lo ve el productor en su Stripe o su PayPal.
  async function sales({ userId }) {
    const rows = (await pool.query(`SELECT order_id::text AS order_id, status, beat_id, beat_name, tier, amount_minor, fee_minor, currency, buyer_legal_name, buyer_user_id, paid_at, closed_at, provider = 'PAYPAL' AND refund_state = 'PENDING' AS refund_due
      FROM store_orders WHERE seller_user_id = $1 AND paid_at IS NOT NULL ORDER BY paid_at DESC LIMIT ${LIST_MAX}`, [userId])).rows;
    return { sales: rows.map((r) => ({
      orderId: r.order_id, status: r.status, beatId: r.beat_id, beatName: r.beat_name, tier: r.tier, amountMinor: r.amount_minor, feeMinor: r.fee_minor, currency: r.currency,
      buyerName: r.buyer_legal_name, buyerUserId: r.buyer_user_id, paidAt: iso(r.paid_at), closedAt: iso(r.closed_at), ...(r.refund_due && { refundDue: true }),
    })) };
  }
  // GET /store/v1/orders/:orderId/license: el contrato congelado, para el comprador con cuenta o el vendedor.
  async function license({ userId, orderId } = {}) {
    if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) throw notFound('order');
    const r = (await pool.query(`SELECT terms_version, terms_sha256, terms_text, status FROM store_orders
      WHERE order_id = $1 AND (buyer_user_id = $2 OR seller_user_id = $2) AND paid_at IS NOT NULL`, [orderId, userId])).rows[0];
    if (!r) throw notFound('order');
    return { orderId, status: r.status, termsVersion: r.terms_version, sha256: r.terms_sha256, text: r.terms_text };
  }

  return Object.freeze({
    sellerStatus, startOnboarding, finishPaypal, refreshSeller, applyAccountFacts, getListing, putListing, myListings, prices, offer, termsPreview, checkout, expireOrder, sweep,
    myOrders, sales, license,
    // Lo que comparten delivery.js, payments.js, webhooks.js y paypal-orders.js.
    parts: Object.freeze({ pool, libraryTx, tokens, emails, lim, take, payments, webOrigin, tax, publishableKey, now, randomUUID, log }),
  });
}

// Operador, solo lectura: lo vendido en los últimos 12 meses (pedidos vivos) por país del comprador y, en EE. UU., por estado. El país es
// el de facturación que recogió Stripe y, si falta, el declarado. → [{ country, region, orders, amountMinor }]
async function salesByCountry(pool) {
  return (await pool.query(`SELECT coalesce(billing_country, buyer_country) AS country,
      CASE WHEN coalesce(billing_country, buyer_country) = 'US' THEN coalesce(billing_region, '') ELSE '' END AS region,
      count(*)::int AS orders, sum(amount_minor)::int AS "amountMinor"
    FROM store_orders WHERE status IN ('PAID', 'DISPUTED') AND paid_at > now() - interval '12 months' GROUP BY 1, 2 ORDER BY 4 DESC, 1, 2`)).rows;
}

// Lo que el operador tiene que mirar (solo lectura): avisos que no se pudieron aplicar, devoluciones sin terminar (las de PayPal solo las
// puede hacer el productor) y cobros de PayPal que llevan más de un día sin resolverse o que no coinciden con su pedido.
async function storeIssues(pool) {
  const failedEvents = (await pool.query(`SELECT event_id AS "eventId", event_type AS type, account_id AS account, attempts, last_error_code AS code, received_at AS "receivedAt"
    FROM store_webhook_events WHERE state = 'FAILED' ORDER BY received_at DESC LIMIT 200`)).rows;
  const pendingRefunds = (await pool.query(`SELECT order_id::text AS "orderId", provider, status, amount_minor AS "amountMinor", seller_account_id AS account, provider_payment_id AS payment, paid_at AS "paidAt"
    FROM store_orders WHERE refund_state = 'PENDING' ORDER BY paid_at DESC NULLS LAST LIMIT 200`)).rows;
  const openCaptures = (await pool.query(`SELECT order_id::text AS "orderId", capture_state AS state, amount_minor AS "amountMinor", seller_account_id AS account, provider_session_id AS session, provider_payment_id AS payment, created_at AS "createdAt"
    FROM store_orders WHERE status = 'PENDING' AND (capture_state = 'MISMATCH' OR (capture_state IS NOT NULL AND created_at < now() - interval '1 day')) ORDER BY created_at LIMIT 200`)).rows;
  return { failedEvents, pendingRefunds, openCaptures };
}

// Un paso de un pedido, con hora, IP y navegador: la prueba de entrega ante una disputa.
function recordEvent(client, orderId, kind, { ip = null, ua = null, detail = {} } = {}) {
  return client.query('INSERT INTO store_order_events(order_id, kind, ip, ua, detail_json) VALUES ($1, $2, $3, $4, $5)',
    [orderId, kind, ip ? String(ip).slice(0, 64) : null, ua ? String(ua).slice(0, 512) : null, JSON.stringify(detail)]);
}

module.exports = {
  countrySet, sellerExceptions, TOKEN_RE, ORDER_ID_RE,
  conflict, rateLimited, orderHolder, orderPath, recordEvent, salesByCountry, storeIssues, createStore,
};
