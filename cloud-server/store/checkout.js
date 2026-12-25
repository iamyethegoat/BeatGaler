'use strict';
// Comprar: el pedido, con su importe, su licencia y su contrato congelados, y su página de pago. Y cerrarlo si nadie paga.

const { inputInvalid } = require('../catalog/cursor');
const { sharedTx } = require('../catalog/library-tx');
const licenses = require('./licenses');
const { freezeTax } = require('./tax-payment');
const { conflict, legalNameOf, emailOf, tierOf, priceOf, countryOf } = require('./inputs');
const { PRIOR_SQL, titleOf } = require('./offers');
const { orderPath, recordEvent } = require('./order-record');

const CHECKOUT_TTL_MS = 31 * 60_000; // Stripe exige al menos 30 min de vida para su página de pago
const HOLD_TTL_MS = 35 * 60_000; // la reserva de una exclusiva dura algo más que su página de pago
// Un pedido sin pagar lo cierra el aviso de Stripe de que su página caducó. Esto es solo la red de seguridad, y espera más de lo que Stripe
// reintenta un aviso (3 días): cerrarlo antes convertiría un «pagado» que llega tarde en una devolución.
const PENDING_TTL_MS = 4 * 24 * 3_600_000;
const PAYPAL_TAX_MS = 3 * 3_600_000; // lo que PayPal guarda una aprobación
const MINUTE = 60_000;

// Lo que el pedido enseña del beat además del nombre: BPM (número) y tonalidad, o null.
function beatFactsOf({ bpm, key }) {
  const n = Number(bpm);
  return { bpm: bpm !== '' && bpm !== null && Number.isFinite(n) && n > 0 ? n : null, key: typeof key === 'string' && key.trim() ? key.trim().slice(0, 32) : null };
}

function createCheckout({ pool, tokens, emails, offers, payments, providerError, tax, take, webOrigin, now, randomUUID }) {
  const { offerFacts } = offers;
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

  return Object.freeze({ checkout, expireOrder, sweep });
}

module.exports = { createCheckout };
