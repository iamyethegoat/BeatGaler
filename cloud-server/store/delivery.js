'use strict';
// Ola 7 · entrega de una compra (CONTRATO §5). Un pedido pagado recibe SUS archivos, congelados: las mismas referencias a los mensajes de
// Telegram del vendedor (ningún byte se copia ni pasa por el Cloud) y su propia retención de clave (catalog_key_holds, titular
// `order:<id>`, motivo PURCHASED). Desde ahí, y nunca desde la biblioteca del vendedor, se sirven:
//  - el enlace personal del pedido (/o/<token>): quien lo tiene descarga los archivos de su licencia, ni uno más (solo existen esos);
//  - la copia del comprador con cuenta (claim): un beat suyo con esos archivos y retención PURCHASED, que no cuenta contra el límite de
//    copias del plan. Si ya tenía guardado ese beat, la misma copia recibe los archivos que le faltaban.
// Por eso el comprador conserva sus archivos aunque el vendedor mande el beat a la papelera, lo purgue (purge.crossUserLiveRefs deja KEPT
// los mensajes que lee un pedido vivo) o borre su cuenta (ninguna tabla de pedidos cuelga de él).
// Reembolso o disputa perdida (revoke): el pedido se cierra, sus retenciones se liberan (el enlace deja de servir) y la copia pierde los
// archivos de pago (WAV, stems, proyecto); el MP3 y la portada se quedan, como en una copia guardada. Disputa abierta: el enlace y el
// claim se pausan; lo ya entregado no se toca hasta que se resuelva.
// Sin esperas externas dentro de una transacción; la clave se envuelve fuera de ella (solo CPU).

const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const { sharedTx } = require('../catalog/library-tx');
const media = require('../catalog/media');
const fileKeysMod = require('../catalog/file-keys');
const { SOURCE_PARTS_SQL, freeName, lockSourceInTx, installFilesInTx } = require('../catalog/saved-copies');
const { nativeBeatDocument, beatRowsFromDoc, insertBeatDoc, refreshBeatTagFacets } = require('../catalog/beat-projection');
const { prependRank } = require('../catalog/operations');
const licenses = require('./licenses');
const { recordError } = require('../error-log');
const { conflict } = require('./inputs');
const { TOKEN_RE, orderHolder, orderPath, recordEvent } = require('./order-record');

const MAIL_RETRY_MS = 60 * 60_000;
const HOLD_GENERATION = 'order'; // las retenciones de un pedido no viven en ninguna generación de biblioteca
const FREE_SLOTS = new Set(['MASTER', 'ARTWORK']); // lo que también da una copia guardada: un reembolso no lo retira
const SLOT_RE = /^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$/;
const ORDER_COLUMNS = `order_id::text AS order_id, seller_user_id, seller_account_id, beat_id, beat_name, tier, files, buyer_user_id, buyer_email_enc, buyer_legal_name, buyer_country,
  amount_minor, fee_minor, currency, status, provider, capture_state, provider_session_id, provider_payment_id, terms_version, terms_sha256, terms_text, license_json, token_kek_version, refund_state, delivered_at,
  source_version::text AS source_version, beat_meta_json, copy_beat_id, mail_sent_at, created_at, paid_at, closed_at`;
const FILES_SQL = `SELECT f.slot_key, f.role, f.filename, f.mime, f.revision::text AS revision, f.size_bytes::text AS file_size, f.declared_sha256 AS file_declared,
    f.verified_sha256 AS file_verified, f.key_id::text AS key_id, f.scheme, f.plain_sha256, f.copy_file_id, h.wrapped_key, h.kek_version, h.state AS hold_state
  FROM store_order_files f LEFT JOIN catalog_key_holds h ON h.holder_user_id = $2 AND h.holder_generation_id = '${HOLD_GENERATION}' AND h.holder_file_id = f.slot_key
  WHERE f.order_id = $1 ORDER BY f.slot_key`;
