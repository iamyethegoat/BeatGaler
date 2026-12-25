'use strict';
// Direct B (Web) — plano de datos navegador ↔ Telegram para el catálogo PostgreSQL (CONTRATO C7.3–C7.9; NATIVO r2.1 §8.5/§8.6 con la
// excepción aprobada por el propietario: el cliente Web SÍ conoce chat y message_id; nunca recibe bot_token, api_hash ni la clave
// permanente del bot). PostgreSQL sigue siendo la única autoridad; no hay INDEX, puntero ni ruteo en Telegram.
//
//  - Sesión (Ola 2): un arriendo de un bot de transporte (drawers.js), sin bot por biblioteca ni chat propio. El navegador genera su clave
//    MTProto temporal y el servidor solo entrega el bloque cifrado que la vincula a la clave permanente del bot del arriendo. Un arriendo
//    nuevo toma el bot elegible menos ocupado; la renovación conserva el bot y, si deja de ser elegible, responde con un relevo (handover).
//    La sesión lista los cajones vivos: los bytes cifrados de todas las bibliotecas van a cajones compartidos.
//  - E77: es el ÚNICO transporte de archivos (MASTER, WAV, portada, PROJECT y MAIN). El Cloud no envía ni descarga bytes.
//  - Envío: el ticket ata la parte al bot del arriendo de la sesión y el servidor persiste ANTES del efecto la identidad (random_id,
//    remitente, cajón) y marca el despacho; el navegador envía con ese random_id y el caption `catalog:v1 op=… part=…`; después PUT recibo.
//    La verificación independiente del mensaje (worker T10, nivel PROVIDER) y el commit no cambian. Un recibo del navegador es un
//    candidato, nunca una prueba (C7.4).
//  - Reintentos: tras un fallo SIN efecto (rechazo/flood/subida fallida) se pide otro ticket; con el mismo bot se conserva el random_id y con
//    otro bot (relevo) la parte cambia de remitente con un random_id nuevo, porque nunca pudo llegar al proveedor. Un envío incierto, un ticket
//    sin informe o un recibo no persistido → RECONCILE; NO se reenvía (C7.8). Una parte que pudo enviarse queda fijada a su bot (PART_SENDER_PINNED).
//  - Duplicados tardíos: un segundo mensaje con el mismo marcador nunca se convierte en referencia: putReceipt rechaza un recibo
//    distinto (RECEIPT_CONFLICT) y la operación ya cerrada rechaza cualquier recibo (OPERATION_TRANSITION_INVALID).
const crypto = require('crypto');
const { requireUserId, partJobId } = require('./contract');
const { sha256Hex, stripDirectPublicJson } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { captionFor, storedDocumentFor } = require('./transport-gateway');
const { UNBOUND, PART_MAY_HAVE_SENT_SQL } = require('./transfer-rows');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PART_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const INFLIGHT = Object.freeze(['PREPARED', 'TRANSFERRING', 'VERIFYING']);
// Resultados que el navegador puede informar de un ticket. SENT solo existe por la ruta de recibo.
const NO_EFFECT = Object.freeze({ REJECTED: 'REJECTED', UPLOAD_FAILED: 'UPLOAD_FAILED', PERMANENT: 'PERMANENT', REVOKED: 'REVOKED' });
const SESSION_PROTOCOL = 'catalog-v1-direct';
const TICKET_TTL_MS = 30 * 60_000;

const HASH_RE = /^[0-9a-f]{64}$/;
const SESSION_RE = /^ds-[0-9a-f-]{36}$/;

// `delegation` (Ola 6, solo con Cowork encendido): si la operación de la parte es de un colaborador.
const partSql = (
  delegation,
) => `SELECT p.part_key, p.role, p.filename, p.mime, p.declared_size::text AS declared_size, p.plain_size::text AS plain_size,
  p.declared_sha256, p.random_id, p.sender_id, p.chat_id, p.dispatch_state, p.attempts,
  ${
    delegation
      ? `EXISTS (SELECT FROM catalog_cowork_operations c
    WHERE c.user_id = p.user_id AND c.operation_id = p.operation_id) AS delegated, `
      : ''
  }o.status AS op_status,
  o.authority_epoch::text AS op_epoch FROM catalog_operation_parts p
  JOIN catalog_transfer_operations o ON o.user_id = p.user_id AND o.operation_id = p.operation_id
  WHERE p.user_id = $1 AND p.operation_id = $2 AND p.part_key = $3`;
