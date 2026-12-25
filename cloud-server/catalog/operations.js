'use strict';
// T09 — Intenciones de transferencia, reservas y máquina de estados (CONTRATO C7/C8, C1.10; NATIVO r2.1 §10 T09 simplificada).
//  - IMPORT/REPLACE crean una operación durable en SQL bajo el lock de la biblioteca: cuota = active+trash+purging+pending < Access
//    (resolver inyectado), tombstone, Access; reserva de 15 min renovable hasta 24 h; partes con random_id (int64 firmado como texto),
//    cajón (drawers.writeDrawerFor), partKey, tamaños en claro y cifrado y hash cifrado, y la clave BGE1 de cada slot envuelta (file-keys.js),
//    persistidos ANTES de cualquier envío. El remitente nace 'UNBOUND' y se fija en el ticket (bindSenderInTx) o con bindSender (operador).
//    Nunca bootstrap desde INDEX ni ledger legacy.
//  - Recibo candidato (RECEIPT) ≠ verificación (VERIFIED): el verificador (gateway T11) registra la evidencia con fencing
//    epoch/lease_generation/operation. Mismo recibo → replay; distinto → 409 RECEIPT_CONFLICT.
//  - commit: idempotente; 202 si falta verificación; 200 COMMITTED (instala archivos/objetos, beat nuevo o versión nueva, contadores,
//    claves de archivo, contadores del cajón, reserva CONSUMED, eventos y resultado en la misma transacción, sin red); 409 ante conflicto
//    (objetos nuevos conservados sin vincular).
//  - cancel: no revierte COMMITTED; con un envío incierto (PART_MAY_HAVE_SENT_SQL y sin verificar) → RECONCILE con objetos retenidos hasta
//    que el worker lo resuelva (finishCancelled si el proveedor no permite buscar); si no → CANCELED y la reserva se libera. Una reserva HELD vencida
//    no bloquea el commit: la cuota se vuelve a comprobar al confirmar (esa es la readmisión); el worker termina CANCELED las importaciones
//    abandonadas (reserva vencida y nada enviado) con expireAbandonedImports.
//  - Jobs C8: claim FOR UPDATE SKIP LOCKED (lote ≤10, lease 60 s, lease_generation creciente), renew en transacción propia,
//    checkpoint con fencing; backoff exponencial con jitter ≤15 min; 8 fallos transitorios → BLOCKED. El bucle del worker es T10.
// PURGE se adscribe a T15 (501 en la API hasta entonces). Sin transporte: solo SQL + crypto.

const crypto = require('crypto');
const { requireUserId, partJobId } = require('./contract');
const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx, retryDeadlock, STATEMENT_TIMEOUT_MS } = require('./library-tx');
const queue = require('./queue');
const {
  applyPatchToDoc,
  nativeBeatDocument,
  beatRowsFromDoc,
  insertBeatDoc,
  replaceBeatMetadata,
  refreshBeatTagFacets,
} = require('./beat-projection');
const { COWORK, expectedVersion: requireVersion } = require('./history-contract');
const { enabled: coworkEnabled, ownerOf, requirePlan, requireCoworkEditInTx } = require('./cowork-access');
const { coworkOnceInTx } = require('./cowork');
const history = require('./history');
const rules = require('./metadata-rules');
const { assertNameFree } = require('./name-uniqueness');
const fileKeysMod = require('./file-keys');

const RESERVATION_TTL_MS = 15 * 60_000;
const RESERVATION_MAX_MS = 24 * 60 * 60_000;
const JOB_LEASE_MS = 60_000;
const JOB_CLAIM_MAX = 10;
const JOB_BACKOFF_MAX_MS = 15 * 60_000;
const JOB_TRANSIENT_FAILURES_TO_BLOCK = 8;
const PARTS_MAX = 64;
const INTENT_MAX_BYTES = 64 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SLOT_RE = /^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$/;
const ROLES = Object.freeze(['MASTER', 'WAV', 'ARTWORK', 'PROJECT', 'SAMPLES', 'STEMS', 'LOOP']);
const SLOT_ROLE = Object.freeze({ MASTER: ['MASTER'], ARTWORK: ['ARTWORK'], PROJECT: ['PROJECT'] });
const SHA_RE = /^[0-9a-f]{64}$/;
const SENDER_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const DOCUMENT_ID_RE = /^-?[0-9]{1,20}$/; // id de documento de Telegram (int64), como en provider_document_id
// D6: remitente de una operación y de sus partes antes del ticket. Una parte sin atar no se despacha.
const UNBOUND = 'UNBOUND';
// `last_error` de una operación cancelada cuando algo pudo haberse enviado ya.
const CANCEL_AFTER_DISPATCH = 'CANCEL_AFTER_DISPATCH';

// Únicos estados en los que ninguna parte puede haber llegado al proveedor (VERIFYING/READY/CONFLICT ya tienen recibo o verificación).
const DISCARDABLE_STATUSES = Object.freeze(['PREPARED', 'TRANSFERRING', 'RECONCILE']);

// C7.8 — una parte (alias `p`) PUDO llegar al proveedor salvo prueba en contra. La prueba: nunca se despachó, o cada despacho tiene su ticket
// cerrado como fallo SIN efecto informado por el navegador (FAILED: rechazo, subida fallida, permanente, revocado, abortado). Un ticket vivo
// o sin informe, un envío incierto o enviado, un recibo, una verificación o un despacho sin ticket (gateway) cuentan como posible envío:
// esa operación no se cancela ni se descarta, la resuelve la reconciliación (nunca un reenvío a ciegas). Una sola lectura agregada de tickets.
const PART_MAY_HAVE_SENT_SQL = `(p.dispatch_state NOT IN ('PENDING', 'DISPATCHED')
  OR (SELECT count(*) FILTER (WHERE c.status <> 'FAILED') > 0
    OR p.attempts > count(*) FILTER (WHERE c.status = 'FAILED')
    FROM catalog_transfer_capabilities c
    WHERE c.user_id = p.user_id AND c.operation_id = p.operation_id AND c.part_key = p.part_key))`;
const SENT_PARTS_SQL = `SELECT p.part_key, p.dispatch_state FROM catalog_operation_parts p
  WHERE p.user_id = $1 AND p.operation_id = $2 AND ${PART_MAY_HAVE_SENT_SQL}`;

// random_id de Telegram: entero firmado de 64 bits, uniforme, como string decimal (C7.3). Se persiste antes del efecto.
function randomInt64String(bytes = crypto.randomBytes) {
  const b = bytes(8);
  return b.readBigInt64BE(0).toString();
}
// Id de la versión de archivo que instala una operación: el uuid entero de la operación (122 bits aleatorios) más el slot. Antes eran 8 hex
// (32 bits), que podían chocar con otra operación de la misma biblioteca y su generación (clave primaria de catalog_file_versions).
const fileIdPrefix = (operationId) => `f-${operationId.slice(4)}-`;
const fileIdOf = (operationId, slotKey) => `${fileIdPrefix(operationId)}${slotKey.replace(':', '_')}`;
// Alta prepend (C6): rango menor que el mínimo de los beats ACTIVE, sin renumerar. También la usa la copia guardada (saved-copies).
async function prependRank(client, uid, gen) {
  const rank = (
    await client.query(
      `SELECT coalesce(min(manual_rank), 1000)::text AS r FROM catalog_beats
        WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE'`,
      [uid, gen],
    )
  ).rows[0].r;
  return (BigInt(rank) - 1000n).toString();
}
// Ruta heredada de la versión de archivo de un slot: MASTER → $.master, FILES:3 → $.files[3].
const legacyPathOf = (slotKey) => `$.${slotKey.toLowerCase().replace('files:', 'files[')}${slotKey.startsWith('FILES:') ? ']' : ''}`;
// Plazas de la cuota C1.10. Ola 5 (P2, propietario 16-dic): una copia guardada ACTIVE no ocupa plaza; tiene su propio límite (saved-copies).
const USAGE_SQL = `SELECT l.active_count::int AS a, l.trash_count::int AS t, l.purging_count::int AS p, l.pending_count::int AS n,
  (SELECT count(*)::int FROM catalog_beat_copies c
    WHERE c.user_id = l.user_id AND c.generation_id = l.active_generation_id AND c.state = 'ACTIVE') AS copies
  FROM catalog_libraries l
  WHERE l.user_id = $1`;
const int64 = (s) => typeof s === 'string' && /^-?[0-9]{1,19}$/.test(s) && BigInt(s) >= -(2n ** 63n) && BigInt(s) <= 2n ** 63n - 1n;

