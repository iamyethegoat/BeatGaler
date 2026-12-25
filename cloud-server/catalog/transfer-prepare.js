'use strict';
// Preparar una transferencia: del cuerpo de la petición a la operación PREPARED con su identidad de envío, sus claves y su reserva.

const { requireUserId } = require('./contract');
const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { COWORK, expectedVersion: requireVersion } = require('./history-contract');
const { ownerOf, requirePlan, requireCoworkEditInTx } = require('./cowork-access');
const { coworkOnceInTx } = require('./cowork');
const { assertNameFree } = require('./name-uniqueness');
const fileKeysMod = require('./file-keys');
const { validateIntent } = require('./transfer-intent');
const {
  RESERVATION_TTL_MS,
  RESERVATION_MAX_MS,
  UNBOUND,
  randomInt64String,
  fileIdOf,
  legacyPathOf,
  USAGE_SQL,
  quotaExtra,
  opDto,
} = require('./transfer-rows');

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function createTransferPrepare({
  pool,
  catalogConfig,
  cowork,
  resolveAccess,
  randomUUID,
  randomBytes,
  fileKeys,
  libraryTx,
  requireDrawers,
}) {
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

  return { createOperation, createCoworkOperation };
}

module.exports = { createTransferPrepare };