// Remitente de una parte no terminada que pudo llegar al proveedor: el arriendo nuevo prefiere ese bot para no fijarla a otro (C7.8).
const PENDING_SENDER_SQL = `SELECT p.sender_id FROM catalog_operation_parts p
  JOIN catalog_transfer_operations o ON o.user_id = p.user_id AND o.operation_id = p.operation_id
  WHERE p.user_id = $1 AND o.status IN ('PREPARED', 'TRANSFERRING', 'VERIFYING')
    AND p.dispatch_state IN ('PENDING', 'DISPATCHED') AND p.sender_id <> '${UNBOUND}'
    AND ${PART_MAY_HAVE_SENT_SQL}
  ORDER BY p.dispatched_at DESC NULLS LAST LIMIT 1`;

// ---------- sesión compartida con visitor-direct.js ----------

// Caducidad pedida para la clave temporal: misma ventana que el límite legacy (30 s … capS sobre el reloj `at`); null sin metadatos. Fuera
// de ella no se emite ningún bloque de vinculación.
function tempAuthExpiresAt(tempAuthMetadata, at, capS) {
  if (tempAuthMetadata === null) return null;
  const exp = Number(tempAuthMetadata && tempAuthMetadata.expiresAt);
  const t = Math.floor(at.getTime() / 1000);
  if (!Number.isInteger(exp) || exp <= t + 30 || exp > t + capS) throw inputInvalid('TEMP_AUTH_EXPIRY');
  return new Date(exp * 1000);
}

// Bootstrap de una sesión Direct B (dueño o visitante): mueve el arriendo según la petición —sin sessionId lo reserva (`reserve`), con
// sessionId comprueba la renovación (el mismo arriendo o un relevo) y con la caducidad de la clave la vincula— y devuelve el bloque que vincula la
// clave temporal al bot del arriendo con los cajones vivos. Sin chat suelto: stripDirectPublicJson quita cualquier credencial permanente que se
// colara en la salida. → { body, lease, replaced, ms }
async function buildBootstrap({
  drawers,
  owner,
  sessionId = null,
  expiresAt = null,
  tempAuthMetadata = null,
  rebind = false,
  reserve,
  sessionSource,
  bindBuilder,
  requireWritable = true,
  extra = {},
}) {
  let lease;
  let replaced = null;
  if (sessionId === null) lease = await reserve();
  else if (expiresAt === null) {
    const r = await drawers.renewLease({ ...owner, sessionId });
    lease = r.handover || r.lease;
    if (r.handover) replaced = sessionId;
  } else lease = await drawers.bindLease({ ...owner, sessionId, expiresAt, rebind: rebind === true });
  const live = await drawers.liveDrawers();
  if (!(requireWritable ? live.some((d) => d.writable) : live.length))
    throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not ready', {
      reason: requireWritable ? 'NO_OPEN_DRAWER' : 'NO_LIVE_DRAWER',
    });
  const t0 = Date.now();
  const out = await bindBuilder(await sessionSource({ botId: lease.botId, sessionId: lease.sessionId }), tempAuthMetadata);
  const ms = Date.now() - t0;
  const { chat_id: _chat, resolver_chat_id: _resolver, ...safe } = out;
  const tempAuth = safe.temp_auth || {};
  const body = stripDirectPublicJson(
    {
      ...safe,
      session_id: lease.sessionId,
      transport_id: String(lease.botId),
      lease_state: lease.status,
      drawers: live,
      ...(replaced
        ? {
            handover: {
              replaces: replaced,
              session_id: lease.sessionId,
              expected_bot_id: tempAuth.expected_bot_id ?? null,
              dc_id: tempAuth.dc_id ?? null,
            },
          }
        : {}),
      protocol: SESSION_PROTOCOL,
      ...extra,
    },
    [],
  );
  return { body, lease, replaced, ms };
}