// ---------- validación de la intención (C5/C7) ----------
// BGE1: cada parte declara su tamaño en claro y su tamaño y hash cifrados (los bytes que guarda Telegram). Dentro de un slot las partes van
// de 0 a n-1 y la parte i lleva el claro [Σ plainSize_j<i, +plainSize_i), cifrado con su partIndex y la clave del slot.
function validateParts(parts) {
  if (!Array.isArray(parts) || parts.length < 1) throw inputInvalid('PARTS_EMPTY');
  if (parts.length > PARTS_MAX) throw inputInvalid('PARTS_TOO_MANY', { max: PARTS_MAX });
  const seenKeys = new Set();
  const seenSlot = new Set();
  const out = [];
  for (const [i, p] of parts.entries()) {
    if (!p || typeof p !== 'object') throw inputInvalid('PART', { index: i });
    const partKey = String(p.partKey ?? `${p.slotKey}:${p.partIndex ?? 0}`);
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(partKey)) throw inputInvalid('PART_KEY', { index: i });
    if (typeof p.slotKey !== 'string' || !SLOT_RE.test(p.slotKey)) throw inputInvalid('SLOT_KEY', { index: i });
    if (!ROLES.includes(p.role)) throw inputInvalid('ROLE', { index: i, allowed: ROLES });
    if (SLOT_ROLE[p.slotKey] && !SLOT_ROLE[p.slotKey].includes(p.role)) throw inputInvalid('ROLE_SLOT_MISMATCH', { index: i });
    const partIndex = p.partIndex ?? 0;
    if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex > 999_999) throw inputInvalid('PART_INDEX', { index: i });
    if (!Number.isSafeInteger(p.size) || p.size <= 0) throw inputInvalid('PART_SIZE', { index: i });
    if (!Number.isSafeInteger(p.plainSize) || p.plainSize <= 0) throw inputInvalid('PLAIN_SIZE', { index: i });
    if (p.size !== fileKeysMod.cipherSizeOf(p.plainSize)) throw inputInvalid('CIPHER_SIZE', { index: i });
    if (typeof p.sha256 !== 'string' || !SHA_RE.test(p.sha256)) throw inputInvalid('PART_SHA256', { index: i });
    if (p.filename !== undefined && p.filename !== null && (typeof p.filename !== 'string' || p.filename.length > 512))
      throw inputInvalid('PART_FILENAME', { index: i });
    if (p.mime !== undefined && p.mime !== null && (typeof p.mime !== 'string' || p.mime.length > 128))
      throw inputInvalid('PART_MIME', { index: i });
    if (seenKeys.has(partKey)) throw inputInvalid('PART_KEY_DUPLICATE', { partKey });
    const slotIdx = `${p.slotKey}#${partIndex}`;
    if (seenSlot.has(slotIdx)) throw inputInvalid('PART_SLOT_DUPLICATE', { slotKey: p.slotKey, partIndex });
    seenKeys.add(partKey);
    seenSlot.add(slotIdx);
    out.push({
      partKey,
      slotKey: p.slotKey,
      role: p.role,
      partIndex,
      plainSize: p.plainSize,
      size: p.size,
      sha256: p.sha256,
      filename: p.filename ?? null,
      mime: p.mime ?? null,
    });
  }
  const counts = new Map();
  for (const p of out) counts.set(p.slotKey, (counts.get(p.slotKey) || 0) + 1);
  for (const p of out) if (p.partIndex >= counts.get(p.slotKey)) throw inputInvalid('PART_INDEX_GAP', { slotKey: p.slotKey });
  return out;
}
// Una clave por slot, ni más ni menos. La clave en crudo se valida aquí, pero no entra en la intención, en su hash ni en intent_json.
function validateKeys(keys, parts) {
  const slots = new Set(parts.map((p) => p.slotKey));
  if (!Array.isArray(keys) || keys.length !== slots.size) throw inputInvalid('KEYS');
  const seenSlot = new Set();
  const seenId = new Set();
  const out = [];
  for (const k of keys) {
    if (!k || typeof k !== 'object' || !slots.has(k.slotKey) || seenSlot.has(k.slotKey)) throw inputInvalid('KEYS');
    if (!fileKeysMod.isKeyId(k.keyId) || seenId.has(k.keyId)) throw inputInvalid('KEY_ID', { slotKey: k.slotKey });
    if (!fileKeysMod.decodeRawKey(k.key)) throw inputInvalid('KEY_BYTES', { slotKey: k.slotKey });
    if (typeof k.plainSha256 !== 'string' || !SHA_RE.test(k.plainSha256)) throw inputInvalid('PLAIN_SHA256', { slotKey: k.slotKey });
    seenSlot.add(k.slotKey);
    seenId.add(k.keyId);
    out.push({ slotKey: k.slotKey, keyId: k.keyId, plainSha256: k.plainSha256 });
  }
  return out.sort((a, b) => (a.slotKey < b.slotKey ? -1 : 1));
}
// `artworkRemoval` (Ola 6, con historial): un REPLACE admite `metadata.artwork: null` = retirar la portada en la misma versión, como el PATCH.
function validateIntent(input, { artworkRemoval = false } = {}) {
  const kind = input?.kind;
  if (!['IMPORT', 'REPLACE', 'PURGE'].includes(kind)) throw inputInvalid('OPERATION_KIND');
  if (kind === 'PURGE')
    throw new CatalogQueryError(
      'INPUT_INVALID',
      400,
      'PURGE is a durable purge intent handled by catalog/purge.js (POST /operations {kind: PURGE})',
      { reason: 'PURGE_ROUTE' },
    );
  const parts = validateParts(input.parts);
  const keys = validateKeys(input.keys, parts);
  if (kind === 'IMPORT' && !parts.some((p) => p.slotKey === 'MASTER')) throw inputInvalid('IMPORT_REQUIRES_MASTER');
  let metadata = null;
  if (input.metadata !== undefined && input.metadata !== null) {
    const v = rules.validatePatch(input.metadata, { allowArtworkRemoval: artworkRemoval && kind === 'REPLACE' });
    if (!v.ok) throw inputInvalid('METADATA', { errors: v.errors });
    metadata = v.set;
    if ('artwork' in metadata && (metadata.crop != null || parts.some((p) => p.slotKey === 'ARTWORK')))
      throw inputInvalid('ARTWORK_REMOVED_AND_SET');
  }
  if (kind === 'IMPORT' && (!metadata || typeof metadata.name !== 'string')) throw inputInvalid('IMPORT_REQUIRES_NAME');
  let beatId = null;
  let expectedVersion = null;
  if (kind === 'REPLACE') {
    if (typeof input.beatId !== 'string' || !input.beatId) throw inputInvalid('BEAT_ID');
    beatId = input.beatId;
    if (!/^[1-9][0-9]{0,17}$/.test(String(input.expectedVersion ?? ''))) throw inputInvalid('EXPECTED_VERSION');
    expectedVersion = String(input.expectedVersion);
  }
  // T5 (límite + 1): el beat que un invitado trae al crear su cuenta entra aunque la biblioteca esté llena, hasta un beat por encima del límite y
  // nunca más. La marca viaja en el intent (y en su hash) solo cuando es cierta, así que un import corriente no cambia.
  if (input.guest !== undefined && (typeof input.guest !== 'boolean' || kind !== 'IMPORT')) throw inputInvalid('GUEST');
  const intent = { kind, parts, keys, metadata, beatId, expectedVersion, ...(input.guest === true ? { guest: true } : {}) };
  if (Buffer.byteLength(JSON.stringify(intent), 'utf8') > INTENT_MAX_BYTES)
    throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'intent exceeds 64 KiB', { max_bytes: INTENT_MAX_BYTES });
  return intent;
}

