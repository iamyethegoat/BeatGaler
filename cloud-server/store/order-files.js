'use strict';
// Leer un pedido y sus archivos congelados: las referencias a los mensajes de Telegram y su propia retención de clave (catalog_key_holds,
// titular `order:<id>`, motivo PURCHASED).

const { orderHolder } = require('./order-record');

const HOLD_GENERATION = 'order'; // las retenciones de un pedido no viven en ninguna generación de biblioteca
const ORDER_COLUMNS = `order_id::text AS order_id, seller_user_id, seller_account_id, beat_id, beat_name, tier, files,
  buyer_user_id, buyer_email_enc, buyer_legal_name, buyer_country,
  amount_minor, fee_minor, currency, status, provider, capture_state, provider_session_id, provider_payment_id,
  terms_version, terms_sha256, terms_text, license_json, token_kek_version, refund_state, delivered_at,
  source_version::text AS source_version, beat_meta_json, copy_beat_id, mail_sent_at, created_at, paid_at, closed_at`;
const FILES_SQL = `SELECT f.slot_key, f.role, f.filename, f.mime, f.revision::text AS revision, f.size_bytes::text AS file_size,
    f.declared_sha256 AS file_declared,
    f.verified_sha256 AS file_verified, f.key_id::text AS key_id, f.scheme, f.plain_sha256, f.copy_file_id, h.wrapped_key, h.kek_version, h.state AS hold_state
  FROM store_order_files f LEFT JOIN catalog_key_holds h
    ON h.holder_user_id = $2 AND h.holder_generation_id = '${HOLD_GENERATION}' AND h.holder_file_id = f.slot_key
  WHERE f.order_id = $1 ORDER BY f.slot_key`;
const PARTS_SQL = `SELECT slot_key, part_index, size_bytes::text AS size_bytes, plain_size::text AS plain_size,
    declared_sha256, verified_sha256, verification_level, checksum_sha256,
    chat_id, message_id::text AS message_id, document_id, sender_id, topic_id::text AS topic_id
  FROM store_order_parts WHERE order_id = $1 ORDER BY slot_key, part_index`;

const orderById = async (queryable, orderId, lock = '') => (
  await queryable.query(`SELECT ${ORDER_COLUMNS} FROM store_orders WHERE order_id = $1 ${lock}`, [orderId])
).rows[0] || null;

// Los archivos congelados de un pedido con sus partes y su retención. → [{ row, parts, key | null }]
async function orderFiles(queryable, orderId) {
  const files = (await queryable.query(FILES_SQL, [orderId, orderHolder(orderId)])).rows;
  const parts = (await queryable.query(PARTS_SQL, [orderId])).rows;
  return files.map((f) => ({
    row: { slotKey: f.slot_key, role: f.role, filename: f.filename, mime: f.mime, revision: f.revision, copyFileId: f.copy_file_id },
    parts: parts.filter((p) => p.slot_key === f.slot_key)
      .map((p) => ({ ...p, file_size: f.file_size, file_declared: f.file_declared, file_verified: f.file_verified })),
    key: f.hold_state === 'ACTIVE' ? { keyId: f.key_id, scheme: f.scheme, plainSha256: f.plain_sha256, wrappedKey: f.wrapped_key, kekVersion: f.kek_version,
      holder: { userId: orderHolder(orderId), reason: 'PURCHASED' } } : null,
  }));
}

module.exports = { HOLD_GENERATION, ORDER_COLUMNS, orderById, orderFiles };
