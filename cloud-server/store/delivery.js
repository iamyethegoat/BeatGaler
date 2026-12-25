'use strict';
// Entrega de una compra (CONTRATO §5). Un pedido pagado recibe SUS archivos, congelados: las mismas referencias a los mensajes de
// Telegram del vendedor (ningún byte se copia ni pasa por el Cloud) y su propia retención de clave (catalog_key_holds, titular
// `order:<id>`, motivo PURCHASED). Desde ahí, y nunca desde la biblioteca del vendedor, se sirven:
//  - el enlace personal del pedido (order-link.js; /o/<token>): quien lo tiene descarga los archivos de su licencia, ni uno más (solo existen esos);
//  - la copia del comprador con cuenta (buyer-copy.js): un beat suyo con esos archivos y retención PURCHASED, que no cuenta contra el límite de
//    copias del plan. Si ya tenía guardado ese beat, la misma copia recibe los archivos que le faltaban.
// Por eso el comprador conserva sus archivos aunque el vendedor mande el beat a la papelera, lo purgue (purge.crossUserLiveRefs deja KEPT
// los mensajes que lee un pedido vivo) o borre su cuenta (ninguna tabla de pedidos cuelga de él).
// Reembolso o disputa perdida (revoke): el pedido se cierra, sus retenciones se liberan (el enlace deja de servir) y la copia pierde los
// archivos de pago (WAV, stems, proyecto); el MP3 y la portada se quedan, como en una copia guardada. Disputa abierta: el enlace y el
// claim se pausan; lo ya entregado no se toca hasta que se resuelva.
// Sin esperas externas dentro de una transacción; la clave se envuelve fuera de ella (solo CPU).

const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError } = require('../catalog/cursor');
const { sharedTx } = require('../catalog/library-tx');
const media = require('../catalog/media');
const fileKeysMod = require('../catalog/file-keys');
const { SOURCE_PARTS_SQL, lockSourceInTx } = require('../catalog/saved-copies');
const licenses = require('./licenses');
const { recordError } = require('../error-log');
const { createBuyerCopy } = require('./buyer-copy');
const { HOLD_GENERATION, ORDER_COLUMNS, orderById } = require('./order-files');
const { createOrderLink } = require('./order-link');
const { orderHolder, orderPath, recordEvent } = require('./order-record');

const MAIL_RETRY_MS = 60 * 60_000;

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
  const { pool, libraryTx, tokens, providers, webOrigin, now } = store.parts;
  const link = createOrderLink({ store, fileKeys });
  const copy = createBuyerCopy({ store, fileKeys, link });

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
        const beat = (await client.query(`SELECT version::text AS version, legacy_json, state FROM catalog_beats
          WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [uid, gen, order.beat_id])).rows[0];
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
    const wrapped = rows.map((row) => ({
      keyId: row.key.keyId,
      ...fileKeys.rewrapForHolder({ key: row.key, ownerId: seller, holderUserId: orderHolder(orderId), reason: 'PURCHASED' }),
    }));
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
      WHERE b.user_id = $1 AND b.generation_id = $2 AND l.active_generation_id = $2 AND b.beat_id = $3 AND b.version = $4
        AND b.state = 'ACTIVE' FOR SHARE OF b`,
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
      await client.query(`INSERT INTO store_order_files(order_id, slot_key, role, filename, mime, revision, size_bytes,
          declared_sha256, verified_sha256, key_id, scheme, plain_sha256)
        VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8, $9, $10, $11, $12)`,
      [orderId, row.slotKey, row.role, row.filename, row.mime, row.revision, first.file_size,
        first.file_declared, first.file_verified, row.key.keyId, row.key.scheme, row.key.plainSha256]);
      for (const p of parts) {
        await client.query(`INSERT INTO store_order_parts(order_id, slot_key, part_index, size_bytes, plain_size,
            declared_sha256, verified_sha256, verification_level, checksum_sha256,
            chat_id, message_id, document_id, sender_id, topic_id)
          VALUES ($1, $2, $3, $4::bigint, $5::bigint, $6, $7, $8, $9, $10, $11::bigint, $12, $13, $14::bigint)`,
        [orderId, row.slotKey, p.part_index, p.size_bytes, p.plain_size, p.declared_sha256, p.verified_sha256, p.verification_level, p.checksum_sha256,
          p.chat_id, p.message_id, p.document_id, p.sender_id, p.topic_id]);
      }
    }
    await fileKeysMod.insertHolds(client, { holderUserId: orderHolder(orderId), generationId: HOLD_GENERATION, reason: 'PURCHASED',
      holds: files.map(({ row }, i) => ({
        fileId: row.slotKey, keyId: wrapped[i].keyId, wrappedKey: wrapped[i].wrappedKey, kekVersion: wrapped[i].kekVersion,
      })) });
    await client.query(
      'UPDATE store_orders SET source_version = $2::bigint, beat_meta_json = $3 WHERE order_id = $1',
      [orderId, version, JSON.stringify(meta)],
    );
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
        const alive = new Set((await client.query(
          'SELECT id FROM users WHERE id = ANY($1::text[])',
          [[seller, o.buyer_user_id].filter(Boolean)],
        )).rows.map((r) => r.id));
        const subject = { orderId, beatId: o.beat_id, name: o.beat_name, tier: o.tier, amountMinor: o.amount_minor };
        const buyer = o.buyer_user_id && alive.has(o.buyer_user_id) ? o.buyer_user_id : null;
        if (alive.has(seller)) {
          await inbox.notify(client, { userId: seller, kind: 'SALE', actorUserId: buyer, refId: orderId,
            subject: { ...subject, buyerName: o.buyer_legal_name } });
        }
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

  // ---------- retirar (reembolso, disputa perdida, segunda exclusiva, cobro que PayPal rechazó) ----------
  // Cierra el pedido (closeInTx) y retira de la copia del comprador lo que le dio. Idempotente. → true si lo cerró ahora
  async function revoke(orderId, status, reason) {
    const closed = await sharedTx(pool, 'store', (client) => closeInTx(client, orderId, status, { reason }));
    await copy.retireCopyFiles(orderId);
    return closed;
  }
  // Una venta que no pudo ser y cuyo dinero solo puede devolver el productor (providers.js, `refund` null). Se le dice en su Inbox, en la
  // transacción que lo anota.
  async function askRefund(client, order) {
    if (!inbox || providers.of(order.provider).refund || !(await client.query('SELECT 1 FROM users WHERE id = $1', [order.seller_user_id])).rowCount) return;
    await inbox.notify(client, { userId: order.seller_user_id, kind: 'SALE', refId: order.order_id,
      subject: { orderId: order.order_id, beatId: order.beat_id, name: order.beat_name, tier: order.tier,
        amountMinor: order.amount_minor, buyerName: order.buyer_legal_name, refund: true } });
  }

  const { paused, open, orderToPay, access, visitorDoor } = link;
  const { claim, retireCopyFiles } = copy;
  return Object.freeze({
    readSource, freeze, deliver, retryMails, paused, open, orderToPay, access, visitorDoor, claim, revoke, askRefund, retireCopyFiles, orderById,
  });
}

module.exports = { DeliveryError, closeInTx, createDelivery };