// drawers: { writeDrawerFor, recordStored } (cajones, drawers.js). fileKeys: createFileKeys (null en el worker: crear operaciones → 503).
// Sin cajones no se crea ni se confirma ninguna operación (503 DRAWERS_NOT_READY).
function createCatalogOperations({
  pool = null,
  authority = null,
  catalogConfig = null,
  cowork = null,
  resolveAccess = null,
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
  randomBytes = crypto.randomBytes,
  drawers = null,
  fileKeys = null,
} = {}) {
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogOperations requires the catalog authority');
  if (typeof resolveAccess !== 'function')
    throw new Error('createCatalogOperations requires resolveAccess(userId) → { maxBeats: number|null }');
  if (drawers && (typeof drawers.writeDrawerFor !== 'function' || typeof drawers.recordStored !== 'function'))
    throw new Error('createCatalogOperations drawers require writeDrawerFor and recordStored');
  if (fileKeys && typeof fileKeys.wrapFileKey !== 'function') throw new Error('createCatalogOperations fileKeys require wrapFileKey');
  const requireDrawers = () => {
    if (!drawers) throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not configured', { reason: 'NO_DRAWERS' });
    return drawers;
  };

  const libraryTx = createLibraryTx({ pool, authority, variant: 'operations' });
  const { translateError: sqlError } = libraryTx;

  // Ola 6 · S8: `cowork` = { doorStore, lockUsers } (S6). Solo con las dos banderas un colaborador crea o avanza una operación delegada.
  // Toda lectura sabe si la operación es delegada, también con Cowork apagado: el trigger de 0091 sigue rechazando que el dueño la avance,
  // así que apagado se cierra (FAILED, COWORK_CLOSED) en vez de quedar varada (sin cancelar, sin reconciliar y bloqueando la purga).
  const coworkOn = coworkEnabled(catalogConfig) && !!cowork;
  const OP_SQL = `SELECT o.operation_id, o.kind, o.status, o.beat_id, o.expected_version::text AS expected_version,
    o.generation_id, o.authority_era::text AS authority_era, o.authority_epoch::text AS authority_epoch,
    o.idempotency_key, o.request_hash, o.intent_json, o.result_json, o.chat_id, o.sender_id, o.reservation_id,
    o.declared_bytes::text AS declared_bytes, o.last_error, o.created_at, o.updated_at, o.completed_at,
    EXISTS (SELECT FROM catalog_cowork_operations c
      WHERE c.user_id = o.user_id AND c.operation_id = o.operation_id) AS delegated
    FROM catalog_transfer_operations o
    WHERE o.user_id = $1 AND o.operation_id = $2`;
  const PARTS_SQL = `SELECT p.part_key, p.slot_key, p.role, p.part_index, p.filename, p.mime,
    p.declared_size::text AS declared_size, p.plain_size::text AS plain_size, p.declared_sha256, p.random_id,
    p.sender_id, p.chat_id, p.dispatch_state, p.dispatched_at, p.receipt_json, p.receipt_hash,
    p.provider_message_id::text AS provider_message_id, p.provider_document_id,
    p.verified_size::text AS verified_size, p.verified_sha256, p.verified_at, p.attempts
    FROM catalog_operation_parts p
    WHERE p.user_id = $1 AND p.operation_id = $2 ORDER BY p.slot_key, p.part_index`;
  const RES_SQL = `SELECT reservation_id, state, expires_at, max_until, renewals, created_at
    FROM catalog_reservations
    WHERE user_id = $1 AND operation_id = $2`;
  async function opDto(client, uid, operationId, extra = {}) {
    const o = (await client.query(OP_SQL, [uid, operationId])).rows[0];
    if (!o) throw notFound('operation');
    const parts = (await client.query(PARTS_SQL, [uid, operationId])).rows;
    const res = (await client.query(RES_SQL, [uid, operationId])).rows[0] || null;
    return {
      operationId: o.operation_id,
      kind: o.kind,
      status: o.status,
      beatId: o.beat_id,
      expectedVersion: o.expected_version,
      generationId: o.generation_id,
      authorityEra: o.authority_era,
      epoch: o.authority_epoch,
      intent: JSON.parse(o.intent_json),
      result: o.result_json ? JSON.parse(o.result_json) : null,
      lastError: o.last_error,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
      completedAt: o.completed_at,
      // Identidad de envío expuesta solo en lo necesario para la transferencia por gateway: nunca chat ni token (§8.6).
      parts: parts.map((p) => ({
        partKey: p.part_key,
        slotKey: p.slot_key,
        role: p.role,
        partIndex: p.part_index,
        filename: p.filename,
        mime: p.mime,
        declaredSize: p.declared_size,
        declaredSha256: p.declared_sha256,
        dispatchState: p.dispatch_state,
        dispatchedAt: p.dispatched_at,
        verified: p.dispatch_state === 'VERIFIED',
        verifiedSize: p.verified_size,
        verifiedSha256: p.verified_sha256,
        attempts: p.attempts,
      })),
      reservation: res
        ? {
            reservationId: res.reservation_id,
            state: res.state,
            expiresAt: res.expires_at,
            maxUntil: res.max_until,
            renewals: res.renewals,
          }
        : null,
      progress: {
        total: parts.length,
        verified: parts.filter((p) => p.dispatch_state === 'VERIFIED').length,
        receipts: parts.filter((p) => p.dispatch_state === 'RECEIPT').length,
      },
      ...extra,
    };
  }
  async function idempotent(client, uid, key, hash) {
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY_RE.test(key)) throw inputInvalid('IDEMPOTENCY_KEY');
    const r = (
      await client.query(`SELECT operation_id, request_hash FROM catalog_transfer_operations WHERE user_id = $1 AND idempotency_key = $2`, [
        uid,
        key,
      ])
    ).rows[0];
    if (!r) return null;
    if (r.request_hash !== hash)
      throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {
        operation_id: r.operation_id,
      });
    return r.operation_id;
  }
  // Cuota C1.10: active + trash + purging + pending contra Access (max_beats; null = sin límite). Nunca lee library_beats ni INDEX.
  // `intent.guest` (T5) admite un beat por encima del límite.
  const quotaExtra = (intent) => (intent && intent.guest === true ? 1 : 0);
  async function assertQuota(client, uid, intent) {
    const access = await resolveAccess(uid);
    const max = access && access.maxBeats !== undefined ? access.maxBeats : null;
    const c = (await client.query(USAGE_SQL, [uid])).rows[0];
    const used = c.a + c.t + c.p + c.n - c.copies;
    if (max !== null && used >= max + quotaExtra(intent))
      throw new CatalogQueryError('QUOTA_EXCEEDED', 409, 'library quota is exhausted', {
        used,
        max,
        counts: { active: c.a, trash: c.t, purging: c.p, pending: c.n },
      });
    return { used, max };
  }
  // ---------- POST /catalog/v1/operations (IMPORT | REPLACE) ----------
  // La única vez que la clave en crudo viaja: se envuelve (solo CPU) antes de la transacción y se pone a cero; una repetición idempotente no
  // vuelve a prepararla. Otro tamaño, otro sha, otro keyId u otra clave (su sha256 entra en el hash de la petición; la clave nunca se guarda en
  // crudo) con la misma clave de idempotencia → IDEMPOTENCY_MISMATCH.
  const intentOf = (intent) => validateIntent(intent, { artworkRemoval: catalogConfig?.historyEnabled === true });
  function stageKeys(v, intent, owner) {
    const digests = [];
    const staged = v.keys.map((k) => {
      const raw = fileKeysMod.decodeRawKey(intent.keys.find((x) => x.slotKey === k.slotKey).key);
      try {
        digests.push({ ...k, keySha256: sha256Hex(raw) });
        return { ...k, ...fileKeys.wrapFileKey({ keyId: k.keyId, ownerId: owner, raw }) };
      } finally {
        raw.fill(0);
      }
    });
    return { staged, digests };
  }
  async function createOperation({ userId, era, epoch, idempotencyKey, intent } = {}) {
    const v = intentOf(intent);
    if (!fileKeys) throw fileKeysMod.noKeyring();
    requireDrawers();
    const owner = requireUserId(userId);
    const { staged, digests } = stageKeys(v, intent, owner);
    const hash = sha256Hex(
      canonicalJson({
        kind: v.kind,
        parts: v.parts,
        keys: digests,
        metadata: v.metadata,
        beatId: v.beatId,
        expectedVersion: v.expectedVersion,
        ...(v.guest ? { guest: true } : {}),
      }),
    );
    return libraryTx.mutate(owner, { era, epoch }, async (tx) => {
      const { client, uid } = tx;
      const replay = await idempotent(client, uid, idempotencyKey, hash);
      if (replay) return opDto(client, uid, replay, { replay: true, created: false });
      return opDto(client, uid, await prepareInTx(tx, { v, staged, hash, idempotencyKey }), { replay: false, created: true });
    });
  }
  // Operación PREPARED con su identidad de envío, claves y reserva o versiones STAGED. → operationId
  // `actorId`: el colaborador que prepara un REPLACE delegado (Cowork); un nombre ocupado no le revela el beat que lo ocupa.
  async function prepareInTx({ client, ctx, uid }, { v, staged, hash, idempotencyKey, actorId = null }) {
    const { writeDrawerFor } = requireDrawers();
    const gen = ctx.generation_id;
    let beatId = v.beatId;
    if (v.kind === 'IMPORT') {
      await assertQuota(client, uid, v);
      await assertNameFree(client, uid, gen, v.metadata.name); // pronto: antes de reservar y de subir bytes (el commit lo revalida bajo el lock)
      beatId = `b-${randomUUID()}`; // servidor, dentro de ^[A-Za-z0-9._:@+-]{1,192}$ (NATIVO §7)
      const tomb = await client.query(`SELECT 1 FROM catalog_tombstones WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
        uid,
        gen,
        beatId,
      ]);
      if (tomb.rows.length)
        throw new CatalogQueryError('CATALOG_UNAVAILABLE', 503, 'generated id collides with a tombstone; retry', {
          reason: 'ID_COLLISION',
        });
    } else {
      const b = (
        await client.query(
          `SELECT state, version::text AS version FROM catalog_beats
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 FOR UPDATE`,
          [uid, gen, beatId],
        )
      ).rows[0];
      if (!b || b.state === 'PURGED') throw notFound('beat');
      const tomb = await client.query(`SELECT 1 FROM catalog_tombstones WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
        uid,
        gen,
        beatId,
      ]);
      if (tomb.rows.length || b.state === 'PURGING')
        throw new CatalogQueryError('PURGE_PENDING', 409, 'beat is being purged or has a tombstone', { state: b.state });
      if (b.state !== 'ACTIVE')
        throw new CatalogQueryError('BEAT_NOT_ACTIVE', 409, 'only ACTIVE beats can be replaced', { state: b.state });
      if (b.version !== v.expectedVersion)
        throw new CatalogQueryError('VERSION_CONFLICT', 409, 'beat version does not match', {
          current_version: b.version,
          expected_version: v.expectedVersion,
        });
      // Ola 5: una copia guardada conserva los archivos del autor (el trigger de 0083 es el respaldo).
      if (
        (
          await client.query(
            "SELECT 1 FROM catalog_beat_copies WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND state = 'ACTIVE'",
            [uid, gen, beatId],
          )
        ).rows.length
      ) {
        throw new CatalogQueryError('COPY_READ_ONLY', 409, 'a saved copy keeps its files', {});
      }
      if (v.metadata && typeof v.metadata.name === 'string')
        await assertNameFree(client, uid, gen, v.metadata.name, beatId, { revealOwner: !actorId });
    }
    const { chatId } = await writeDrawerFor(client);
    const operationId = `top-${randomUUID()}`;
    const declaredBytes = v.parts.reduce((n, p) => n + p.size, 0);
    // D6: sender_id de la operación es inmutable (0030), así que nace 'UNBOUND'; cada parte se ata al bot en su ticket.
    await client.query(
      `INSERT INTO catalog_transfer_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind,
        idempotency_key, request_hash, intent_json, status, beat_id, expected_version, chat_id, sender_id, declared_bytes)
        VALUES ($1, $2, $3, $4::uuid, $5::bigint, $6, $7, $8, $9, 'PREPARED', $10, $11::bigint, $12, $13, $14::bigint)`,
      [
        uid,
        operationId,
        gen,
        ctx.authority_era,
        ctx.authority_epoch,
        v.kind,
        idempotencyKey,
        hash,
        canonicalJson(v),
        beatId,
        v.expectedVersion,
        chatId,
        UNBOUND,
        declaredBytes,
      ],
    );
    // C7.3/C7.8: identidad de envío por parte ANTES de cualquier efecto. UNIQUE (sender_id, random_id): un retry recupera la identidad; una operación
    // nueva obtiene otra.
    for (const p of v.parts) {
      await client.query(
        `INSERT INTO catalog_operation_parts(user_id, operation_id, part_key, slot_key, role, part_index, filename, mime,
          declared_size, plain_size, declared_sha256, random_id, sender_id, chat_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,$11,$12,$13,$14)`,
        [
          uid,
          operationId,
          p.partKey,
          p.slotKey,
          p.role,
          p.partIndex,
          p.filename,
          p.mime,
          p.size,
          p.plainSize,
          p.sha256,
          randomInt64String(randomBytes),
          UNBOUND,
          chatId,
        ],
      );
    }
    await fileKeysMod.stageOperationKeys(client, { userId: uid, operationId, keys: staged });
    if (v.kind === 'IMPORT') {
      // Reserva atomizada por biblioteca (bajo el lock): pending_count+1 cuenta una vez; se consume una vez en el commit.
      const reservationId = `res-${randomUUID()}`;
      await client.query(
        `INSERT INTO catalog_reservations(user_id, reservation_id, operation_id, kind, state, expires_at, max_until)
          VALUES ($1, $2, $3, 'BEAT_SLOT', 'HELD', now() + make_interval(secs => $4), now() + make_interval(secs => $5))`,
        [uid, reservationId, operationId, RESERVATION_TTL_MS / 1000, RESERVATION_MAX_MS / 1000],
      );
      await client.query(`UPDATE catalog_transfer_operations SET reservation_id = $3 WHERE user_id = $1 AND operation_id = $2`, [
        uid,
        operationId,
        reservationId,
      ]);
      await client.query('UPDATE catalog_libraries SET pending_count = pending_count + 1, updated_at = now() WHERE user_id = $1', [uid]);
    } else {
      // REPLACE: versiones nuevas STAGED visibles como STAGED, las anteriores siguen vigentes (C7.2).
      for (const p of v.parts) {
        if (p.partIndex !== 0) continue;
        const fileId = fileIdOf(operationId, p.slotKey);
        await client.query(
          `INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime,
            size_bytes, declared_sha256, status)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10,'STAGED')
            ON CONFLICT DO NOTHING`,
          [
            uid,
            gen,
            fileId,
            beatId,
            p.role,
            legacyPathOf(p.slotKey),
            p.filename,
            p.mime,
            v.parts.filter((x) => x.slotKey === p.slotKey).reduce((n, x) => n + x.size, 0),
            p.sha256,
          ],
        );
      }
    }
    return operationId;
  }

  // ---------- Cowork (Ola 6 · S8): un colaborador reemplaza archivos de un beat ajeno ----------
  // La operación, sus archivos, sus claves y su almacenamiento son del dueño; el colaborador solo es el actor. Cada paso vuelve a comprobar
  // su permiso (S6) bajo el lock de la biblioteca del dueño. El trigger de 0091 rechaza cualquier avance de una operación delegada que no
  // venga de aquí (colaborador autorizado) o del worker con lease (verificación y reconciliación internas).
  const allowDelegated = (client, operationId) => client.query("SELECT set_config('beatgaler.cowork_operation', $1, true)", [operationId]);
  const COWORK_INTENT = Object.freeze(['kind', 'parts', 'keys', 'metadata', 'beatId', 'expectedVersion']);

  async function createCoworkOperation({ userId, grantId, grantVersion, era, epoch, idempotencyKey, ifMatch, intent } = {}) {
    const actorId = requireUserId(userId);
    if (typeof grantVersion !== 'string' || !/^[1-9][0-9]{0,17}$/.test(grantVersion)) throw inputInvalid('GRANT_VERSION');
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) throw inputInvalid('IDEMPOTENCY_KEY');
    // Lo mismo que su PATCH (S7): solo REPLACE, campos editables y retirar la portada; audio, WAV, PROJECT o portada.
    if (
      intent?.kind !== 'REPLACE' ||
      Object.keys(intent).some((k) => !COWORK_INTENT.includes(k)) ||
      Object.keys(intent.metadata ?? {}).some((k) => k !== 'artwork' && !COWORK.editable.includes(k))
    )
      throw inputInvalid('COWORK_REPLACE');
    const v = intentOf({ ...intent, expectedVersion: requireVersion(ifMatch, intent.expectedVersion) });
    if (v.parts.some((p) => p.slotKey.startsWith('FILES:') && p.role !== 'WAV')) throw inputInvalid('COWORK_SLOT');
    if (!fileKeys) throw fileKeysMod.noKeyring();
    requireDrawers();
    const owner = await ownerOf(pool, catalogConfig, actorId, grantId, 'received');
    const plan = await requirePlan(resolveAccess, owner);
    const { staged, digests } = stageKeys(v, intent, owner); // la clave se envuelve para el dueño
    const hash = sha256Hex(canonicalJson({ ...v, keys: digests, grantId, grantVersion, era: era ?? null, epoch: epoch ?? null }));
    return libraryTx.mutate(owner, { era, epoch }, async (tx) => {
      const { client, uid, ctx } = tx;
      await requireCoworkEditInTx(tx, { ...cowork, plan, actorId, grantId, grantVersion, beatId: v.beatId });
      // Idempotencia por actor (S6). La clave interna de la operación, única por biblioteca, no puede chocar con una del dueño ('/' no es pública).
      const r = await coworkOnceInTx(client, { uid, actorId, idempotencyKey, hash }, async () => {
        const operationId = await prepareInTx(tx, {
          v,
          staged,
          hash,
          idempotencyKey: `cw/${sha256Hex(canonicalJson([actorId, idempotencyKey]))}`,
          actorId,
        });
        await client.query(
          `INSERT INTO catalog_cowork_operations(user_id, generation_id, beat_id, operation_id, actor_id, grant_id, grant_version)
            VALUES ($1, $2, $3, $4, $5, $6, $7::bigint)`,
          [uid, ctx.generation_id, v.beatId, operationId, actorId, grantId, grantVersion],
        );
        return { operationId };
      });
      return opDto(client, uid, r.operationId, { replay: r.replay, created: !r.replay });
    });
  }

  // Todo paso del colaborador sobre su operación: actor, permiso y versión del permiso son los persistidos al crearla. `before(ownerId)` corre
  // fuera de la transacción (límites externos). Un permiso retirado o cambiado cierra la operación; `apply` recibe la operación bloqueada.
  async function asCollaborator({ userId, grantId, operationId, era, epoch } = {}, apply, before = null) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    const actorId = requireUserId(userId);
    const owner = await ownerOf(pool, catalogConfig, actorId, grantId, 'received');
    let bound;
    try {
      bound = (
        await pool.query(
          `SELECT beat_id, grant_version::text AS grant_version FROM catalog_cowork_operations
            WHERE user_id = $1 AND operation_id = $2 AND actor_id = $3 AND grant_id = $4`,
          [owner, operationId, actorId, grantId],
        )
      ).rows[0];
    } catch (error) {
      throw sqlError(error);
    }
    if (!bound) throw notFound('operation');
    const plan = await requirePlan(resolveAccess, owner);
    if (before) await before(owner);
    return libraryTx.mutate(owner, { era, epoch }, async (tx) => {
      const { client, uid } = tx;
      try {
        await requireCoworkEditInTx(tx, { ...cowork, plan, actorId, grantId, grantVersion: bound.grant_version, beatId: bound.beat_id });
      } catch (error) {
        if (!['NOT_FOUND', 'VERSION_CONFLICT'].includes(error?.code)) throw error;
        await closeDelegated(tx, operationId);
        throw Object.assign(error, { commit: true });
      }
      const operation = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!operation) throw notFound('operation');
      await allowDelegated(client, operationId);
      return apply({ ...tx, actorId, operation });
    });
  }

  // Sin permiso la operación no se publicará nunca (FAILED). Lo que pudo llegar al proveedor queda para la reconciliación interna, que lo
  // registra sin instalarlo (C7.8: ni reenvío ni pérdida de la identidad de envío); las partes con recibo ya tienen su verificación en cola.
  async function closeDelegated({ client, uid, enqueue }, operationId) {
    await allowDelegated(client, operationId);
    const closed = await client.query(
      `UPDATE catalog_transfer_operations
        SET status = 'FAILED', completed_at = now(), last_error = 'COWORK_CLOSED'
        WHERE user_id = $1 AND operation_id = $2 AND status NOT IN ('COMMITTED', 'CANCELED', 'FAILED') RETURNING operation_id`,
      [uid, operationId],
    );
    if (!closed.rows.length) return;
    for (const p of await sentParts(client, uid, operationId)) {
      if (p.dispatch_state === 'DISPATCHED')
        await enqueue({
          jobId: partJobId('reconcile', operationId, p.part_key),
          kind: 'TRANSFER_RECONCILE',
          operationId,
          payload: { partKey: p.part_key },
        });
    }
  }
  // Una llamada sin colaborador (dueño o worker) sobre una operación delegada: con Cowork encendido no existe (404); apagado nadie podrá
  // instalarla, así que se cierra como un permiso retirado (FAILED, COWORK_CLOSED). → { status: el estado en que queda, changed }.
  const FINAL = Object.freeze(['COMMITTED', 'CANCELED', 'FAILED']);
  async function closeStranded(tx, o) {
    if (coworkOn) throw notFound('operation');
    if (FINAL.includes(o.status)) return { status: o.status, changed: false };
    await closeDelegated(tx, o.operation_id);
    return { status: 'FAILED', changed: true };
  }
  // El dueño no avanza la operación de un colaborador; el worker (con lease) solo verifica y reconcilia lo ya enviado.
  async function allowWorker(client, o, lease) {
    if (!o.delegated) return;
    if (!lease) throw notFound('operation');
    await allowDelegated(client, o.operation_id);
  }

  // Marca de despacho (gateway T11): evidencia de que se intentó el envío; sin ella un cancel es CANCELED limpio.
  async function markDispatched({ userId, era, epoch, operationId, partKey } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId) || typeof partKey !== 'string') throw inputInvalid('OPERATION_OR_PART');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => dispatchInTx(tx, operationId, partKey));
  }
  async function dispatchInTx({ client, uid, actorId }, operationId, partKey) {
    const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o || (o.delegated && !actorId)) throw notFound('operation');
    if (!['PREPARED', 'TRANSFERRING', 'VERIFYING'].includes(o.status))
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
    // C7.8: solo una parte con remitente fijado (ticket u operador) se despacha.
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
  // nunca pudo llegar al proveedor cambia de remitente con un random_id nuevo; una que pudo enviarse queda fijada a su bot (C7.8).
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
    // T12: hash calculado por el gateway sobre los bytes entregados al proveedor (nivel GATEWAY). No es verificación de bytes remotos.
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
      // Fencing atómico (T10): un worker con lease perdido/reasignado no persiste recibos; la fila del job queda bloqueada hasta el COMMIT.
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
      // Recibo de otra cuenta/vault/parte se rechaza: sender y chat deben coincidir con la identidad persistida (C7.5).
      if (receipt.senderId != null && !/^-?[0-9]{1,20}$/.test(String(receipt.senderId))) throw inputInvalid('RECEIPT_SENDER_ID');
      if (receipt.chatId != null && String(receipt.chatId) !== p.chat_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt chat does not match the operation chat', {});
      // T12: si la identidad persistida ya es un id numérico del proveedor (p. ej. MASTER asignado), el remitente del recibo debe coincidir.
      if (receipt.senderId != null && /^-?[0-9]{1,20}$/.test(p.sender_id) && String(receipt.senderId) !== p.sender_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt sender does not match the persisted sender identity', {});
      // Ola 2: un bot con id de Telegram conocido exige ese id en el recibo (en un cajón un canal no siempre muestra el remitente).
      if (p.bot_user_id != null && String(receipt.senderId ?? '') !== p.bot_user_id)
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'receipt sender does not match the bot bound to the part', {});
      if (p.receipt_hash) {
        if (p.receipt_hash === hash) return opDto(client, uid, operationId, { replay: true, partKey });
        throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'a different receipt was already recorded for this part', { partKey });
      }
      // Recibo tardío de una operación delegada ya cerrada (reconciliación): se registra para verificarlo, sin reabrirla.
      const late = !!o.delegated && !!lease && o.status === 'FAILED';
      if (!late && !['PREPARED', 'TRANSFERRING', 'VERIFYING', 'RECONCILE'].includes(o.status))
        throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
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
      if (!late && o.status !== 'VERIFYING')
        await client.query(`UPDATE catalog_transfer_operations SET status = 'VERIFYING' WHERE user_id = $1 AND operation_id = $2`, [
          uid,
          operationId,
        ]);
      // T10: el worker verifica con el proveedor fuera de SQL; el job nace en la misma transacción que el recibo.
      await enqueue({ jobId: partJobId('verify', operationId, partKey), kind: 'TRANSFER_VERIFY', operationId, payload: { partKey } });
      return opDto(client, uid, operationId, { replay: false, partKey });
    }
  }

  // Verificación del proveedor (gateway T11 / worker T10), independiente del recibo del cliente, con fencing de lease (C7.5, C8). La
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
        if (pending === 0 && ['VERIFYING', 'TRANSFERRING', 'PREPARED', 'RECONCILE'].includes(o.status))
          await client.query(`UPDATE catalog_transfer_operations SET status = 'READY' WHERE user_id = $1 AND operation_id = $2`, [
            uid,
            operationId,
          ]);
        await client.query('COMMIT');
        // Una operación ya cerrada conserva lo verificado sin instalarlo: nadie programa su commit.
        return { operationId, partKey, verified: true, replay: false, ready: pending === 0 && !['CANCELED', 'FAILED'].includes(o.status) };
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

  // ---------- POST /operations/:id/commit (idempotente; 202 | 200 | 409) ----------
  async function commitOperation({ userId, era, epoch, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => install(tx, operationId));
  }
  // `actorId` y `operation` solo llegan de asCollaborator: el colaborador autor de la versión y su operación ya bloqueada.
  async function install(tx, operationId) {
    const { client, ctx, uid, enqueue, publish, actorId, operation } = tx;
    const o = operation || (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o) throw notFound('operation');
    if (o.delegated && !actorId) {
      const { status } = await closeStranded(tx, o);
      throw Object.assign(new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${status}`, { status }), {
        commit: true,
      });
    }
    if (o.status === 'COMMITTED') return { status: 200, operation: await opDto(client, uid, operationId, { replay: true }) };
    if (['CANCELED', 'FAILED', 'CONFLICT', 'BLOCKED'].includes(o.status))
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
    const parts = (await client.query(PARTS_SQL, [uid, operationId])).rows;
    if (parts.some((p) => p.dispatch_state !== 'VERIFIED')) {
      // T10: el commit solicitado se completa por el worker cuando todas las partes estén verificadas (202 ahora).
      await enqueue({ jobId: `job-commit-${operationId}`, kind: 'TRANSFER_COMMIT', operationId, payload: { reason: 'CLIENT_COMMIT' } });
      return {
        status: 202,
        operation: await opDto(client, uid, operationId, {
          pending: parts.filter((p) => p.dispatch_state !== 'VERIFIED').map((p) => p.part_key),
        }),
      };
    }
    if (o.status !== 'READY')
      await client.query(`UPDATE catalog_transfer_operations SET status = 'READY' WHERE user_id = $1 AND operation_id = $2`, [
        uid,
        operationId,
      ]);
    const gen = o.generation_id;
    if (gen !== ctx.generation_id || o.authority_epoch !== ctx.authority_epoch)
      throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'operation belongs to a previous epoch/generation', {});
    const intent = JSON.parse(o.intent_json);
    // Revalidación: versión/estado, Access/cuota y reserva HELD (C7.6). Vencida no importa: comprobar aquí la cuota ES la readmisión
    // (subida larga, cliente suspendido o ausente); el barrido nunca toca lo verificado.
    if (o.kind === 'IMPORT') {
      const res = (
        await client.query('SELECT state FROM catalog_reservations WHERE user_id = $1 AND operation_id = $2 FOR UPDATE', [uid, operationId])
      ).rows[0];
      if (!res || res.state !== 'HELD')
        throw new CatalogQueryError('RESERVATION_INVALID', 409, 'reservation is not held', { state: res ? res.state : null });
      const access = await resolveAccess(uid);
      const c = (await client.query(USAGE_SQL, [uid])).rows[0];
      const used = c.a + c.t + c.p + (c.n - 1) - c.copies;
      if (access && access.maxBeats !== null && access.maxBeats !== undefined && used >= access.maxBeats + quotaExtra(intent)) {
        throw new CatalogQueryError('QUOTA_EXCEEDED', 409, 'library quota no longer admits this import', { used, max: access.maxBeats });
      }
    }
    // Barrera de mensajes (0092): los mensajes que se instalan y los vigentes del beat (que pasan al historial) se bloquean juntos, en
    // orden de chat y mensaje, antes de escribir; los triggers rechazan (BGN04) lo que esté en borrado y la instalación entera se deshace.
    if (catalogConfig?.historyEnabled === true) {
      await client.query(
        `SELECT catalog_lock_message(chat_id, message_id)
          FROM ( SELECT chat_id, provider_message_id AS message_id FROM catalog_operation_parts
            WHERE user_id = $1 AND operation_id = $2
            UNION SELECT m.chat_id, m.message_id FROM catalog_current_files f
            JOIN catalog_part_locations l USING (user_id, generation_id, file_id)
            JOIN catalog_media_objects m USING (user_id, object_id)
            WHERE f.user_id = $1 AND f.generation_id = $3 AND f.beat_id = $4 ) messages
          ORDER BY chat_id, message_id`,
        [uid, operationId, gen, o.beat_id],
      );
    }
    let beatVersion;
    let facetsBefore = [];
    let tagsChanged = false;
    let metadata = intent.metadata;
    let artworkUnlinked = null;
    if (o.kind === 'IMPORT') {
      // carrera entre importaciones simultáneas: la segunda en confirmar recibe NAME_TAKEN
      await assertNameFree(client, uid, gen, intent.metadata.name);
      const doc = nativeBeatDocument(o.beat_id, intent.metadata);
      const rows = beatRowsFromDoc(doc);
      await insertBeatDoc(client, [uid, gen, o.beat_id], rows, {
        manualRank: await prependRank(client, uid, gen),
        hasArtwork: parts.some((x) => x.slot_key === 'ARTWORK'),
      });
      beatVersion = '1';
    } else {
      const b = (
        await client.query(
          `SELECT state, version::text AS version FROM catalog_beats
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 FOR UPDATE`,
          [uid, gen, o.beat_id],
        )
      ).rows[0];
      if (!b || b.state !== 'ACTIVE')
        throw new CatalogQueryError('BEAT_NOT_ACTIVE', 409, 'beat is no longer ACTIVE', { state: b ? b.state : null });
      if (b.version !== o.expected_version) {
        // Conflicto: la versión ganadora no se sobrescribe; los objetos nuevos quedan sin vincular para resolución/cleanup (C7.6).
        await client.query(
          `UPDATE catalog_transfer_operations
            SET status = 'CONFLICT', last_error = 'VERSION_CONFLICT'
            WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId],
        );
        throw Object.assign(
          new CatalogQueryError('VERSION_CONFLICT', 409, 'beat version changed since the operation was created', {
            current_version: b.version,
            expected_version: o.expected_version,
          }),
          { commit: true },
        );
      }
      if (typeof intent.metadata?.name === 'string')
        await assertNameFree(client, uid, gen, intent.metadata.name, o.beat_id, { revealOwner: !o.delegated });
      // Ola 6: `metadata.artwork: null` retira la portada vigente en esta misma versión (como el PATCH: sale del slot, queda RETIRED y su
      // recorte se borra); el resto de los metadatos se aplica igual.
      if (metadata && 'artwork' in metadata) {
        const { artwork: _removed, ...rest } = metadata;
        artworkUnlinked =
          (
            await client.query(
              `SELECT file_id FROM catalog_current_files
                WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'`,
              [uid, gen, o.beat_id],
            )
          ).rows[0]?.file_id ?? null;
        metadata = artworkUnlinked ? { ...rest, crop: null } : Object.keys(rest).length ? rest : null;
      }
      const row =
        metadata || catalogConfig?.historyEnabled
          ? (
              await client.query(`SELECT legacy_json FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
                uid,
                gen,
                o.beat_id,
              ])
            ).rows[0]
          : null;
      const before = row && JSON.parse(row.legacy_json);
      if (catalogConfig?.historyEnabled === true) {
        const after = applyPatchToDoc(before, metadata || {}, { replace: true });
        const entry = history.change({ ...row, beat_id: o.beat_id, version: b.version }, after, [
          ...parts.map((p) => p.slot_key),
          ...(artworkUnlinked ? ['ARTWORK'] : []),
        ]);
        await history.archiveCurrentInTx(client, { uid, gen, changes: [entry], action: 'REPLACE', operationId, actor: actorId });
      }
      if (artworkUnlinked) {
        await client.query(
          `UPDATE catalog_file_versions
            SET status = 'RETIRED', retained_until = now() + interval '35 days'
            WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`,
          [uid, gen, artworkUnlinked],
        );
        await client.query(
          "DELETE FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'",
          [uid, gen, o.beat_id],
        );
      }
      if (metadata) {
        facetsBefore = await replaceBeatMetadata(client, uid, gen, o.beat_id, before, metadata);
        tagsChanged = true;
      }
      beatVersion = (
        await client.query(
          `UPDATE catalog_beats
            SET version = version + 1, updated_at = now(), has_artwork = ${artworkUnlinked ? '$4' : 'has_artwork OR $4'}
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS v`,
          [uid, gen, o.beat_id, parts.some((x) => x.slot_key === 'ARTWORK')],
        )
      ).rows[0].v;
    }
    // Instalación de vínculos: objetos verificados (PRESENT solo tras verificación del proveedor, NATIVO §7), partes, ubicaciones KNOWN, versiones
    // VERIFIED, slots actuales; anteriores RETIRED.
    const bySlot = new Map();
    for (const p of parts) {
      if (!bySlot.has(p.slot_key)) bySlot.set(p.slot_key, []);
      bySlot.get(p.slot_key).push(p);
    }
    const installed = [];
    for (const [slotKey, slotParts] of bySlot) {
      const first = slotParts.find((x) => x.part_index === 0) || slotParts[0];
      const fileId = fileIdOf(operationId, slotKey);
      const total = slotParts.reduce((n, x) => n + Number(x.verified_size), 0);
      await client.query(
        `INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime,
          size_bytes, declared_sha256, verified_sha256, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10,$11,'VERIFIED')
          ON CONFLICT (user_id, generation_id, file_id) DO UPDATE SET status = 'VERIFIED', size_bytes = EXCLUDED.size_bytes,
            verified_sha256 = EXCLUDED.verified_sha256`,
        [
          uid,
          gen,
          fileId,
          o.beat_id,
          first.role,
          legacyPathOf(slotKey),
          first.filename,
          first.mime,
          total,
          first.declared_sha256,
          slotParts.length === 1 ? first.verified_sha256 : null,
        ],
      );
      for (const p of slotParts) {
        const objectId = `tg:${p.chat_id}:${p.provider_message_id}`;
        // sender numérico del proveedor (recibo) — la identidad del bot de transporte no es un id de Telegram.
        const providerSender = (() => {
          try {
            const r = JSON.parse(p.receipt_json || '{}');
            return r && r.senderId != null && /^-?[0-9]{1,20}$/.test(String(r.senderId)) ? String(r.senderId) : null;
          } catch {
            return null;
          }
        })();
        await client.query(
          `INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id,
            verified_at, status)
            VALUES ($1, $2, 'telegram', $3, $4::bigint, $5, $6, now(), 'PRESENT')
            ON CONFLICT (user_id, object_id) DO UPDATE SET status = 'PRESENT',
              verified_at = now()${catalogConfig?.historyEnabled ? " WHERE catalog_media_objects.status NOT IN ('DELETING','DELETED')" : ''}`,
          [uid, objectId, p.chat_id, p.provider_message_id, p.provider_document_id, providerSender],
        );
        await client.query(
          `INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, plain_size, declared_sha256,
            verified_sha256)
            VALUES ($1,$2,$3,$4,$5::bigint,$6::bigint,$7,$8)
            ON CONFLICT DO NOTHING`,
          [uid, gen, fileId, p.part_index, p.verified_size, p.plain_size, p.declared_sha256, p.verified_sha256],
        );
        await client.query(
          `INSERT INTO catalog_part_locations(user_id, generation_id, file_id, part_index, location, reference_class, object_id,
            provider, locator, verification_level, checksum_sha256, verified_at)
            VALUES ($1,$2,$3,$4,'PRIMARY','KNOWN',$5,'telegram',$6,'PROVIDER',$7,now())
            ON CONFLICT DO NOTHING`,
          [uid, gen, fileId, p.part_index, objectId, `direct:${p.provider_message_id}`, p.verified_sha256],
        );
      }
      const prev = (
        await client.query(
          'SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = $4',
          [uid, gen, o.beat_id, slotKey],
        )
      ).rows[0];
      if (prev && prev.file_id !== fileId) {
        await client.query(
          `UPDATE catalog_file_versions
            SET status = 'RETIRED', retained_until = now() + interval '35 days'
            WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`,
          [uid, gen, prev.file_id],
        );
        await client.query(
          `UPDATE catalog_current_files SET file_id = $5
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = $4`,
          [uid, gen, o.beat_id, slotKey, fileId],
        );
      } else if (!prev) {
        await client.query(
          'INSERT INTO catalog_current_files(user_id, generation_id, beat_id, slot_key, file_id) VALUES ($1,$2,$3,$4,$5)',
          [uid, gen, o.beat_id, slotKey, fileId],
        );
      }
      installed.push({ slotKey, fileId, retired: prev && prev.file_id !== fileId ? prev.file_id : null });
    }
    // Ola 2: cada archivo instalado recibe la clave preparada con la operación; los cajones cuentan sus objetos y bytes guardados (cifrados).
    await fileKeysMod.installKeysAtCommit(client, {
      userId: uid,
      operationId,
      generationId: gen,
      files: installed.map((i) => ({ slotKey: i.slotKey, fileId: i.fileId, beatId: o.beat_id })),
    });
    const stored = new Map();
    for (const p of parts) {
      const s = stored.get(p.chat_id) || { chatId: p.chat_id, objects: 0, bytes: 0 };
      s.objects++;
      s.bytes += Number(p.verified_size);
      stored.set(p.chat_id, s);
    }
    await requireDrawers().recordStored(client, [...stored.values()]);
    // Contadores, reserva consumida una vez, revisión, evento y resultado en la misma transacción.
    const { revision } = await publish({ counters: o.kind === 'IMPORT' ? { active: 1, pending: -1 } : { active: 0, pending: 0 } });
    if (o.kind === 'IMPORT')
      await client.query(
        "UPDATE catalog_reservations SET state = 'CONSUMED', resolved_at = now() WHERE user_id = $1 AND operation_id = $2",
        [uid, operationId],
      );
    // Ola 8 (0113): subir un beat puede cumplir metas de la foto de perfil de quien lo subió (el colaborador, si es delegada): las que ya
    // cumple se regalan en esta misma transacción (look_reach_due, la misma regla que /me). Idempotente; sin metas no hace nada.
    if (o.kind === 'IMPORT') await client.query('SELECT look_reach_due($1)', [o.delegated && actorId ? actorId : uid]);
    const {
      eventSeqs: [eventSeq],
    } = await publish({
      events: [
        {
          kind: 'BEAT_PATCHED',
          beatId: o.beat_id,
          version: beatVersion,
          operationId,
          payload: { kind: o.kind, slots: installed.map((i) => i.slotKey), ...(artworkUnlinked ? { artworkUnlinked } : {}) },
        },
      ],
    });
    if (o.kind === 'IMPORT' || (o.kind === 'REPLACE' && tagsChanged)) {
      // Grupos del beat (IMPORT: nuevo; REPLACE: reescritos) y facetas por delta en la misma transacción, bajo el lock de
      // biblioteca tomado por requireLibraryForMutation (ver facets.js). Sin recuento completo del grupo.
      await refreshBeatTagFacets(client, uid, gen, [o.beat_id], facetsBefore, revision);
    }
    const result = { beatId: o.beat_id, version: beatVersion, revision, installed, eventSeq };
    await client.query(
      `UPDATE catalog_transfer_operations
        SET status = 'COMMITTED', result_json = $3, completed_at = now()
        WHERE user_id = $1 AND operation_id = $2`,
      [uid, operationId, canonicalJson(result)],
    );
    return { status: 200, operation: await opDto(client, uid, operationId, { replay: false }) };
  }

  // Partes que pudieron llegar al proveedor (C7.8); vacío = ninguna.
  const sentParts = async (client, uid, operationId) => (await client.query(SENT_PARTS_SQL, [uid, operationId])).rows;
  // Fin sin instalar nada: CANCELED, la plaza vuelve a la cuota y las versiones STAGED se retiran.
  async function endCanceled(client, uid, o, { lastError = null, reservationState = 'RELEASED' } = {}) {
    await client.query(
      `UPDATE catalog_transfer_operations
        SET status = 'CANCELED', last_error = coalesce($3, last_error), completed_at = now()
        WHERE user_id = $1 AND operation_id = $2`,
      [uid, o.operation_id, lastError],
    );
    const r = await client.query(
      `UPDATE catalog_reservations SET state = $3, resolved_at = now()
        WHERE user_id = $1 AND operation_id = $2 AND state = 'HELD' RETURNING reservation_id`,
      [uid, o.operation_id, reservationState],
    );
    if (r.rows.length)
      await client.query('UPDATE catalog_libraries SET pending_count = pending_count - 1, updated_at = now() WHERE user_id = $1', [uid]);
    await client.query(
      `UPDATE catalog_file_versions SET status = 'RETIRED'
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND status = 'STAGED' AND file_id LIKE $4`,
      [uid, o.generation_id, o.beat_id, `${fileIdPrefix(o.operation_id)}%`],
    );
  }

  // ---------- POST /operations/:id/cancel ----------
  async function cancelOperation({ userId, era, epoch, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => cancel(tx, operationId));
  }
  async function cancel(tx, operationId) {
    const { client, uid, enqueue, actorId, operation } = tx;
    const o = operation || (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o) throw notFound('operation');
    if (o.delegated && !actorId) {
      const { changed } = await closeStranded(tx, o);
      return opDto(client, uid, operationId, { changed });
    }
    if (o.status === 'COMMITTED')
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, 'a committed operation cannot be cancelled', { status: o.status });
    if (['CANCELED', 'FAILED'].includes(o.status)) return opDto(client, uid, operationId, { changed: false });
    // Lo verificado ya no es dudoso: cancelar solo deja de instalarlo (la parte conserva su evidencia).
    const uncertain = (await sentParts(client, uid, operationId)).filter((p) => p.dispatch_state !== 'VERIFIED');
    if (uncertain.length && !(o.status === 'RECONCILE' && o.last_error === CANCEL_AFTER_DISPATCH)) {
      // Pudo haber envío: RECONCILE con objetos retenidos; la reserva sigue HELD hasta resolver (nada se borra, C7).
      await client.query(
        "UPDATE catalog_transfer_operations SET status = 'RECONCILE', last_error = $3 WHERE user_id = $1 AND operation_id = $2",
        [uid, operationId, CANCEL_AFTER_DISPATCH],
      );
      // Reconciliación de cada parte que pudo enviarse y aún no está verificada (nunca reenvío automático). Si su trabajo ya existía y
      // se había parado, vuelve a la cola.
      for (const { part_key: partKey } of uncertain) {
        const jobId = partJobId('reconcile', operationId, partKey);
        await enqueue({ jobId, kind: 'TRANSFER_RECONCILE', operationId, payload: { partKey } });
        await queue.wake(client, jobId);
      }
      return opDto(client, uid, operationId, { changed: true });
    }
    if (uncertain.length) return opDto(client, uid, operationId, { changed: false });
    await endCanceled(client, uid, o);
    return opDto(client, uid, operationId, { changed: true });
  }
  // El proveedor no permite buscar si un envío incierto llegó, así que esperar más no lo aclara: lo que el usuario canceló termina CANCELED y
  // devuelve su plaza. Las partes conservan la identidad y el recibo del envío; no se reenvía ni se borra nada. → ¿la operación ya terminó?
  async function finishCancelled({ userId, era, epoch, operationId, lease } = {}) {
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const job = (
        await client.query(`SELECT state, lease_owner, lease_generation::text AS g FROM catalog_jobs WHERE job_id = $1 FOR UPDATE`, [
          lease.jobId,
        ])
      ).rows[0];
      if (!job || job.state !== 'LEASED' || job.lease_owner !== lease.owner || job.g !== String(lease.generation)) {
        throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker lease: cancellation not finished', { job_id: lease.jobId });
      }
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (['CANCELED', 'FAILED'].includes(o.status)) return true;
      if (o.status !== 'RECONCILE' || o.last_error !== CANCEL_AFTER_DISPATCH) return false;
      await allowWorker(client, o, lease);
      await endCanceled(client, uid, o);
      return true;
    });
  }

  // ---------- barrido del worker: importaciones abandonadas ----------
  // Reserva vencida (nadie la renovó) y ninguna parte pudo llegar al proveedor → CANCELED con la plaza liberada (reserva EXPIRED). Lo que
  // pudo enviarse no se toca: queda para la reconciliación (C7.8). Cada operación en su propia transacción corta, con el lock de su
  // biblioteca y re-comprobación; sin red. Con una restauración sin reconciliar no se barre nada (mismo cierre que el reclamo de jobs).
  // Solo bibliotecas que libraryTx.mutate admite (POSTGRES, IDLE, sin cuarentena): una congelada no ocupa el lote en cada pasada.
  async function expireAbandonedImports({ limit = 20 } = {}) {
    const n = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 1));
    let rows;
    try {
      rows = (
        await pool.query(
          `SELECT r.user_id, r.operation_id, l.authority_era::text AS era,
            l.authority_epoch::text AS epoch FROM catalog_libraries l
            JOIN catalog_reservations r ON r.user_id = l.user_id AND r.state = 'HELD' AND r.expires_at <= now()
            JOIN catalog_transfer_operations o ON o.user_id = r.user_id AND o.operation_id = r.operation_id
              AND o.status IN ('PREPARED', 'TRANSFERRING')
            WHERE l.pending_count > 0 AND l.authority = 'POSTGRES' AND l.migration_state = 'IDLE'
              AND NOT EXISTS (SELECT 1 FROM control_plane_flush_quarantine q
                WHERE q.user_id = l.user_id AND q.resolved_at IS NULL)
              AND NOT EXISTS (SELECT 1 FROM catalog_operation_parts p
                WHERE p.user_id = o.user_id AND p.operation_id = o.operation_id AND ${PART_MAY_HAVE_SENT_SQL})
              AND NOT EXISTS (SELECT 1 FROM catalog_restore_runs x WHERE x.status <> 'RECONCILED')
            ORDER BY r.expires_at LIMIT $1`,
          [n],
        )
      ).rows;
    } catch (error) {
      throw sqlError(error);
    }
    const out = { expired: 0, skipped: 0, failed: 0 };
    for (const row of rows) {
      try {
        const done = await libraryTx.mutate(row.user_id, { era: row.era, epoch: row.epoch }, async ({ client, uid }) => {
          const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, row.operation_id])).rows[0];
          if (!o || !['PREPARED', 'TRANSFERRING'].includes(o.status)) return false;
          const held =
            (
              await client.query(
                `SELECT 1 FROM catalog_reservations
                  WHERE user_id = $1 AND operation_id = $2 AND state = 'HELD' AND expires_at <= now() FOR UPDATE`,
                [uid, row.operation_id],
              )
            ).rows.length > 0;
          if (!held || (await sentParts(client, uid, row.operation_id)).length) return false; // renovada o con un envío nuevo entre medias
          await endCanceled(client, uid, o, { lastError: 'RESERVATION_EXPIRED', reservationState: 'EXPIRED' });
          return true;
        });
        out[done ? 'expired' : 'skipped']++;
      } catch {
        out.failed++;
      } // biblioteca congelada, época cambiada o fallo puntual: la próxima pasada lo reintenta
    }
    return out;
  }

  // ---------- reservas: renovar (15 min, máximo 24 h); vencida, el commit vuelve a comprobar la cuota (no hay readmisión aparte) ----------
  async function renewReservation({ userId, era, epoch, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const res = (
        await client.query(
          `SELECT reservation_id, state, expires_at <= now() AS expired, max_until <= now() AS capped
            FROM catalog_reservations
            WHERE user_id = $1 AND operation_id = $2 FOR UPDATE`,
          [uid, operationId],
        )
      ).rows[0];
      if (!res) throw notFound('reservation');
      if (res.state !== 'HELD')
        throw new CatalogQueryError('RESERVATION_INVALID', 409, `reservation is ${res.state}`, { state: res.state });
      if (res.capped) throw new CatalogQueryError('RESERVATION_EXPIRED', 409, 'reservation reached its 24 h maximum');
      if (res.expired) throw new CatalogQueryError('RESERVATION_EXPIRED', 409, 'reservation expired');
      await client.query(
        `UPDATE catalog_reservations
          SET expires_at = least(now() + make_interval(secs => $3), max_until), renewals = renewals + 1
          WHERE user_id = $1 AND reservation_id = $2`,
        [uid, res.reservation_id, RESERVATION_TTL_MS / 1000],
      );
      return opDto(client, uid, operationId, { renewed: true });
    });
  }
  // `discardable`: cancelarla ahora la termina CANCELED sin efecto en el proveedor (ninguna parte pudo enviarse); el cliente la descarta al
  // volver a añadir el beat. Solo se consulta en los estados donde puede ser cierto (no en el sondeo de VERIFYING/READY del commit).
  async function getOperation({ userId, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.status(userId, async ({ client, uid }) => {
      const dto = await opDto(client, uid, operationId);
      return { ...dto, discardable: DISCARDABLE_STATUSES.includes(dto.status) && !(await sentParts(client, uid, operationId)).length };
    });
  }

  // ---------- Jobs C8 (primitivas; el bucle es T10) ----------
  async function enqueueJob({ userId, kind, operationId = null, payload = {}, jobId = `job-${randomUUID()}` } = {}) {
    const uid = requireUserId(userId);
    if (!['TRANSFER_VERIFY', 'TRANSFER_COMMIT', 'TRANSFER_RECONCILE', 'QUERY_SET_BUILD', 'OPERATION_STEP', 'PURGE'].includes(kind))
      throw inputInvalid('JOB_KIND');
    try {
      await libraryTx.enqueueAutocommit(uid, { jobId, kind, operationId, payload, onConflict: 'fail' });
      return { jobId };
    } catch (error) {
      throw sqlError(error);
    }
  }
  // El trabajo que espera (o quedó parado) se intenta ya: lo que esperaba acaba de llegar.
  async function wakeJob({ jobId } = {}) {
    try {
      return await queue.wake(pool, jobId);
    } catch (error) {
      throw sqlError(error);
    }
  }
  const claimJobs = (h) => retryDeadlock(() => claimOnce(h));
  async function claimOnce({ owner, limit = JOB_CLAIM_MAX, leaseMs = JOB_LEASE_MS, kinds = null } = {}) {
    if (typeof owner !== 'string' || !owner) throw inputInvalid('OWNER');
    const n = Math.min(JOB_CLAIM_MAX, Math.max(1, limit));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        const params = [n];
        let kindSql = '';
        if (kinds) {
          params.push(kinds);
          kindSql = ' AND kind = ANY($2::text[])';
        }
        // T12: paréntesis explícitos; sin ellos el filtro de tipos solo aplicaba a los leases vencidos y un claim por tipo reclamaba cualquier
        // QUEUED. T19-N: una corrida de restore sin reconciliar (HELD/BLOCKED) apaga el reclamo de jobs en toda la instancia (§11: workers apagados).
        // Por turnos entre bibliotecas: dentro de una, por orden de llegada; lo que ya tiene en marcha le gasta turno. A igual turno decide el azar:
        // con la antigüedad, dos lotes grandes dejarían esperando a quien acaba de subir un beat. `ready` se repite sobre la fila bloqueada
        // porque otro worker puede haberla tomado entre la lectura y el bloqueo.
        const ready = "((state = 'QUEUED' AND next_attempt_at <= now()) OR (state = 'LEASED' AND lease_until <= now()))";
        const picked = (
          await client.query(
            `WITH busy AS ( SELECT user_id, count(*) AS running FROM catalog_jobs
              WHERE state = 'LEASED' AND lease_until > now()
              GROUP BY user_id ),
              queue AS ( SELECT q.job_id,
                coalesce(b.running, 0) + row_number() OVER (PARTITION BY q.user_id
                  ORDER BY q.next_attempt_at, q.created_at) AS turn
                FROM (SELECT job_id, user_id, next_attempt_at, created_at FROM catalog_jobs WHERE ${ready}${kindSql}) q
                LEFT JOIN busy b USING (user_id) ) SELECT job_id
              FROM catalog_jobs
              JOIN queue USING (job_id)
              WHERE ${ready} AND NOT EXISTS (SELECT 1 FROM catalog_restore_runs r WHERE r.status <> 'RECONCILED')
              ORDER BY turn, random() LIMIT $1 FOR UPDATE OF catalog_jobs SKIP LOCKED`,
            params,
          )
        ).rows.map((r) => r.job_id);
        const claimed = [];
        for (const jobId of picked) {
          const r = await client.query(
            `UPDATE catalog_jobs
              SET state = 'LEASED', lease_owner = $2, lease_generation = lease_generation + 1,
                lease_until = now() + make_interval(secs => $3), attempts = attempts + 1
              WHERE job_id = $1
              RETURNING job_id, user_id, kind, operation_id, payload_json, lease_generation::text AS lease_generation,
                lease_until, attempts`,
            [jobId, owner, leaseMs / 1000],
          );
          const j = r.rows[0];
          claimed.push({
            jobId: j.job_id,
            userId: j.user_id,
            kind: j.kind,
            operationId: j.operation_id,
            payload: JSON.parse(j.payload_json),
            lease: { owner, generation: j.lease_generation, until: j.lease_until },
            attempts: j.attempts,
          });
        }
        await client.query('COMMIT'); // COMMIT y release antes de ejecutar (C8)
        return claimed;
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
  // Un cambio en un trabajo que solo vale mientras el arriendo siga siendo de este worker (fencing por owner + generación).
  async function whileLeased({ jobId, lease }, set, fenced, extra = []) {
    try {
      const { rows } = await pool.query(
        `UPDATE catalog_jobs SET ${set}
          WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $2 AND lease_generation = $3::bigint RETURNING lease_until`,
        [jobId, lease.owner, lease.generation, ...extra],
      );
      if (!rows.length) throw new CatalogQueryError('LEASE_FENCED', 409, fenced, { job_id: jobId });
      return rows[0];
    } catch (error) {
      throw sqlError(error);
    }
  }
  // Renovación en transacción independiente.
  async function renewJobLease({ jobId, lease, leaseMs = JOB_LEASE_MS } = {}) {
    const row = await whileLeased({ jobId, lease }, 'lease_until = now() + make_interval(secs => $4)', 'lease is no longer owned', [
      leaseMs / 1000,
    ]);
    return { jobId, until: row.lease_until };
  }
  async function completeJob({ jobId, lease } = {}) {
    await whileLeased(
      { jobId, lease },
      "state = 'DONE', completed_at = now(), lease_owner = NULL, lease_until = NULL",
      'stale worker: completion ignored',
    );
    return { jobId, state: 'DONE' };
  }
  // Fallo: transitorio → backoff exponencial con jitter (≤15 min; FLOOD_WAIT/Retry-After manda si es mayor); 8 transitorios → BLOCKED; permanente →
  // BLOCKED inmediato.
  function backoffMs(attempts, retryAfterMs = 0, jitter = Math.random) {
    const base = Math.min(JOB_BACKOFF_MAX_MS, 1000 * 2 ** Math.min(attempts, 10));
    const withJitter = Math.round(base * (0.5 + jitter() * 0.5));
    return Math.max(withJitter, retryAfterMs);
  }
  // `waited`: su biblioteca estaba ocupada; no es un fallo: vuelve a su sitio en la cola sin gastar intento.
  const failJob = (h) => retryDeadlock(() => failOnce(h));
  async function failOnce({
    jobId,
    lease,
    error,
    transient = true,
    retryAfterMs = 0,
    waited = false,
    maxAttempts = JOB_TRANSIENT_FAILURES_TO_BLOCK,
  } = {}) {
    // Fencing atómico: lectura y actualización en una transacción con el job bloqueado (FOR UPDATE) y el lease repetido en el WHERE del UPDATE.
    let client = null;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const j = (
        await client.query(
          `SELECT attempts, user_id, kind, operation_id FROM catalog_jobs
            WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $2 AND lease_generation = $3::bigint FOR UPDATE`,
          [jobId, lease.owner, lease.generation],
        )
      ).rows[0];
      if (!j) throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker: failure ignored', { job_id: jobId });
      const blocked = !waited && (!transient || j.attempts >= maxAttempts);
      const delay = waited ? 0 : backoffMs(j.attempts, retryAfterMs);
      const r = await client.query(
        `UPDATE catalog_jobs
          SET state = $2, lease_owner = NULL, lease_until = NULL, last_error = $3, next_attempt_at = CASE
            WHEN $7::int = 1 THEN next_attempt_at ELSE now() + make_interval(secs => $4) END, attempts = attempts - $7::int
          WHERE job_id = $1 AND state = 'LEASED' AND lease_owner = $5 AND lease_generation = $6::bigint
          RETURNING state, next_attempt_at`,
        [
          jobId,
          blocked ? 'BLOCKED' : 'QUEUED',
          String(error ?? '').slice(0, 1000),
          delay / 1000,
          lease.owner,
          lease.generation,
          waited ? 1 : 0,
        ],
      );
      if (!r.rows.length) throw new CatalogQueryError('LEASE_FENCED', 409, 'stale worker: failure ignored', { job_id: jobId });
      if (blocked && j.kind === 'OPERATION_STEP' && j.operation_id) {
        await client.query(
          `UPDATE catalog_operations SET status = 'BLOCKED'
            WHERE user_id = $1 AND operation_id = $2 AND status IN ('QUEUED', 'RUNNING')`,
          [j.user_id, j.operation_id],
        );
      }
      await client.query('COMMIT');
      return { jobId, state: r.rows[0].state, nextAttemptAt: r.rows[0].next_attempt_at, delayMs: delay };
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      throw sqlError(error);
    } finally {
      client?.release();
    }
  }

  return Object.freeze({
    createOperation,
    markDispatched,
    bindSender,
    bindSenderInTx,
    putReceipt: (h) => putReceipt(h),
    recordVerification,
    commitOperation,
    cancelOperation,
    finishCancelled,
    renewReservation,
    expireAbandonedImports,
    getOperation,
    // Ola 6 · S8: las mismas operaciones para un colaborador (h lleva además grantId); null con Cowork apagado. asCollaborator, dispatchInTx y
    // putReceiptInTx son para direct.js (ticket y recibo dentro de la misma transacción autorizada).
    cowork: coworkOn
      ? Object.freeze({
          createOperation: createCoworkOperation,
          getOperation: (h) => asCollaborator(h, (tx) => opDto(tx.client, tx.uid, h.operationId)),
          commitOperation: (h) => asCollaborator(h, (tx) => install(tx, h.operationId)),
          cancelOperation: (h) => asCollaborator(h, (tx) => cancel(tx, h.operationId)),
          asCollaborator,
          dispatchInTx,
          putReceiptInTx: (tx, h) => putReceipt(h, tx),
        })
      : null,
    enqueueJob,
    wakeJob,
    claimJobs,
    renewJobLease,
    completeJob,
    failJob,
    backoffMs,
    limits: Object.freeze({
      RESERVATION_TTL_MS,
      RESERVATION_MAX_MS,
      JOB_LEASE_MS,
      JOB_CLAIM_MAX,
      JOB_BACKOFF_MAX_MS,
      JOB_TRANSIENT_FAILURES_TO_BLOCK,
      PARTS_MAX,
    }),
  });
}

function buildCatalogOperations(options = null) {
  return options && options.pool && options.authority && options.resolveAccess ? createCatalogOperations(options) : null;
}

module.exports = {
  RESERVATION_TTL_MS,
  RESERVATION_MAX_MS,
  JOB_LEASE_MS,
  JOB_CLAIM_MAX,
  JOB_BACKOFF_MAX_MS,
  JOB_TRANSIENT_FAILURES_TO_BLOCK,
  PARTS_MAX,
  UNBOUND,
  PART_MAY_HAVE_SENT_SQL,
  randomInt64String,
  int64,
  legacyPathOf,
  prependRank,
  validateIntent,
  validateParts,
  nativeBeatDocument,
  createCatalogOperations,
  buildCatalogOperations,
};
