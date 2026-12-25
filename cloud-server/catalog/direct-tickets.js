'use strict';
// El envío de una parte por Direct B: el ticket (identidad persistida antes del efecto), el informe del navegador y su recibo.

const { sha256Hex } = require('./authority');
const { ID_RE, requireUserId, partJobId } = require('./contract');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { captionFor, storedDocumentFor } = require('./transport-gateway');

const PART_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const INFLIGHT = Object.freeze(['PREPARED', 'TRANSFERRING', 'VERIFYING']);
// Resultados que el navegador puede informar de un ticket. SENT solo existe por la ruta de recibo.
const NO_EFFECT = Object.freeze({ REJECTED: 'REJECTED', UPLOAD_FAILED: 'UPLOAD_FAILED', PERMANENT: 'PERMANENT', REVOKED: 'REVOKED' });
const TICKET_TTL_MS = 30 * 60_000;

// `delegation` (Ola 6, solo con Cowork encendido): si la operación de la parte es de un colaborador.
const DELEGATED_SQL = `EXISTS (SELECT FROM catalog_cowork_operations c
    WHERE c.user_id = p.user_id AND c.operation_id = p.operation_id) AS delegated, `;
const partSql = (delegation) => `SELECT p.part_key, p.role, p.filename, p.mime,
  p.declared_size::text AS declared_size, p.plain_size::text AS plain_size, p.declared_sha256, p.random_id,
  p.sender_id, p.chat_id, p.dispatch_state, p.attempts,
  ${delegation ? DELEGATED_SQL : ''}o.status AS op_status, o.authority_epoch::text AS op_epoch
  FROM catalog_operation_parts p
  JOIN catalog_transfer_operations o ON o.user_id = p.user_id AND o.operation_id = p.operation_id
  WHERE p.user_id = $1 AND p.operation_id = $2 AND p.part_key = $3`;

const checkIds = (operationId, partKey) => {
  if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string' || !PART_RE.test(partKey))
    throw inputInvalid('OPERATION_OR_PART');
};

