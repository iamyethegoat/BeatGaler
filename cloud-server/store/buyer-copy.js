'use strict';
// La copia del comprador con cuenta: un beat suyo con los archivos del pedido y retención PURCHASED, que no cuenta contra el límite de copias
// del plan. Un reembolso o una disputa perdida le quita los archivos de pago (WAV, stems, proyecto); el MP3 y la portada se quedan, como en
// una copia guardada.

const { notFound } = require('../catalog/cursor');
const fileKeysMod = require('../catalog/file-keys');
const { freeName, installFilesInTx } = require('../catalog/saved-copies');
const { nativeBeatDocument, beatRowsFromDoc, insertBeatDoc, refreshBeatTagFacets } = require('../catalog/beat-projection');
const { prependRank } = require('../catalog/operations');
const { conflict } = require('./inputs');
const { orderById, orderFiles } = require('./order-files');
const { unavailable } = require('./order-link');
const { orderHolder, recordEvent } = require('./order-record');

const FREE_SLOTS = new Set(['MASTER', 'ARTWORK']); // lo que también da una copia guardada: un reembolso no lo retira

// link: createOrderLink(…).
function createBuyerCopy({ store, fileKeys, link }) {
  const { pool, libraryTx, randomUUID } = store.parts;
  const { orderByToken, available } = link;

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
    const wrapped = files.map((f) => ({
      keyId: f.key.keyId,
      ...fileKeys.rewrapForHolder({ key: f.key, ownerId: orderHolder(orderId), holderUserId: userId, reason: 'PURCHASED' }),
    }));
    const meta = JSON.parse(order.beat_meta_json);

    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, publish }) => {
      const o = await orderById(client, orderId, 'FOR UPDATE');
      if (!o || (o.buyer_user_id !== null && o.buyer_user_id !== uid)) throw notFound('order');
      if (o.copy_beat_id) return { beatId: o.copy_beat_id, replay: true };
      if (o.status !== 'PAID') throw unavailable(o, 'claim');
      const gen = ctx.generation_id;
      // Los mensajes del pedido siguen ahí: mismo candado que la purga, y ninguno marcado para borrar.
      await client.query(`SELECT catalog_lock_message(chat_id, message_id)
        FROM (SELECT DISTINCT chat_id, message_id FROM store_order_parts WHERE order_id = $1) m ORDER BY chat_id, message_id`, [orderId]);
      const gone = await client.query(`SELECT 1 FROM store_order_parts p
        JOIN catalog_media_objects mo ON mo.provider = 'telegram' AND mo.chat_id = p.chat_id AND mo.message_id = p.message_id
        WHERE p.order_id = $1 AND mo.status IN ('DELETING', 'DELETED') LIMIT 1`, [orderId]);
      if (gone.rowCount) throw conflict('SOURCE_CHANGED', 'the files of this order are no longer available');

      const saved = (await client.query(`SELECT beat_id FROM catalog_beat_copies
        WHERE user_id = $1 AND generation_id = $2 AND source_owner_id = $3 AND source_beat_id = $4 AND state = 'ACTIVE'`,
        [uid, gen, o.seller_user_id, o.beat_id])).rows[0];
      const copyId = randomUUID();
      let beatId; let add = files.map((f, i) => ({ ...f, wrapped: wrapped[i] }));
      if (saved) {
        // Ya tenía guardado este beat: la misma copia recibe lo que le falta y pasa a ser comprada.
        beatId = saved.beat_id;
        const have = new Set((await client.query(
          'SELECT slot_key FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3',
          [uid, gen, beatId],
        )).rows.map((r) => r.slot_key));
        add = add.filter((f) => !have.has(f.row.slotKey));
        await client.query(
          'UPDATE catalog_beat_copies SET purchase_order_id = $4 WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3',
          [uid, gen, beatId, orderId],
        );
      } else {
        beatId = `b-${randomUUID()}`;
        const rows = beatRowsFromDoc(nativeBeatDocument(beatId, { ...meta, name: await freeName(client, uid, gen, meta.name) }));
        await insertBeatDoc(client, [uid, gen, beatId], rows, {
          manualRank: await prependRank(client, uid, gen),
          hasArtwork: add.some((f) => f.row.slotKey === 'ARTWORK'),
        });
      }
      const slots = add.map((f) => f.row.slotKey);
      const fileIds = await installFilesInTx(client, { uid, gen, beatId, copyId, files: add, wrapped: add.map((f) => f.wrapped), reason: 'PURCHASED' });
      for (const [i, slot] of slots.entries()) {
        await client.query('UPDATE store_order_files SET copy_file_id = $3 WHERE order_id = $1 AND slot_key = $2', [orderId, slot, fileIds[i]]);
      }
      let version = '1';
      if (saved) {
        version = (await client.query(`UPDATE catalog_beats
          SET version = version + 1, updated_at = now()${slots.includes('ARTWORK') ? ', has_artwork = true' : ''}
          WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`, [uid, gen, beatId])).rows[0].version;
      } else {
        // PURCHASE como procedencia: el «id de puerta» nombra el pedido (no existe ninguna puerta; la compra no pasa por doors.js).
        await client.query(`INSERT INTO catalog_beat_copies(user_id, generation_id, beat_id, source_owner_id, source_beat_id, source_version,
            via_kind, via_door_id, purchase_order_id)
          VALUES ($1, $2, $3, $4, $5, $6::bigint, 'PURCHASE', $7, $8)`,
        [uid, gen, beatId, o.seller_user_id, o.beat_id, o.source_version, `door-${orderId}`, orderId]);
      }
      const { revision } = await publish({ counters: { active: saved ? 0 : 1 } });
      await publish({ events: [{ kind: 'BEAT_PATCHED', beatId, version, payload: { kind: 'PURCHASE', slots } }] });
      if (!saved) await refreshBeatTagFacets(client, uid, gen, [beatId], [], revision);
      await client.query('UPDATE store_orders SET copy_beat_id = $2, buyer_user_id = $3 WHERE order_id = $1', [orderId, beatId, uid]);
      await recordEvent(client, orderId, 'CLAIMED', { detail: { slots } });
      return { beatId, slots, replay: false };
    });
  }

  // La copia del comprador pierde los archivos de pago que le dio este pedido. Corre en la biblioteca del comprador con su era y época
  // vigentes (no hay cliente que las traiga); si la biblioteca no admite cambios ahora, lanza y el evento se reintenta.
  async function retireCopyFiles(orderId) {
    const order = await orderById(pool, orderId);
    const paid = (await pool.query('SELECT slot_key, copy_file_id FROM store_order_files WHERE order_id = $1 AND copy_file_id IS NOT NULL', [orderId])).rows
      .filter((f) => !FREE_SLOTS.has(f.slot_key));
    if (!order || !order.copy_beat_id || !order.buyer_user_id || !paid.length) return;
    const lib = (await pool.query(
      'SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1',
      [order.buyer_user_id],
    )).rows[0];
    const forget = (queryable) => queryable.query('UPDATE store_order_files SET copy_file_id = NULL WHERE order_id = $1', [orderId]);
    if (!lib) { await forget(pool); return; } // la cuenta del comprador ya no tiene biblioteca: no queda nada que retirar
    const ids = paid.map((f) => f.copy_file_id);
    await libraryTx.mutate(order.buyer_user_id, { era: lib.era, epoch: lib.epoch }, async ({ client, uid, ctx, publish }) => {
      const gen = ctx.generation_id;
      const removed = await client.query(`DELETE FROM catalog_current_files
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND file_id = ANY($4::text[])`, [uid, gen, order.copy_beat_id, ids]);
      await client.query(`UPDATE catalog_file_versions SET status = 'RETIRED', retained_until = now()
        WHERE user_id = $1 AND generation_id = $2 AND file_id = ANY($3::text[]) AND status = 'VERIFIED'`, [uid, gen, ids]);
      await fileKeysMod.releaseHolds(client, { holderUserId: uid, generationId: gen, fileIds: ids });
      if (removed.rowCount) {
        const version = (await client.query(`UPDATE catalog_beats SET version = version + 1, updated_at = now()
          WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
          [uid, gen, order.copy_beat_id])).rows[0]?.version;
        await publish({ counters: { active: 0 } });
        if (version) {
          const payload = { kind: 'PURCHASE_REVOKED', slots: paid.map((f) => f.slot_key) };
          await publish({ events: [{ kind: 'BEAT_PATCHED', beatId: order.copy_beat_id, version, payload }] });
        }
      }
      await forget(client);
    });
  }

  return Object.freeze({ claim, retireCopyFiles });
}

module.exports = { createBuyerCopy };