// E73 (C): precalienta en segundo plano la autorización permanente (handshake MTProto + login del bot) de los próximos bots que tomaría un
// arriendo nuevo de `drawers`. Sin vinculación (metadata null): no emite claves temporales. Secuencial, espaciado y fail-soft: el primer fallo
// (flood, red, credencial) detiene la tanda para no insistir contra Telegram; el arranque y /readyz no dependen de esto. Los bots listos van a
// `warm`.
async function prewarmBots({ drawers, sessionSource, bindBuilder, warm, maxBots, gapMs, sleep, log, tag }) {
  if (typeof sessionSource !== 'function' || typeof bindBuilder !== 'function' || !drawers) return [];
  const n = Math.max(0, Math.min(8, Math.floor(Number(maxBots) || 0)));
  if (!n) return [];
  let bots;
  try {
    bots = await drawers.prewarmCandidates(n);
    if (!(await drawers.liveDrawers()).length) return [];
  } catch (error) {
    log(`[${tag}] prewarm skipped code=${String((error && error.code) || 'ERROR').slice(0, 40)}`);
    return [];
  }
  const out = [];
  for (let i = 0; i < bots.length; i++) {
    if (i) await sleep(gapMs);
    const botId = String(bots[i]);
    const t0 = Date.now();
    try {
      await bindBuilder(await sessionSource({ botId, sessionId: null }), null);
      warm.add(botId);
      out.push({ botId, ok: true, ms: Date.now() - t0 });
    } catch (error) {
      out.push({
        botId,
        ok: false,
        ms: Date.now() - t0,
        code: String((error && (error.code || error.name)) || 'ERROR').slice(0, 60),
        detail: String((error && error.message) || '')
          .replace(/\d{6,12}:[A-Za-z0-9_-]{30,}/g, '<token>')
          .slice(0, 160),
      });
      break;
    }
  }
  log(`[${tag}] prewarm ${JSON.stringify(out)}`);
  return out;
}

