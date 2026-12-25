'use strict';
// El envío de cada parte: remitente, marca de despacho, recibo del navegador y verificación del proveedor.

const { ID_RE, requireUserId, partJobId } = require('./contract');
const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { retryDeadlock, STATEMENT_TIMEOUT_MS } = require('./library-tx');
const {
  SHA_RE,
  SENDER_RE,
  DOCUMENT_ID_RE,
  UNBOUND,
  PART_MAY_HAVE_SENT_SQL,
  randomInt64String,
  OP_SQL,
  opDto,
  isCancelling,
} = require('./transfer-rows');

function createTransferSend({ pool, authority, randomBytes, libraryTx, allowWorker }) {
  const { translateError: sqlError } = libraryTx;

  // Marca de despacho: evidencia de que se intentó el envío; sin ella un cancel es CANCELED limpio.
  async function markDispatched({ userId, era, epoch, operationId, partKey } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string') throw inputInvalid('OPERATION_OR_PART');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => dispatchInTx(tx, operationId, partKey));
  }
  async function dispatchInTx({ client, uid, actorId }, operationId, partKey) {
    const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o || (o.delegated && !actorId)) throw notFound('operation');
    if (!['PREPARED', 'TRANSFERRING', 'VERIFYING'].includes(o.status))
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
    // Solo una parte con remitente fijado (ticket u operador) se despacha.
    const r = await client.query(
      `UPDATE catalog_operation_parts
        SET dispatch_state = 'DISPATCHED', dispatched_at = coalesce(dispatched_at, now()), attempts = attempts + 1
        WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 AND dispatch_state IN ('PENDING', 'DISPATCHED')
          AND sender_id <> '${UNBOUND}'
        RETURNING random_id`,
      [uid, operationId, partKey],
    );
    if (!r.rows.length) throw new CatalogQueryError('PART_STATE_CONFLICT', 409, 'part is not dispatchable', {});
    if (o.status === 'PREPARED')
      await client.query(`UPDATE catalog_transfer_operations SET status = 'TRANSFERRING' WHERE user_id = $1 AND operation_id = $2`, [
        uid,
        operationId,
      ]);
    return { operationId, partKey, randomId: r.rows[0].random_id };
  }

  // Ata la parte al bot que la va a enviar, dentro de la transacción del llamador (el ticket, con la parte ya bloqueada o no). Una parte que
  // nunca pudo llegar al proveedor cambia de remitente con un random_id nuevo; una que pudo enviarse queda fijada a su bot.
  async function bindSenderInTx(client, { uid, operationId, partKey, senderId } = {}) {
    if (typeof senderId !== 'string' || !SENDER_RE.test(senderId) || senderId === UNBOUND) throw inputInvalid('SENDER_ID');
    const p = (
      await client.query(
        `SELECT sender_id, random_id FROM catalog_operation_parts
          WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 FOR UPDATE`,
        [uid, operationId, partKey],
      )
    ).rows[0];
    if (!p) throw notFound('part');
    if (p.sender_id === senderId) return { senderId, randomId: p.random_id, changed: false };
    const sent =
      (
        await client.query(
          `SELECT 1 FROM catalog_operation_parts p
            WHERE p.user_id = $1 AND p.operation_id = $2 AND p.part_key = $3 AND ${PART_MAY_HAVE_SENT_SQL}`,
          [uid, operationId, partKey],
        )
      ).rows.length > 0;
    if (sent) throw new CatalogQueryError('PART_SENDER_PINNED', 409, 'the part may have been sent by another bot', { botId: p.sender_id });
    const randomId = randomInt64String(randomBytes);
    await client.query(
      'UPDATE catalog_operation_parts SET sender_id = $4, random_id = $5 WHERE user_id = $1 AND operation_id = $2 AND part_key = $3',
      [uid, operationId, partKey, senderId, randomId],
    );
    return { senderId, randomId, changed: true };
  }
  // Lo mismo en su propia transacción (operador: envío con MASTER).
  async function bindSender({ userId, era, epoch, operationId, partKey, senderId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string') throw inputInvalid('OPERATION_OR_PART');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (!['PREPARED', 'TRANSFERRING', 'VERIFYING'].includes(o.status))
        throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
      return { operationId, partKey, ...(await bindSenderInTx(client, { uid, operationId, partKey, senderId })) };
    });
  }

  // ---------- PUT /operations/:id/parts/:partKey/receipt (recibo candidato, no prueba) ----------
  // `collaboratorTx`: la transacción de asCollaborator (recibo del colaborador sobre su operación delegada).
  async function putReceipt({ userId, era, epoch, operationId, partKey, receipt, lease } = {}, collaboratorTx = null) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string') throw inputInvalid('OPERATION_OR_PART');
    if (!receipt || typeof receipt !== 'object') throw inputInvalid('RECEIPT');
    const messageId = receipt.messageId;
    const size = receipt.size;
    if (!Number.isSafeInteger(messageId) || messageId <= 0) throw inputInvalid('RECEIPT_MESSAGE_ID');
    if (!Number.isSafeInteger(size) || size <= 0) throw inputInvalid('RECEIPT_SIZE');
    const documentId = receipt.documentId == null ? null : String(receipt.documentId);
    if (documentId !== null && !DOCUMENT_ID_RE.test(documentId)) throw inputInvalid('RECEIPT_DOCUMENT_ID');
    // Hash calculado por el gateway sobre los bytes entregados al proveedor (nivel GATEWAY). No es verificación de bytes remotos.
    const bytesSha256 = receipt.bytesSha256 == null ? null : String(receipt.bytesSha256);
    if (bytesSha256 !== null && !SHA_RE.test(bytesSha256)) throw inputInvalid('RECEIPT_BYTES_SHA256');
    const canonical = canonicalJson({
      messageId,
      documentId,
      size,
      senderId: receipt.senderId == null ? null : String(receipt.senderId),
      chatId: receipt.chatId == null ? null : String(receipt.chatId),
      bytesSha256,
    });
    const hash = sha256Hex(canonical);
    return collaboratorTx ? persist(collaboratorTx) : libraryTx.mutate(userId, { era, epoch }, persist);
    async function persist({ client, uid, enqueue }) {
      // Fencing atómico: un worker con lease perdido/reasignado no persiste recibos; la fila del job queda bloqueada hasta el COMMIT.
      if (lease) {
        const j = (
          await client.query(`SELECT state, lease_owner, lease_generation::text AS g FROM catalog_jobs WHERE job_id = $1 FOR UPDATE`, [
            lease.jobId,
          ])
        ).rows[0];
        if (!j || j.state !== 'LEASED' || j.lease_owner !== lease.owner || j.g !== String(lease.generation))
          throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker lease: receipt not persisted', { job_id: lease.jobId });
      }
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (!collaboratorTx) await allowWorker(client, o, lease);
      const p = (
        await client.query(
          `SELECT p.dispatch_state, p.receipt_hash, p.declared_size::text AS declared_size, p.sender_id, p.chat_id,
            b.telegram_user_id AS bot_user_id
            FROM catalog_operation_parts p
            LEFT JOIN transport_bots b ON b.id = p.sender_id
            WHERE p.user_id = $1 AND p.operation_id = $2 AND p.part_key = $3 FOR UPDATE OF p`,
          [uid, operationId, partKey],
        )
      ).rows[0];
      if (!p) throw notFound('part');
      // Recibo de otra cuenta/vault/parte se rechaza: sender y chat deben coincidir con la identidad persistida.
      if (receipt.senderId != null && !/^-?[0-9]{1,20}$/.test(String(receipt.senderId))) throw inputInvalid('RECEIPT_SENDER_ID');
      if (receipt.chatId != null && String(receipt.chatId) !== p.chat_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt chat does not match the operation chat', {});
      // Si la identidad persistida ya es un id numérico del proveedor (p. ej. MASTER asignado), el remitente del recibo debe coincidir.
      if (receipt.senderId != null && /^-?[0-9]{1,20}$/.test(p.sender_id) && String(receipt.senderId) !== p.sender_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt sender does not match the persisted sender identity', {});
      // Un bot con id de Telegram conocido exige ese id en el recibo (en un cajón un canal no siempre muestra el remitente).
      if (p.bot_user_id != null && String(receipt.senderId ?? '') !== p.bot_user_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt sender does not match the bot bound to the part', {});
      if (p.receipt_hash) {
        if (p.receipt_hash === hash) return opDto(client, uid, operationId, { replay: true, partKey });
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'a different receipt was already recorded for this part', { partKey });
      }
      // Recibo tardío de un envío cuya operación ya terminó sin instalarse: se registra y se verifica, para no perder el rastro del mensaje,
      // sin reabrirla. Al navegador se le dice igual que ha terminado.
      const late = ['CANCELED', 'FAILED'].includes(o.status) && p.dispatch_state === 'DISPATCHED';
      const over = () => new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
      if (!late && !['PREPARED', 'TRANSFERRING', 'VERIFYING', 'RECONCILE'].includes(o.status)) throw over();
      if (size !== Number(p.declared_size))
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt size differs from the declared size', {
          declared: p.declared_size,
          received: size,
        });
      await client.query(
        `UPDATE catalog_operation_parts
          SET dispatch_state = 'RECEIPT', dispatched_at = coalesce(dispatched_at, now()), receipt_json = $4, receipt_hash = $5,
            provider_message_id = $6::bigint, provider_document_id = $7
          WHERE user_id = $1 AND operation_id = $2 AND part_key = $3`,
        [uid, operationId, partKey, canonical, hash, messageId, documentId],
      );
      if (!late && !isCancelling(o) && o.status !== 'VERIFYING')
        await client.query(`UPDATE catalog_transfer_operations SET status = 'VERIFYING' WHERE user_id = $1 AND operation_id = $2`, [
          uid,
          operationId,
        ]);
      // El worker verifica con el proveedor fuera de SQL; el job nace en la misma transacción que el recibo.
      await enqueue({ jobId: partJobId('verify', operationId, partKey), kind: 'TRANSFER_VERIFY', operationId, payload: { partKey } });
      if (late && !lease) throw Object.assign(over(), { commit: true });
      return opDto(client, uid, operationId, { replay: false, partKey });
    }
  }

  // Verificación del proveedor (el worker, con el gateway), independiente del recibo del cliente, con fencing de lease. La
  // evidencia trae el id del documento que vio el proveedor: queda fijado en la parte (después en el objeto) y las lecturas lo comprueban.
  // Un recibo con otro documento no se acepta (VERIFICATION_MISMATCH).
  const recordVerification = (h) => retryDeadlock(() => verifyPart(h));
  async function verifyPart({ userId, operationId, partKey, evidence, lease } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string') throw inputInvalid('OPERATION_OR_PART');
    if (
      !evidence ||
      !Number.isSafeInteger(evidence.size) ||
      evidence.size <= 0 ||
      (evidence.sha256 != null && !SHA_RE.test(String(evidence.sha256)))
    )
      throw inputInvalid('EVIDENCE');
    const documentId = evidence.documentId == null ? '' : String(evidence.documentId);
    if (!DOCUMENT_ID_RE.test(documentId)) throw inputInvalid('EVIDENCE_DOCUMENT_ID');
    const uid = requireUserId(userId);
    await authority.availability();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
        if (lease) {
          const j = (
            await client.query(`SELECT state, lease_owner, lease_generation::text AS g FROM catalog_jobs WHERE job_id = $1 FOR UPDATE`, [
              lease.jobId,
            ])
          ).rows[0];
          if (!j || j.state !== 'LEASED' || j.lease_owner !== lease.owner || j.g !== String(lease.generation))
            throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker lease: evidence recorded as non-authoritative', {
              job_id: lease.jobId,
            });
        }
        const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
        if (!o) throw notFound('operation');
        await allowWorker(client, o, lease);
        if (lease && lease.epoch !== undefined && String(lease.epoch) !== o.authority_epoch)
          throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'operation epoch differs from the lease epoch', {});
        const p = (
          await client.query(
            `SELECT dispatch_state, declared_size::text AS declared_size, declared_sha256, provider_document_id
              FROM catalog_operation_parts
              WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 FOR UPDATE`,
            [uid, operationId, partKey],
          )
        ).rows[0];
        if (!p) throw notFound('part');
        if (p.dispatch_state === 'VERIFIED') {
          await client.query('COMMIT');
          return { operationId, partKey, verified: true, replay: true };
        }
        if (p.dispatch_state !== 'RECEIPT')
          throw new CatalogQueryError('PART_STATE_CONFLICT', 409, 'part has no receipt to verify', { dispatch_state: p.dispatch_state });
        if (evidence.size !== Number(p.declared_size))
          throw new CatalogQueryError('VERIFICATION_MISMATCH', 409, 'provider size differs from the declared size', {
            declared: p.declared_size,
            provider: evidence.size,
          });
        if (p.declared_sha256 && evidence.sha256 && evidence.sha256 !== p.declared_sha256)
          throw new CatalogQueryError('VERIFICATION_MISMATCH', 409, 'provider hash differs from the declared hash', {});
        if (p.provider_document_id !== null && p.provider_document_id !== documentId)
          throw new CatalogQueryError('VERIFICATION_MISMATCH', 409, 'provider document differs from the receipt document', {});
        await client.query(
          `UPDATE catalog_operation_parts
            SET dispatch_state = 'VERIFIED', verified_size = $4::bigint, verified_sha256 = $5, verified_json = $6,
              verified_at = now(), provider_document_id = $7
            WHERE user_id = $1 AND operation_id = $2 AND part_key = $3`,
          [uid, operationId, partKey, evidence.size, evidence.sha256 ?? null, canonicalJson(evidence), documentId],
        );
        const pending = (
          await client.query(
            `SELECT count(*)::int AS n FROM catalog_operation_parts
              WHERE user_id = $1 AND operation_id = $2 AND dispatch_state <> 'VERIFIED'`,
            [uid, operationId],
          )
        ).rows[0].n;
        const cancelled = isCancelling(o);
        if (pending === 0 && !cancelled && ['VERIFYING', 'TRANSFERRING', 'PREPARED', 'RECONCILE'].includes(o.status))
          await client.query(`UPDATE catalog_transfer_operations SET status = 'READY' WHERE user_id = $1 AND operation_id = $2`, [
            uid,
            operationId,
          ]);
        await client.query('COMMIT');
        // Una operación cerrada o cancelada conserva lo verificado sin instalarlo: nadie programa su commit.
        const ready = pending === 0 && !cancelled && !['CANCELED', 'FAILED'].includes(o.status);
        return { operationId, partKey, verified: true, replay: false, ready, cancelled };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    } catch (error) {
      throw sqlError(error);
    } finally {
      client.release();
    }
  }

  return { markDispatched, dispatchInTx, bindSenderInTx, bindSender, putReceipt, recordVerification };
}

module.exports = { createTransferSend };