const PARTS_SQL = `SELECT slot_key, part_index, size_bytes::text AS size_bytes, plain_size::text AS plain_size, declared_sha256, verified_sha256, verification_level, checksum_sha256,
    chat_id, message_id::text AS message_id, document_id, sender_id, topic_id::text AS topic_id
  FROM store_order_parts WHERE order_id = $1 ORDER BY slot_key, part_index`;

class DeliveryError extends Error {
  constructor(code) { super(`order delivery failed (${code})`); this.name = 'DeliveryError'; this.code = code; }
}

// Cierra un pedido en la transacción del llamador: suelta sus retenciones y su exclusiva, que vuelve a venderse. status: REFUNDED | REVOKED;
// EXPIRED solo si nunca se cobró. → true si lo cerró ahora
async function closeInTx(client, orderId, status, detail) {
  const was = (await client.query('SELECT status FROM store_orders WHERE order_id = $1 FOR UPDATE', [orderId])).rows[0]?.status;
  if (!was || ['REFUNDED', 'REVOKED', 'EXPIRED'].includes(was) || (status === 'EXPIRED' && was !== 'PENDING')) return false;
  await client.query('UPDATE store_orders SET status = $2, closed_at = now() WHERE order_id = $1', [orderId, status]);
  const slots = (await client.query('SELECT slot_key FROM store_order_files WHERE order_id = $1', [orderId])).rows.map((r) => r.slot_key);
  if (slots.length) await fileKeysMod.releaseHolds(client, { holderUserId: orderHolder(orderId), generationId: HOLD_GENERATION, fileIds: slots });
  await client.query('DELETE FROM store_exclusive_holds WHERE order_id = $1', [orderId]);
  await recordEvent(client, orderId, status, { detail });
  return true;
}