function createDirectTickets({
  operations,
  coworkOps,
  libraryTx,
  drawer,
  checkSession,
  journal,
  resolveProjectAccess,
  randomBytes,
  metrics,
}) {
  const { translateError: sqlError } = libraryTx;
  const PART_SQL = partSql(!!coworkOps);
  async function loadPart(client, uid, operationId, partKey, { forUpdate = false } = {}) {
    const r = await client.query(`${PART_SQL}${forUpdate ? ' FOR UPDATE OF p' : ''}`, [uid, operationId, partKey]);
    if (!r.rows.length) throw notFound('part');
    return r.rows[0];
  }
  async function enqueueReconcile(uid, operationId, partKey) {
    const jobId = partJobId('reconcile', operationId, partKey);
    try {
      return await libraryTx.enqueueAutocommit(uid, { jobId, kind: 'TRANSFER_RECONCILE', operationId, payload: { partKey } });
    } catch (error) {
      throw sqlError(error);
    }
  }

  // E77: PROJECT viaja por Direct B con el bot (sin MASTER). El plan —permiso y tope de bytes— se comprueba ANTES de emitir el ticket contra el
  // tamaño declarado; el tamaño REAL lo comprueba el worker contra el proveedor (el documento debe medir exactamente lo declarado).
  async function assertProjectAllowed(uid, operationId, partKey) {
    const part = (await journal(PART_SQL, [uid, operationId, partKey])).rows[0];
    if (!part) throw notFound('part');
    if (part.role !== 'PROJECT') return;
    if (typeof resolveProjectAccess !== 'function')
      throw new CatalogQueryError('PROJECT_ACCESS_UNAVAILABLE', 503, 'PROJECT Access resolver is unavailable', { reason: 'NO_ACCESS' });
    let access;
    try {
      access = await resolveProjectAccess(uid);
    } catch (error) {
      throw new CatalogQueryError(
        error?.code || 'PROJECT_ACCESS_UNAVAILABLE',
        Number(error?.status) || 503,
        String(error?.message || 'PROJECT Access is unavailable'),
        {},
      );
    }
    const maxBytes = Number(access && access.maxBytes);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
      throw new CatalogQueryError('PROJECT_ACCESS_UNAVAILABLE', 503, 'PROJECT Access did not return a byte ceiling', {});
    if (Number(part.declared_size) > maxBytes)
      throw new CatalogQueryError('PROJECT_TOO_LARGE', 413, 'PROJECT exceeds the plan byte limit', {
        declared: part.declared_size,
        max_bytes: maxBytes,
      });
  }

  // ---------- POST /operations/:id/parts/:partKey/send-ticket ----------
  // Equivale a emitir y redimir una capacidad de subida: un solo ticket vivo por parte; markDispatched ANTES de devolver la identidad.
  // `collaborator`: el ticket de un colaborador (h lleva grantId). La parte y la operación son del dueño (uid); el arriendo y el bot, del actor.
  // El tope de PROJECT es el del plan del dueño, y el despacho se marca en la misma transacción autorizada.
  async function issueSendTicket(h = {}, collaborator = false) {
    const { userId, webSessionHash, sessionId, era, epoch, operationId, partKey } = h;
    checkIds(operationId, partKey);
    checkSession({ webSessionHash, sessionId }, { required: false });
    const leaseForTicket = drawer('leaseForTicket');
    if (!collaborator) await assertProjectAllowed(requireUserId(userId), operationId, partKey);
    const hash = sha256Hex(randomBytes(32));
    const plan = async (tx) => {
      const { client, ctx, uid, enqueue, actorId = null } = tx;
      const part = await loadPart(client, uid, operationId, partKey, { forUpdate: true });
      if (!!part.delegated !== collaborator) throw notFound('part');
      if (!INFLIGHT.includes(part.op_status))
        throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${part.op_status}`, { status: part.op_status });
      if (!['PENDING', 'DISPATCHED'].includes(part.dispatch_state))
        throw new CatalogQueryError('PART_STATE_CONFLICT', 409, 'part already has a receipt or verification', {
          dispatch_state: part.dispatch_state,
        });
      // Un ticket anterior sin informe (cliente caído tras enviar) o con envío incierto no admite otro ticket: C7.8 (BLOQUEADO → RECONCILE).
      const open = await client.query(
        `SELECT attempt, status, outcome FROM catalog_transfer_capabilities
          WHERE user_id = $1 AND operation_id = $2 AND part_key = $3
            AND ((status = 'CONSUMED' AND outcome = 'UNCERTAIN') OR (status = 'REDEEMED' AND $4 = 'DISPATCHED'))`,
        [uid, operationId, partKey, part.dispatch_state],
      );
      if (open.rows.length) {
        await enqueue({
          jobId: partJobId('reconcile', operationId, partKey),
          kind: 'TRANSFER_RECONCILE',
          operationId,
          payload: { partKey },
        });
        throw Object.assign(
          new CatalogQueryError(
            'PART_UNCERTAIN',
            409,
            'a previous dispatch of this part has no reported outcome or is uncertain; reconciliation is pending and no resend is allowed',
            { partKey, reconcile: true, attempts: open.rows.length },
          ),
          { commit: true },
        );
      }
      // C7.8: el bot del arriendo de ESTA sesión envía la parte. Se ata antes de crear la capacidad, que ya contaría como posible envío.
      const lease = await leaseForTicket(client, { userId: actorId ?? uid, webSessionHash, sessionId });
      await operations.bindSenderInTx(client, { uid, operationId, partKey, senderId: lease.botId });
      await client.query(
        `UPDATE catalog_transfer_capabilities
          SET status = 'REVOKED', resolved_at = now(), last_error = 'SUPERSEDED'
          WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 AND status = 'ISSUED'`,
        [uid, operationId, partKey],
      );
      const attempt = (
        await client.query(
          `SELECT coalesce(max(attempt), 0)::int + 1 AS n FROM catalog_transfer_capabilities
            WHERE user_id = $1 AND operation_id = $2 AND part_key = $3`,
          [uid, operationId, partKey],
        )
      ).rows[0].n;
      const ttlS = Math.round(TICKET_TTL_MS / 1000);
      await client.query(
        `INSERT INTO catalog_transfer_capabilities(capability_hash, user_id, operation_id, part_key, direction, authority_epoch,
          attempt, status, redeemed_at, expires_at)
          VALUES ($1, $2, $3, $4, 'UPLOAD', $5::bigint, $6, 'REDEEMED', now(), now() + make_interval(secs => $7))`,
        [hash, uid, operationId, partKey, ctx.authority_epoch, attempt, ttlS],
      );
      return { part, attempt, lease, dispatch: collaborator ? await coworkOps.dispatchInTx(tx, operationId, partKey) : null };
    };
    const planned = collaborator
      ? await coworkOps.asCollaborator(h, plan, (ownerId) => assertProjectAllowed(ownerId, operationId, partKey))
      : await libraryTx.mutate(userId, { era, epoch }, plan);
    let d = planned.dispatch;
    if (!collaborator)
      try {
        d = await operations.markDispatched({ userId, era, epoch, operationId, partKey });
      } catch (error) {
        await journal(
          `UPDATE catalog_transfer_capabilities
            SET status = 'FAILED', outcome = 'ABORTED', resolved_at = now(), last_error = $2
            WHERE capability_hash = $1 AND status = 'REDEEMED'`,
          [hash, String(error?.code || 'DISPATCH_FAILED').slice(0, 200)],
        ).catch(() => {});
        throw error;
      }
    metrics.tickets++;
    const { part, attempt, lease } = planned;
    return {
      operationId,
      partKey,
      attempt,
      randomId: d.randomId,
      caption: captionFor({ operationId, partKey }),
      chatId: String(part.chat_id),
      botId: String(lease.botId),
      sessionId: lease.sessionId,
      ...storedDocumentFor({ operationId, partKey }),
      size: Number(part.declared_size),
      plainSize: Number(part.plain_size),
      declaredSha256: part.declared_sha256,
      level: 'CLIENT',
    };
  }

  // ---------- POST /operations/:id/parts/:partKey/send-report ----------
  // Resultado de un envío SIN recibo. SENT no existe aquí (va por el recibo). Cualquier otro código desconocido es incierto.
  async function reportSend(h = {}, collaborator = false) {
    const { userId, era, epoch, operationId, partKey, attempt, outcome, code = null, retryAfterMs = null } = h;
    checkIds(operationId, partKey);
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw inputInvalid('ATTEMPT');
    const o = typeof outcome === 'string' ? outcome : '';
    const known = Object.prototype.hasOwnProperty.call(NO_EFFECT, o);
    if (!known && o !== 'UNCERTAIN') throw inputInvalid('OUTCOME');
    const reason = typeof code === 'string' ? code.slice(0, 200) : null;
    const wait = Number.isFinite(Number(retryAfterMs)) && Number(retryAfterMs) > 0 ? Math.min(Number(retryAfterMs), 3_600_000) : 0;
    const report = async ({ client, uid, enqueue }) => {
      const part = await loadPart(client, uid, operationId, partKey, { forUpdate: true });
      if (!!part.delegated !== collaborator) throw notFound('part');
      const cap = (
        await client.query(
          `SELECT capability_hash, status FROM catalog_transfer_capabilities
            WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 AND attempt = $4 FOR UPDATE`,
          [uid, operationId, partKey, attempt],
        )
      ).rows[0];
      if (!cap) throw notFound('ticket');
      if (cap.status !== 'REDEEMED') return { replay: true, status: cap.status };
      if (known)
        await client.query(
          `UPDATE catalog_transfer_capabilities
            SET status = 'FAILED', outcome = $2, resolved_at = now(), last_error = $3
            WHERE capability_hash = $1`,
          [cap.capability_hash, NO_EFFECT[o], reason],
        );
      else
        await client.query(
          `UPDATE catalog_transfer_capabilities
            SET status = 'CONSUMED', outcome = 'UNCERTAIN', resolved_at = now(), last_error = $2
            WHERE capability_hash = $1`,
          [cap.capability_hash, reason],
        );
      if (collaborator && !known)
        await enqueue({
          jobId: partJobId('reconcile', operationId, partKey),
          kind: 'TRANSFER_RECONCILE',
          operationId,
          payload: { partKey },
        });
      return { replay: false };
    };
    const r = collaborator ? await coworkOps.asCollaborator(h, report) : await libraryTx.mutate(userId, { era, epoch }, report);
    metrics.reported++;
    if (!known) {
      metrics.uncertain++;
      if (!collaborator) await enqueueReconcile(requireUserId(userId), operationId, partKey);
      return { state: 'UNCERTAIN', reconcile: true, resend: 'BLOCKED', retryAfterMs: wait || 60_000, replay: r.replay === true };
    }
    // Fallo sin efecto: la misma identidad (random_id) sigue vigente; el cliente puede pedir otro ticket tras la espera.
    return {
      state: o,
      retry: o === 'REJECTED' || o === 'UPLOAD_FAILED' ? 'SAME_IDENTITY' : 'NONE',
      retryAfterMs: wait || (o === 'REJECTED' || o === 'UPLOAD_FAILED' ? 5000 : 0),
      replay: r.replay === true,
    };
  }

  // ---------- PUT /operations/:id/parts/:partKey/direct-receipt ----------
  // Recibo candidato del navegador + cierre del ticket. El worker T10 verifica con el proveedor (PROVIDER); este recibo no prueba nada.
  const TICKET_SENT_SQL = `UPDATE catalog_transfer_capabilities
    SET status = 'CONSUMED', outcome = 'SENT', resolved_at = now()
    WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 AND attempt = $4 AND status = 'REDEEMED'`;
  async function submitReceipt(h = {}, collaborator = false) {
    const { userId, era, epoch, operationId, partKey, attempt, receipt } = h;
    checkIds(operationId, partKey);
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw inputInvalid('ATTEMPT');
    const upload = { partKey, attempt, state: 'RECEIPT', level: 'CLIENT', verification: 'PENDING_PROVIDER' };
    // Colaborador: recibo y cierre del ticket en la misma transacción autorizada. Si falla, el ticket sigue abierto y el siguiente pide reconciliar.
    if (collaborator) {
      const dto = await coworkOps.asCollaborator(h, async (tx) => {
        const saved = await coworkOps.putReceiptInTx(tx, { operationId, partKey, receipt });
        await tx.client.query(TICKET_SENT_SQL, [tx.uid, operationId, partKey, attempt]);
        return saved;
      });
      metrics.receipts++;
      return { ...dto, upload };
    }
    let dto;
    try {
      dto = await operations.putReceipt({ userId, era, epoch, operationId, partKey, receipt });
    } catch (error) {
      if (error && ['RECEIPT_CONFLICT', 'OPERATION_TRANSITION_INVALID'].includes(error.code)) metrics.conflicts++;
      else if (error && !(error instanceof CatalogQueryError && error.status < 500)) {
        metrics.uncertain++;
        await journal(
          `UPDATE catalog_transfer_capabilities
            SET status = 'CONSUMED', outcome = 'UNCERTAIN', resolved_at = now(), last_error = 'RECEIPT_PERSIST_FAILED'
            WHERE user_id = $1 AND operation_id = $2 AND part_key = $3 AND attempt = $4 AND status = 'REDEEMED'`,
          [requireUserId(userId), operationId, partKey, attempt],
        ).catch(() => {});
        await enqueueReconcile(requireUserId(userId), operationId, partKey).catch(() => {});
      }
      throw error;
    }
    await journal(TICKET_SENT_SQL, [requireUserId(userId), operationId, partKey, attempt]);
    metrics.receipts++;
    return { ...dto, upload };
  }

  return { issueSendTicket, reportSend, submitReceipt };
}

module.exports = { TICKET_TTL_MS, createDirectTickets };