// drawers: createDrawers (drawers.js). Sin él no hay sesión ni ticket (503 DRAWERS_NOT_READY).
function createCatalogDirect({
  pool = null,
  authority = null,
  operations = null,
  drawers = null,
  sessionSource = null,
  bindBuilder = null,
  resolveProjectAccess = null,
  sessionTtlCapS = 15 * 60,
  now = () => new Date(),
  randomBytes = crypto.randomBytes,
  log = () => {},
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogDirect requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogDirect requires the catalog authority');
  if (!operations || ['markDispatched', 'putReceipt', 'bindSenderInTx'].some((f) => typeof operations[f] !== 'function'))
    throw new Error('createCatalogDirect requires catalog operations');
  if (drawers && typeof drawers.leaseForTicket !== 'function') throw new Error('createCatalogDirect drawers require leaseForTicket');
  // Ola 6 · S8: `operations.cowork` existe solo con Cowork encendido. El colaborador usa SU sesión Direct (su arriendo y su bot) sobre una
  // parte de la operación del dueño; cada paso pasa por operations.cowork.asCollaborator, que vuelve a comprobar su permiso.
  const coworkOps = operations.cowork || null;
  const PART_SQL = partSql(!!coworkOps);
  const metrics = {
    sessions: 0,
    sessionRejected: 0,
    handovers: 0,
    released: 0,
    tickets: 0,
    reported: 0,
    receipts: 0,
    uncertain: 0,
    conflicts: 0,
    prewarmed: 0,
    lastSessionMs: 0,
  };
  // Bots con la autorización permanente ya hecha en este proceso: a igual carga, el arriendo nuevo prefiere uno de ellos (E73).
  const warm = new Set();

  const libraryTx = createLibraryTx({ pool, authority, variant: 'direct' });
  const { translateError: sqlError } = libraryTx;
  async function journal(sql, params) {
    try {
      return await pool.query(sql, params);
    } catch (error) {
      throw sqlError(error);
    }
  }
  async function loadPart(client, uid, operationId, partKey, { forUpdate = false } = {}) {
    const r = await client.query(`${PART_SQL}${forUpdate ? ' FOR UPDATE OF p' : ''}`, [uid, operationId, partKey]);
    if (!r.rows.length) throw notFound('part');
    return r.rows[0];
  }
  const checkIds = (operationId, partKey) => {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string' || !PART_RE.test(partKey))
      throw inputInvalid('OPERATION_OR_PART');
  };
  const drawer = (fn) => {
    if (!drawers || typeof drawers[fn] !== 'function')
      throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' });
    return drawers[fn];
  };
  const requireTransport = () => {
    if (typeof sessionSource !== 'function' || typeof bindBuilder !== 'function')
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'direct transport is not configured', { reason: 'NO_DIRECT' });
  };
  function checkSession({ webSessionHash, sessionId }, { required }) {
    if (typeof webSessionHash !== 'string' || !HASH_RE.test(webSessionHash)) throw inputInvalid('WEB_SESSION');
    if (sessionId === null || sessionId === undefined) {
      if (required) throw inputInvalid('SESSION_ID');
      return null;
    }
    if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) throw inputInvalid('SESSION_ID');
    return sessionId;
  }
  async function enqueueReconcile(uid, operationId, partKey) {
    const jobId = partJobId('reconcile', operationId, partKey);
    try {
      return await libraryTx.enqueueAutocommit(uid, { jobId, kind: 'TRANSFER_RECONCILE', operationId, payload: { partKey } });
    } catch (error) {
      throw sqlError(error);
    }
  }

  // ---------- POST /catalog/v1/direct/session ----------
  // `{}` reserva un arriendo (RESERVED); `{sessionId}` comprueba la renovación (el mismo arriendo, o uno nuevo con `handover`);
  // `{sessionId, tempAuthMetadata}` vincula la clave temporal al bot del arriendo (ACTIVE); el primer vínculo solo vale sobre una reserva
  // (otra pestaña que ya la vinculó → 409 ALREADY_BOUND) y `rebind: true` renueva la clave del arriendo propio. Nunca sale una credencial
  // permanente.
  async function startSession({ userId, webSessionHash, sessionId = null, tempAuthMetadata = null, rebind = false } = {}) {
    requireTransport();
    const uid = requireUserId(userId);
    const sid = checkSession({ webSessionHash, sessionId }, { required: tempAuthMetadata !== null });
    let expiresAt;
    try {
      expiresAt = tempAuthExpiresAt(tempAuthMetadata, now(), sessionTtlCapS);
    } catch (error) {
      metrics.sessionRejected++;
      throw error;
    }
    ['reserveLease', 'renewLease', 'bindLease', 'liveDrawers'].forEach(drawer); // sin cajones: 503 antes de tocar la biblioteca
    const ctx = await authority.resolveContext({ userId: uid }); // 404/409 fail-closed si no hay biblioteca nativa
    if (ctx.migration_state !== 'IDLE')
      throw new CatalogQueryError('LIBRARY_FROZEN', 409, 'library is not accepting transfers', { migration_state: ctx.migration_state });
    const reserve = async () => {
      const pending = (await journal(PENDING_SENDER_SQL, [uid])).rows[0];
      return drawers.reserveLease({
        userId: uid,
        webSessionHash,
        preferBotId: pending ? String(pending.sender_id) : null,
        warmBotIds: [...warm],
      });
    };
    const r = await buildBootstrap({
      drawers,
      owner: { userId: uid, webSessionHash },
      sessionId: sid,
      expiresAt,
      tempAuthMetadata,
      rebind,
      reserve,
      sessionSource,
      bindBuilder,
      extra: { catalog: { authority_era: ctx.authority_era, authority_epoch: ctx.authority_epoch } },
    });
    if (r.replaced) metrics.handovers++;
    warm.add(r.lease.botId);
    metrics.sessions++;
    metrics.lastSessionMs = r.ms;
    // E73: una autorización lenta delata un bot sin precalentar (handshake permanente dentro de la petición del usuario).
    if (r.ms >= 2000) log(`[catalog-direct] slow session authorization ms=${r.ms} bind=${tempAuthMetadata !== null}`);
    return r.body;
  }

  // ---------- POST /catalog/v1/direct/session/stop ----------
  async function stopSession({ userId, webSessionHash, sessionId } = {}) {
    const uid = requireUserId(userId);
    const sid = checkSession({ webSessionHash, sessionId }, { required: true });
    const r = await drawer('releaseLease')({ userId: uid, webSessionHash, sessionId: sid });
    if (r.released) metrics.released++;
    return { released: r.released };
  }

  // E73 (C): precalentamiento de los bots TRANSPORT (prewarmBots).
  async function prewarm({ maxBots = 3, gapMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const out = await prewarmBots({ drawers, sessionSource, bindBuilder, warm, maxBots, gapMs, sleep, log, tag: 'catalog-direct' });
    metrics.prewarmed += out.filter((x) => x.ok).length;
    return out;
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

  return Object.freeze({
    startSession,
    stopSession,
    prewarm,
    issueSendTicket: (h) => issueSendTicket(h),
    reportSend: (h) => reportSend(h),
    submitReceipt: (h) => submitReceipt(h),
    metrics,
    SESSION_PROTOCOL,
    TICKET_TTL_MS,
    cowork: coworkOps
      ? Object.freeze({
          issueSendTicket: (h) => issueSendTicket(h, true),
          reportSend: (h) => reportSend(h, true),
          submitReceipt: (h) => submitReceipt(h, true),
        })
      : null,
  });
}

function buildCatalogDirect(options = null) {
  return options && options.pool && options.authority && options.operations ? createCatalogDirect(options) : null;
}

module.exports = { SESSION_PROTOCOL, tempAuthExpiresAt, buildBootstrap, prewarmBots, createCatalogDirect, buildCatalogDirect };
