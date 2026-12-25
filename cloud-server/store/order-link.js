'use strict';
// El enlace personal de un pedido (/o/<token>): quien lo tiene ve el pedido y descarga los archivos de su licencia, ni uno más (solo existen
// esos). Con una disputa abierta, o si el operador pausó las descargas, no se sirve nada.

const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const media = require('../catalog/media');
const { conflict } = require('./inputs');
const { ORDER_COLUMNS, orderFiles } = require('./order-files');
const { TOKEN_RE, orderHolder, recordEvent } = require('./order-record');

const SLOT_RE = /^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$/;

const unavailable = (order, what) => conflict('ORDER_NOT_AVAILABLE', `this order has no files to ${what} right now`, { status: order.status });

function createOrderLink({ store, fileKeys }) {
  const { pool, tokens, lim, take, providers } = store.parts;

  // El pedido de un enlace. Token mal formado o desconocido → null (el llamador responde 404 y cuenta el fallo del origen).
  async function orderByToken(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    return (await pool.query(`SELECT ${ORDER_COLUMNS} FROM store_orders WHERE token_hash = $1`, [tokens.hashOf(token)])).rows[0] || null;
  }

  // Fallos 404 de un origen (enlaces que no existen) → 429 durante un rato: el enlace no se adivina a base de probar.
  const guard = (originKey) => {
    const ms = lim.blockedFor(originKey);
    if (ms) throw new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs: ms });
  };
  async function linked(token, originKey) {
    if (originKey === undefined) { // el llamador ya cuenta los fallos de su origen
      const o = await orderByToken(token);
      if (!o) throw notFound('order');
      return o;
    }
    guard(originKey);
    const order = await orderByToken(token);
    if (!order) { lim.failed(originKey); throw notFound('order'); }
    return order;
  }
  // Retirada por derechos de autor con las descargas pausadas por el operador (moderation_holds.pause_purchases), mientras siga activa.
  const paused = async (order) => (await pool.query(`SELECT 1 FROM moderation_holds
    WHERE target_owner_id = $1 AND target_kind = 'BEAT' AND target_id = $2 AND state = 'ACTIVE' AND pause_purchases`,
    [order.seller_user_id, order.beat_id])).rowCount > 0;
  const available = async (order) => order.status === 'PAID' && Boolean(order.delivered_at) && !(await paused(order));
  const license = (order) => JSON.parse(order.license_json);
  // Lo que el pedido dice de su impuesto y de por qué se cerró. `pay`: falta pagarlo en su propia página, con esta clave de Stripe.
  async function extrasOf(order) {
    const t = (await pool.query(
      'SELECT provider, state, problem, tax_name, country, rate_bps, tax_minor FROM store_order_taxes WHERE order_id = $1',
      [order.order_id],
    )).rows[0];
    const paying = t && providers.of(t.provider).taxOnOrderPage && order.status === 'PENDING' && ['CARD', 'FORWARD', 'BACK'].includes(t.state);
    const payKey = paying && providers.of(t.provider).orderPageKey;
    const closed = ['EXPIRED', 'REVOKED'].includes(order.status) && !order.delivered_at;
    const mismatch = closed && (await pool.query(
      "SELECT 1 FROM store_order_events WHERE order_id = $1 AND kind = 'COUNTRY_MISMATCH' LIMIT 1",
      [order.order_id],
    )).rowCount > 0;
    // El dinero de una venta que no pudo ser. BACK: vuelve; SELLER: lo devuelve el productor en su PayPal; DONE: ya volvió; UNKNOWN: su cuenta no
    // nos deja comprobarlo.
    let refund = t?.problem === 'LICENSE_UNREACHABLE' ? 'UNKNOWN' : null;
    if (order.refund_state === 'DONE') refund = 'DONE';
    else if (order.refund_state) refund = providers.of(order.provider).refund ? 'BACK' : 'SELLER';
    return {
      ...(refund && { refund }),
      ...(t && { tax: { name: t.tax_name, country: t.country, rateBps: t.rate_bps, taxMinor: t.tax_minor } }),
      ...(paying && payKey && { pay: { publishableKey: payKey } }),
      ...(mismatch && { countryMismatch: true }),
    };
  }
  function orderDto(order, files, live) {
    const l = license(order);
    return {
      orderId: order.order_id, status: order.status, delivered: Boolean(order.delivered_at), available: live,
      beatId: order.beat_id, beatName: order.beat_name, bpm: l.beat?.bpm ?? null, key: l.beat?.key ?? null,
      tier: order.tier, licenseName: l.name,
      amountMinor: order.amount_minor, currency: order.currency,
      seller: { handle: l.sellerHandle ?? null, name: l.sellerName ?? null }, buyerName: order.buyer_legal_name,
      createdAt: new Date(order.created_at).toISOString(), paidAt: order.paid_at ? new Date(order.paid_at).toISOString() : null,
      claimed: order.copy_beat_id !== null,
      license: {
        files: l.files, limits: l.limits, term: l.term, highlights: l.highlights,
        priorLicenses: l.priorLicenses ?? null, samples: l.samples === true,
      },
      terms: { version: order.terms_version, sha256: order.terms_sha256, text: order.terms_text },
      files: live ? files.filter((f) => f.key).map(({ row, parts }) => ({ slot: row.slotKey, role: row.role, filename: row.filename, mime: row.mime,
        plainSize: parts.reduce((n, p) => n + Number(p.plain_size), 0) })) : [],
      // Pagado en PayPal, que aún lo está revisando: ni cobrado ni rechazado.
      ...(order.status === 'PENDING' && ['REVIEW', 'MISMATCH'].includes(order.capture_state) && { review: true }),
    };
  }
  // POST /store/v1/public/orders/open {token} → el pedido en cualquier estado; `files` solo si está pagado y entregado.
  async function open({ token, originKey } = {}) {
    take('open', originKey);
    const order = await linked(token, originKey);
    const files = order.delivered_at ? await orderFiles(pool, order.order_id) : [];
    return { order: { ...orderDto(order, files, await available(order)), ...await extrasOf(order) } };
  }
  // El pedido que se paga en su propia página: el enlace basta, y cada pedido tiene su cupo. → su id
  async function orderToPay({ token, originKey, limit }) {
    const order = await linked(token, originKey);
    take(limit, order.order_id);
    return order.order_id;
  }
  // POST /store/v1/public/orders/access {token, slots: [slotKey]} → { items: [{ slot, access | null }] }: el mismo DTO de acceso que recibe
  // un dueño (media.toAccessDto), con la clave del archivo. Un slot que el pedido no tiene → null: no hay forma de pedir otro archivo.
  // Cada entrega queda registrada con hora, IP y navegador.
  async function access({ token, slots, originKey, ip = null, ua = null } = {}) {
    if (!Array.isArray(slots) || slots.length < 1 || slots.length > 16 || !slots.every((s) => typeof s === 'string' && SLOT_RE.test(s))) {
      throw inputInvalid('SLOTS', { max: 16 });
    }
    const order = await linked(token, originKey);
    if (!(await available(order))) throw unavailable(order, 'download');
    take('access', order.order_id, slots.length);
    const files = await orderFiles(pool, order.order_id);
    const items = slots.map((slot) => {
      const f = files.find((x) => x.row.slotKey === slot && x.key);
      if (!f) return { slot, access: null };
      const rawKey = fileKeys.unwrapKeyRow(f.key, { userId: orderHolder(order.order_id) });
      try {
        return { slot, access: media.toAccessDto({
          fileId: `order-${order.order_id}-${slot.replace(':', '_')}`, beatId: order.beat_id, role: f.row.role,
          slotKey: slot, revision: f.row.revision, filename: f.row.filename, mime: f.row.mime,
          parts: f.parts.map((p) => ({ ...p, sha256: p.verified_sha256 ?? p.declared_sha256 })), key: f.key,
        }, { rawKey, cacheKey: `order:${f.key.keyId}:${f.row.revision}` }) };
      } finally { rawKey.fill(0); }
    });
    const served = items.filter((i) => i.access).map((i) => i.slot);
    if (served.length) await recordEvent(pool, order.order_id, 'FILE_ACCESS', { ip, ua, detail: { slots: served } });
    return { items };
  }
  // La «puerta» de un pedido para arrendar un bot de solo lectura (visitor-direct): solo un pedido pagado y entregado.
  async function visitorDoor({ token, originKey } = {}) {
    const order = await linked(token, originKey);
    if (!(await available(order))) throw notFound('order');
    return `door-${order.order_id}`;
  }

  return Object.freeze({ orderByToken, paused, available, open, orderToPay, access, visitorDoor });
}

module.exports = { unavailable, createOrderLink };