// store: createStore(...). fileKeys: file-keys.createFileKeys. inbox: el de /social/v1 o null. sendMail: el notificador de correo o null.
function createDelivery({ store, fileKeys, inbox = null, sendMail = null } = {}) {
  if (!store || !store.parts) throw new Error('createDelivery requires the store');
  if (!fileKeys || typeof fileKeys.rewrapForHolder !== 'function') throw new Error('createDelivery requires the file keys');
  const { pool, libraryTx, tokens, lim, take, providers, webOrigin, now, randomUUID } = store.parts;

  const orderById = async (queryable, orderId, lock = '') => (await queryable.query(`SELECT ${ORDER_COLUMNS} FROM store_orders WHERE order_id = $1 ${lock}`, [orderId])).rows[0] || null;
  // El pedido de un enlace. Token mal formado o desconocido → null (el llamador responde 404 y cuenta el fallo del origen).
  async function orderByToken(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    return (await pool.query(`SELECT ${ORDER_COLUMNS} FROM store_orders WHERE token_hash = $1`, [tokens.hashOf(token)])).rows[0] || null;
  }
  // Los archivos congelados de un pedido con sus partes y su retención. → [{ row, parts, key | null }]
  async function orderFiles(queryable, orderId) {
    const files = (await queryable.query(FILES_SQL, [orderId, orderHolder(orderId)])).rows;
    const parts = (await queryable.query(PARTS_SQL, [orderId])).rows;
    return files.map((f) => ({
      row: { slotKey: f.slot_key, role: f.role, filename: f.filename, mime: f.mime, revision: f.revision, copyFileId: f.copy_file_id },
      parts: parts.filter((p) => p.slot_key === f.slot_key).map((p) => ({ ...p, file_size: f.file_size, file_declared: f.file_declared, file_verified: f.file_verified })),
      key: f.hold_state === 'ACTIVE' ? { keyId: f.key_id, scheme: f.scheme, plainSha256: f.plain_sha256, wrappedKey: f.wrapped_key, kekVersion: f.kek_version,
        holder: { userId: orderHolder(orderId), reason: 'PURCHASED' } } : null,
    }));
  }

  // ---------- congelar y entregar ----------
  // Los archivos de la licencia, leídos de la biblioteca del vendedor y con su clave envuelta para este pedido: lo que `freeze` guarda. Si
  // el beat ya no se puede leer o le falta un archivo de la licencia → DeliveryError.
  async function readSource(order) {
    const orderId = order.order_id;
    const seller = order.seller_user_id;
    let source;
    try {
      source = await libraryTx.read(seller, async ({ client, uid, ctx }) => {
        const gen = ctx.active_generation_id;
        const beat = (await client.query('SELECT version::text AS version, legacy_json, state FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3', [uid, gen, order.beat_id])).rows[0];
        if (!beat || beat.state !== 'ACTIVE') return null;
        const slots = (await client.query(`SELECT cf.slot_key, fv.role FROM catalog_current_files cf
          JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
          WHERE cf.user_id = $1 AND cf.generation_id = $2 AND cf.beat_id = $3 ORDER BY cf.slot_key`, [uid, gen, order.beat_id])).rows;
        // Solo los archivos de la licencia: lo demás ni se lee.
        const wanted = slots.filter((s) => order.files.includes(licenses.fileClassOf({ slotKey: s.slot_key, role: s.role })));
        const rows = [];
        for (const s of wanted) rows.push(await media.loadAccessRow(client, { ownerId: uid, beatId: order.beat_id, slotKey: s.slot_key }));
        const parts = (await client.query(SOURCE_PARTS_SQL, [uid, gen, rows.filter(Boolean).map((r) => r.fileId)])).rows;
        return { gen, beat, rows, parts };
      });
    } catch (error) {
      if (!(error instanceof CatalogAuthorityError) || (error.status !== 404 && error.status !== 409)) throw error;
      source = null;
    }
    if (!source) throw new DeliveryError('SOURCE_UNAVAILABLE');
    // La portada es opcional; un archivo de la licencia roto o ausente detiene la entrega.
    const rows = source.rows.filter((r) => r && !(r.slotKey === 'ARTWORK' && r.problem));
    if (source.rows.some((r) => !r) || rows.some((r) => r.problem)) throw new DeliveryError('SOURCE_FILE_PROBLEM');
    const have = new Set(rows.map((r) => licenses.fileClassOf({ slotKey: r.slotKey, role: r.role })));
    if (order.files.some((c) => !have.has(c))) throw new DeliveryError('SOURCE_FILES_MISSING');
    const files = rows.map((row) => ({ row, parts: source.parts.filter((p) => p.file_id === row.fileId) }));
    const wrapped = rows.map((row) => ({ keyId: row.key.keyId, ...fileKeys.rewrapForHolder({ key: row.key, ownerId: seller, holderUserId: orderHolder(orderId), reason: 'PURCHASED' }) }));
    let doc = {};
    try { doc = JSON.parse(source.beat.legacy_json) || {}; } catch { /* sin documento */ }
    const meta = { name: order.beat_name, bpm: doc.bpm ?? '', key: doc.key ?? '', tags: Array.isArray(doc.tags) ? doc.tags : [] };
    return { gen: source.gen, version: source.beat.version, files, wrapped, meta };
  }
  // En la transacción del llamador, con el pedido bloqueado y sin congelar (source_version NULL): guarda sus archivos y retiene sus
  // claves. Desde aquí la entrega ya no depende del vendedor. Cambió algo desde readSource → DeliveryError('SOURCE_CHANGED').
  async function freeze(client, order, { gen, version, files, wrapped, meta }) {
    const orderId = order.order_id;
    const seller = order.seller_user_id;
    const current = await client.query(`SELECT 1 FROM catalog_beats b JOIN catalog_libraries l ON l.user_id = b.user_id
      WHERE b.user_id = $1 AND b.generation_id = $2 AND l.active_generation_id = $2 AND b.beat_id = $3 AND b.version = $4 AND b.state = 'ACTIVE' FOR SHARE OF b`,
    [seller, gen, order.beat_id, version]);
    if (!current.rowCount) throw new DeliveryError('SOURCE_CHANGED');
    try {
      await lockSourceInTx(client, { ownerId: seller, files, keyIds: wrapped.map((w) => w.keyId) });
    } catch (error) {
      if (error instanceof CatalogQueryError && error.code === 'SOURCE_CHANGED') throw new DeliveryError('SOURCE_CHANGED');
      throw error;
    }
    for (const { row, parts } of files) {
      const first = parts[0];
      await client.query(`INSERT INTO store_order_files(order_id, slot_key, role, filename, mime, revision, size_bytes, declared_sha256, verified_sha256, key_id, scheme, plain_sha256)
        VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8, $9, $10, $11, $12)`,
      [orderId, row.slotKey, row.role, row.filename, row.mime, row.revision, first.file_size, first.file_declared, first.file_verified, row.key.keyId, row.key.scheme, row.key.plainSha256]);
      for (const p of parts) {
        await client.query(`INSERT INTO store_order_parts(order_id, slot_key, part_index, size_bytes, plain_size, declared_sha256, verified_sha256, verification_level, checksum_sha256,
            chat_id, message_id, document_id, sender_id, topic_id) VALUES ($1, $2, $3, $4::bigint, $5::bigint, $6, $7, $8, $9, $10, $11::bigint, $12, $13, $14::bigint)`,
        [orderId, row.slotKey, p.part_index, p.size_bytes, p.plain_size, p.declared_sha256, p.verified_sha256, p.verification_level, p.checksum_sha256,
          p.chat_id, p.message_id, p.document_id, p.sender_id, p.topic_id]);
      }
    }
    await fileKeysMod.insertHolds(client, { holderUserId: orderHolder(orderId), generationId: HOLD_GENERATION, reason: 'PURCHASED',
      holds: files.map(({ row }, i) => ({ fileId: row.slotKey, keyId: wrapped[i].keyId, wrappedKey: wrapped[i].wrappedKey, kekVersion: wrapped[i].kekVersion })) });
    await client.query('UPDATE store_orders SET source_version = $2::bigint, beat_meta_json = $3 WHERE order_id = $1', [orderId, version, JSON.stringify(meta)]);
  }
  // Tras el pago: congela los archivos (con PayPal ya lo están desde antes de cobrar) y abre el pedido. Idempotente: un pedido ya entregado
  // no cambia. Un DeliveryError deja el pedido PAID sin entregar y el evento se reintenta.
  async function deliver(orderId) {
    const order = await orderById(pool, orderId);
    if (!order || order.status !== 'PAID') return { delivered: false };
    if (order.delivered_at) { await mailOnce(order); return { delivered: false }; }
    const seller = order.seller_user_id;
    const source = order.source_version === null ? await readSource(order) : null;
    const done = await sharedTx(pool, 'store', async (client) => {
      const o = await orderById(client, orderId, 'FOR UPDATE');
      if (!o || o.status !== 'PAID' || o.delivered_at) return false;
      if (source) await freeze(client, o, source);
      await client.query('UPDATE store_orders SET delivered_at = now() WHERE order_id = $1', [orderId]);
      const slots = (await client.query('SELECT slot_key FROM store_order_files WHERE order_id = $1 ORDER BY slot_key', [orderId])).rows.map((r) => r.slot_key);
      await recordEvent(client, orderId, 'DELIVERED', { detail: { slots } });
      if (inbox) {
        // Avisos: la venta al productor y «tu compra está lista» al comprador con cuenta. Una cuenta que ya no existe no recibe nada.
        const alive = new Set((await client.query('SELECT id FROM users WHERE id = ANY($1::text[])', [[seller, o.buyer_user_id].filter(Boolean)])).rows.map((r) => r.id));
        const subject = { orderId, beatId: o.beat_id, name: o.beat_name, tier: o.tier, amountMinor: o.amount_minor };
        const buyer = o.buyer_user_id && alive.has(o.buyer_user_id) ? o.buyer_user_id : null;
        if (alive.has(seller)) await inbox.notify(client, { userId: seller, kind: 'SALE', actorUserId: buyer, refId: orderId, subject: { ...subject, buyerName: o.buyer_legal_name } });
        if (buyer) await inbox.notify(client, { userId: buyer, kind: 'PURCHASE_READY', refId: orderId, subject });
      }
      return true;
    });
    if (done) await mailOnce({ ...order, delivered_at: new Date(now()) });
    return { delivered: done };
  }

  // El correo con el enlace del pedido, una vez. Si falla, retryMails lo repite; mientras, el enlace está en la página de vuelta y en «mis compras».
  async function mailOnce(order) {
    if (!sendMail || order.mail_sent_at) return;
    const claimed = await pool.query('UPDATE store_orders SET mail_sent_at = now() WHERE order_id = $1 AND mail_sent_at IS NULL', [order.order_id]);
    if (!claimed.rowCount) return;
    try {
      const to = store.parts.emails.open(order.order_id, order.buyer_email_enc);
      const url = `${webOrigin}${orderPath(tokens.tokenFor(order.order_id, order.token_kek_version).token)}`;
      await sendMail({ kind: 'store_purchase', to, token: url, idempotency_key: `store-order-${order.order_id}` }, { signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      recordError('store', error, { event: 'PURCHASE_MAIL_FAILED', orderId: order.order_id });
      await pool.query('UPDATE store_orders SET mail_sent_at = NULL WHERE order_id = $1', [order.order_id]).catch(() => {});
    }
  }

  // Los correos que fallaron, cada hora durante 30 días. La clave de idempotencia de mailOnce es la del pedido.
  let mailsRetriedAt = -Infinity;
  async function retryMails() {
    if (!sendMail || now() - mailsRetriedAt < MAIL_RETRY_MS) return;
    mailsRetriedAt = now();
    const { rows } = await pool.query(`SELECT ${ORDER_COLUMNS} FROM store_orders WHERE status = 'PAID' AND mail_sent_at IS NULL
      AND delivered_at BETWEEN now() - interval '30 days' AND now() - interval '5 minutes' ORDER BY delivered_at LIMIT 50`);
    for (const order of rows) await mailOnce(order);
  }

  // ---------- el enlace del pedido (sin cuenta) ----------
  // Fallos 404 de un origen (enlaces que no existen) → 429 durante un rato: el enlace no se adivina a base de probar.
  const guard = (originKey) => { const ms = lim.blockedFor(originKey); if (ms) throw new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs: ms }); };
  async function linked(token, originKey) {
    if (originKey === undefined) { const o = await orderByToken(token); if (!o) throw notFound('order'); return o; } // el llamador ya cuenta los fallos de su origen
    guard(originKey);
    const order = await orderByToken(token);
    if (!order) { lim.failed(originKey); throw notFound('order'); }
    return order;
  }
  // Retirada por derechos de autor con las descargas pausadas por el operador (moderation_holds.pause_purchases), mientras siga activa.
  const paused = async (order) => (await pool.query(`SELECT 1 FROM moderation_holds WHERE target_owner_id = $1 AND target_kind = 'BEAT' AND target_id = $2 AND state = 'ACTIVE' AND pause_purchases`,
    [order.seller_user_id, order.beat_id])).rowCount > 0;
  const available = async (order) => order.status === 'PAID' && Boolean(order.delivered_at) && !(await paused(order));
  const unavailable = (order, what) => conflict('ORDER_NOT_AVAILABLE', `this order has no files to ${what} right now`, { status: order.status });
  const license = (order) => JSON.parse(order.license_json);
  // Lo que el pedido dice de su impuesto y de por qué se cerró. `pay`: falta pagarlo en su propia página, con esta clave de Stripe.
  async function extrasOf(order) {
    const t = (await pool.query('SELECT provider, state, problem, tax_name, country, rate_bps, tax_minor FROM store_order_taxes WHERE order_id = $1', [order.order_id])).rows[0];
    const paying = t && providers.of(t.provider).taxOnOrderPage && order.status === 'PENDING' && ['CARD', 'FORWARD', 'BACK'].includes(t.state);
    const payKey = paying && providers.of(t.provider).orderPageKey;
    const closed = ['EXPIRED', 'REVOKED'].includes(order.status) && !order.delivered_at;
    const mismatch = closed && (await pool.query("SELECT 1 FROM store_order_events WHERE order_id = $1 AND kind = 'COUNTRY_MISMATCH' LIMIT 1", [order.order_id])).rowCount > 0;
    // El dinero de una venta que no pudo ser. BACK: vuelve; SELLER: lo devuelve el productor en su PayPal; DONE: ya volvió; UNKNOWN: su cuenta no
    // nos deja comprobarlo.
    const refund = order.refund_state === 'DONE' ? 'DONE' : order.refund_state ? (providers.of(order.provider).refund ? 'BACK' : 'SELLER') : t?.problem === 'LICENSE_UNREACHABLE' ? 'UNKNOWN' : null;
    return { ...(refund && { refund }), ...(t && { tax: { name: t.tax_name, country: t.country, rateBps: t.rate_bps, taxMinor: t.tax_minor } }), ...(paying && payKey && { pay: { publishableKey: payKey } }), ...(mismatch && { countryMismatch: true }) };
  }
  function orderDto(order, files, live) {
    const l = license(order);
    return {
      orderId: order.order_id, status: order.status, delivered: Boolean(order.delivered_at), available: live, beatId: order.beat_id, beatName: order.beat_name, bpm: l.beat?.bpm ?? null, key: l.beat?.key ?? null, tier: order.tier, licenseName: l.name,
      amountMinor: order.amount_minor, currency: order.currency, seller: { handle: l.sellerHandle ?? null, name: l.sellerName ?? null }, buyerName: order.buyer_legal_name,
      createdAt: new Date(order.created_at).toISOString(), paidAt: order.paid_at ? new Date(order.paid_at).toISOString() : null,
      claimed: order.copy_beat_id !== null, license: { files: l.files, limits: l.limits, term: l.term, highlights: l.highlights, priorLicenses: l.priorLicenses ?? null, samples: l.samples === true },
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
    return { order: { ...orderDto(order, order.delivered_at ? await orderFiles(pool, order.order_id) : [], await available(order)), ...await extrasOf(order) } };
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
    if (!Array.isArray(slots) || slots.length < 1 || slots.length > 16 || !slots.every((s) => typeof s === 'string' && SLOT_RE.test(s))) throw inputInvalid('SLOTS', { max: 16 });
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
          fileId: `order-${order.order_id}-${slot.replace(':', '_')}`, beatId: order.beat_id, role: f.row.role, slotKey: slot, revision: f.row.revision, filename: f.row.filename, mime: f.row.mime,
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

  // ---------- la copia del comprador con cuenta ----------
  // POST /store/v1/orders/claim {token} (era/época de SU biblioteca): instala el pedido como copia comprada. Quien abre el enlace con sesión
  // se queda el pedido (si era de un invitado); un pedido de otra cuenta → 404. Repetir devuelve la misma copia.
  async function claim({ userId, era, epoch, token } = {}) {
    const order = await orderByToken(token);
    if (!order || (order.buyer_user_id !== null && order.buyer_user_id !== userId) || order.seller_user_id === userId) throw notFound('order');
    if (order.copy_beat_id && order.buyer_user_id === userId) return { beatId: order.copy_beat_id, replay: true };
    if (!(await available(order))) throw unavailable(order, 'claim');
    const orderId = order.order_id;
    const files = await orderFiles(pool, orderId);
    if (!files.length || files.some((f) => !f.key)) throw unavailable(order, 'claim');
    const wrapped = files.map((f) => ({ keyId: f.key.keyId, ...fileKeys.rewrapForHolder({ key: f.key, ownerId: orderHolder(orderId), holderUserId: userId, reason: 'PURCHASED' }) }));
    const meta = JSON.parse(order.beat_meta_json);

    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, publish }) => {
      const o = await orderById(client, orderId, 'FOR UPDATE');
      if (!o || (o.buyer_user_id !== null && o.buyer_user_id !== uid)) throw notFound('order');
      if (o.copy_beat_id) return { beatId: o.copy_beat_id, replay: true };
      if (o.status !== 'PAID') throw unavailable(o, 'claim');
      const gen = ctx.generation_id;
      // Los mensajes del pedido siguen ahí: mismo candado que la purga, y ninguno marcado para borrar.
      await client.query('SELECT catalog_lock_message(chat_id, message_id) FROM (SELECT DISTINCT chat_id, message_id FROM store_order_parts WHERE order_id = $1) m ORDER BY chat_id, message_id', [orderId]);
      const gone = await client.query(`SELECT 1 FROM store_order_parts p JOIN catalog_media_objects mo ON mo.provider = 'telegram' AND mo.chat_id = p.chat_id AND mo.message_id = p.message_id
        WHERE p.order_id = $1 AND mo.status IN ('DELETING', 'DELETED') LIMIT 1`, [orderId]);
      if (gone.rowCount) throw conflict('SOURCE_CHANGED', 'the files of this order are no longer available');

      const saved = (await client.query(`SELECT beat_id FROM catalog_beat_copies WHERE user_id = $1 AND generation_id = $2 AND source_owner_id = $3 AND source_beat_id = $4 AND state = 'ACTIVE'`,
        [uid, gen, o.seller_user_id, o.beat_id])).rows[0];
      const copyId = randomUUID();
      let beatId; let add = files.map((f, i) => ({ ...f, wrapped: wrapped[i] }));
      if (saved) {
        // Ya tenía guardado este beat: la misma copia recibe lo que le falta y pasa a ser comprada.
        beatId = saved.beat_id;
        const have = new Set((await client.query('SELECT slot_key FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3', [uid, gen, beatId])).rows.map((r) => r.slot_key));
        add = add.filter((f) => !have.has(f.row.slotKey));
        await client.query('UPDATE catalog_beat_copies SET purchase_order_id = $4 WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3', [uid, gen, beatId, orderId]);
      } else {
        beatId = `b-${randomUUID()}`;
        const rows = beatRowsFromDoc(nativeBeatDocument(beatId, { ...meta, name: await freeName(client, uid, gen, meta.name) }));
        await insertBeatDoc(client, [uid, gen, beatId], rows, { manualRank: await prependRank(client, uid, gen), hasArtwork: add.some((f) => f.row.slotKey === 'ARTWORK') });
      }
      const slots = add.map((f) => f.row.slotKey);
      const fileIds = await installFilesInTx(client, { uid, gen, beatId, copyId, files: add, wrapped: add.map((f) => f.wrapped), reason: 'PURCHASED' });
      for (const [i, slot] of slots.entries()) await client.query('UPDATE store_order_files SET copy_file_id = $3 WHERE order_id = $1 AND slot_key = $2', [orderId, slot, fileIds[i]]);
      let version = '1';
      if (saved) {
        version = (await client.query(`UPDATE catalog_beats SET version = version + 1, updated_at = now()${slots.includes('ARTWORK') ? ', has_artwork = true' : ''}
          WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`, [uid, gen, beatId])).rows[0].version;
      } else {
        // PURCHASE como procedencia: el «id de puerta» nombra el pedido (no existe ninguna puerta; la compra no pasa por doors.js).
        await client.query(`INSERT INTO catalog_beat_copies(user_id, generation_id, beat_id, source_owner_id, source_beat_id, source_version, via_kind, via_door_id, purchase_order_id)
          VALUES ($1, $2, $3, $4, $5, $6::bigint, 'PURCHASE', $7, $8)`, [uid, gen, beatId, o.seller_user_id, o.beat_id, o.source_version, `door-${orderId}`, orderId]);
      }
      const { revision } = await publish({ counters: { active: saved ? 0 : 1 } });
      await publish({ events: [{ kind: 'BEAT_PATCHED', beatId, version, payload: { kind: 'PURCHASE', slots } }] });
      if (!saved) await refreshBeatTagFacets(client, uid, gen, [beatId], [], revision);
      await client.query('UPDATE store_orders SET copy_beat_id = $2, buyer_user_id = $3 WHERE order_id = $1', [orderId, beatId, uid]);
      await recordEvent(client, orderId, 'CLAIMED', { detail: { slots } });
      return { beatId, slots, replay: false };
    });
  }

  // ---------- retirar (reembolso, disputa perdida, segunda exclusiva, cobro que PayPal rechazó) ----------
  // Cierra el pedido (closeInTx) y retira de la copia del comprador lo que le dio. Idempotente. → true si lo cerró ahora
  async function revoke(orderId, status, reason) {
    const closed = await sharedTx(pool, 'store', (client) => closeInTx(client, orderId, status, { reason }));
    await retireCopyFiles(orderId);
    return closed;
  }
  // Una venta que no pudo ser y cuyo dinero solo puede devolver el productor (providers.js, `refund` null). Se le dice en su Inbox, en la
  // transacción que lo anota.
  async function askRefund(client, order) {
    if (!inbox || providers.of(order.provider).refund || !(await client.query('SELECT 1 FROM users WHERE id = $1', [order.seller_user_id])).rowCount) return;
    await inbox.notify(client, { userId: order.seller_user_id, kind: 'SALE', refId: order.order_id,
      subject: { orderId: order.order_id, beatId: order.beat_id, name: order.beat_name, tier: order.tier, amountMinor: order.amount_minor, buyerName: order.buyer_legal_name, refund: true } });
  }
  // La copia del comprador pierde los archivos de pago que le dio este pedido. Corre en la biblioteca del comprador con su era y época
  // vigentes (no hay cliente que las traiga); si la biblioteca no admite cambios ahora, lanza y el evento se reintenta.
  async function retireCopyFiles(orderId) {
    const order = await orderById(pool, orderId);
    const paid = (await pool.query('SELECT slot_key, copy_file_id FROM store_order_files WHERE order_id = $1 AND copy_file_id IS NOT NULL', [orderId])).rows
      .filter((f) => !FREE_SLOTS.has(f.slot_key));
    if (!order || !order.copy_beat_id || !order.buyer_user_id || !paid.length) return;
    const lib = (await pool.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [order.buyer_user_id])).rows[0];
    const forget = (queryable) => queryable.query('UPDATE store_order_files SET copy_file_id = NULL WHERE order_id = $1', [orderId]);
    if (!lib) { await forget(pool); return; } // la cuenta del comprador ya no tiene biblioteca: no queda nada que retirar
    const ids = paid.map((f) => f.copy_file_id);
    await libraryTx.mutate(order.buyer_user_id, { era: lib.era, epoch: lib.epoch }, async ({ client, uid, ctx, publish }) => {
      const gen = ctx.generation_id;
      const removed = await client.query('DELETE FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND file_id = ANY($4::text[])', [uid, gen, order.copy_beat_id, ids]);
      await client.query("UPDATE catalog_file_versions SET status = 'RETIRED', retained_until = now() WHERE user_id = $1 AND generation_id = $2 AND file_id = ANY($3::text[]) AND status = 'VERIFIED'", [uid, gen, ids]);
      await fileKeysMod.releaseHolds(client, { holderUserId: uid, generationId: gen, fileIds: ids });
      if (removed.rowCount) {
        const version = (await client.query('UPDATE catalog_beats SET version = version + 1, updated_at = now() WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version',
          [uid, gen, order.copy_beat_id])).rows[0]?.version;
        await publish({ counters: { active: 0 } });
        if (version) await publish({ events: [{ kind: 'BEAT_PATCHED', beatId: order.copy_beat_id, version, payload: { kind: 'PURCHASE_REVOKED', slots: paid.map((f) => f.slot_key) } }] });
      }
      await forget(client);
    });
  }

  return Object.freeze({ readSource, freeze, deliver, retryMails, paused, open, orderToPay, access, visitorDoor, claim, revoke, askRefund, retireCopyFiles, orderById });
}

module.exports = { DeliveryError, closeInTx, createDelivery };
