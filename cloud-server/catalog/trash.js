'use strict';
// Papelera: enviar y restaurar beats en lotes atómicos.

const { canonicalJson, sha256Hex } = require('./authority');
const { BATCH_MAX, BODY_BATCH_BYTES } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { VERSION_RE } = require('./inputs');
const facets = require('./facets');
const { assertNameFree } = require('./name-uniqueness');
const { idempotency } = require('./operation-log');
const { lockBeats } = require('./beat-edit');

const TRASH_RETENTION_DAYS = 14;
const RANK_STEP = 1000n;

// ---------- trash / restore (lote ≤50 atómico) ----------
function parseBatch(items) {
  if (!Array.isArray(items) || items.length < 1) throw inputInvalid('BATCH_EMPTY');
  if (items.length > BATCH_MAX) throw inputInvalid('BATCH_TOO_LARGE', { max: BATCH_MAX });
  if (Buffer.byteLength(JSON.stringify(items), 'utf8') > BODY_BATCH_BYTES)
    throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'batch exceeds 256 KiB', { max_bytes: BODY_BATCH_BYTES });
  const out = [];
  const seen = new Set();
  for (const it of items) {
    if (!it || typeof it.beatId !== 'string' || !it.beatId) throw inputInvalid('BATCH_ITEM');
    const ev = String(it.expectedVersion ?? '');
    if (!VERSION_RE.test(ev)) throw inputInvalid('EXPECTED_VERSION', { beatId: it.beatId });
    if (seen.has(it.beatId)) throw inputInvalid('BATCH_DUPLICATE', { beatId: it.beatId });
    seen.add(it.beatId);
    out.push({ beatId: it.beatId, expectedVersion: ev });
  }
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.beatId), Buffer.from(b.beatId)));
}

function createTrash({ libraryTx, randomUUID, recordOperation }) {
  async function trashOne(client, uid, gen, row) {
    const pos = (
      await client.query(
        'SELECT coalesce(max(export_position), -1) + 1 AS p FROM catalog_trash_entries WHERE user_id = $1 AND generation_id = $2',
        [uid, gen],
      )
    ).rows[0].p;
    const trashId = `trash-${randomUUID()}`;
    const r = await client.query(
      `UPDATE catalog_beats SET state = 'TRASH', version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, row.beat_id],
    );
    // Sale de su carpeta y pasa a PRIVATE (restaurarlo no lo vuelve a publicar).
    await client.query(
      `UPDATE catalog_beat_sharing
        SET privacy = 'PRIVATE', folder_id = NULL, version = version + 1, updated_at = now()
        WHERE owner_user_id = $1 AND beat_id = $2 AND (privacy <> 'PRIVATE' OR folder_id IS NOT NULL)`,
      [uid, row.beat_id],
    );
    await client.query(
      `INSERT INTO catalog_trash_entries(user_id, generation_id, beat_id, beat_state, wrapper_present, trash_id, trashed_at,
        purge_after, wrapper_json, export_position)
        VALUES ($1, $2, $3, 'TRASH', true, $4, now(), now() + make_interval(days => ${TRASH_RETENTION_DAYS}), $5, $6)`,
      [uid, gen, row.beat_id, trashId, canonicalJson({ trash_id: trashId }), pos],
    );
    return r.rows[0].version;
  }
  async function restoreOne(client, uid, gen, row) {
    // Restaurar no puede crear un duplicado de un beat ACTIVO: se rechaza con NAME_TAKEN (renombra el beat activo o el de la papelera antes).
    await assertNameFree(client, uid, gen, JSON.parse(row.legacy_json).name, row.beat_id);
    const tomb = await client.query(`SELECT 1 FROM catalog_tombstones WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
      uid,
      gen,
      row.beat_id,
    ]);
    if (tomb.rows.length) throw new CatalogQueryError('PURGE_PENDING', 409, 'beat has a tombstone', { beatId: row.beat_id });
    const maxRank = (
      await client.query(
        `SELECT coalesce(max(manual_rank), 0)::text AS r FROM catalog_beats
          WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE'`,
        [uid, gen],
      )
    ).rows[0].r;
    const rank = (BigInt(maxRank) + RANK_STEP).toString();
    await client.query(`DELETE FROM catalog_trash_entries WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
      uid,
      gen,
      row.beat_id,
    ]);
    const r = await client.query(
      `UPDATE catalog_beats
        SET state = 'ACTIVE', manual_rank = $4::numeric, version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, row.beat_id, rank],
    );
    return r.rows[0].version;
  }
  async function transitionBatch({ userId, era, epoch, idempotencyKey, items } = {}, mode) {
    const batch = parseBatch(items);
    const payload = { kind: mode, items: batch };
    const hash = sha256Hex(canonicalJson(payload));
    const from = mode === 'TRASH' ? 'ACTIVE' : 'TRASH';
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, publish }) => {
      const gen = ctx.generation_id;
      const replay = await idempotency(client, uid, idempotencyKey, hash);
      if (replay) return { ...replay.result, replay: true, operationId: replay.operationId };
      const rows = await lockBeats(
        client,
        uid,
        gen,
        batch.map((b) => b.beatId),
      );
      const byId = new Map(rows.map((r) => [r.beat_id, r]));
      const conflicts = [];
      for (const it of batch) {
        const row = byId.get(it.beatId);
        if (!row || row.state === 'PURGED') conflicts.push({ beatId: it.beatId, reason: 'NOT_FOUND' });
        else if (row.version !== it.expectedVersion)
          conflicts.push({ beatId: it.beatId, reason: 'VERSION_CONFLICT', currentVersion: row.version });
        else if (row.state !== from)
          conflicts.push({ beatId: it.beatId, reason: row.state === 'PURGING' ? 'PURGE_PENDING' : 'STATE_CONFLICT', state: row.state });
      }
      if (conflicts.length)
        throw new CatalogQueryError('VERSION_CONFLICT', 409, `${mode.toLowerCase()} batch rejected: no item was applied`, { conflicts });
      const results = [];
      const ids = batch.map((b) => b.beatId);
      // Facetas por delta: los grupos NO se reescriben; state/manual_rank siguen al beat por la FK ON UPDATE CASCADE (0026).
      const facetsBefore = await facets.snapshotGroups(client, uid, gen, ids);
      for (const it of batch) {
        const version =
          mode === 'TRASH'
            ? await trashOne(client, uid, gen, byId.get(it.beatId))
            : await restoreOne(client, uid, gen, byId.get(it.beatId));
        results.push({ beatId: it.beatId, version });
      }
      const n = batch.length;
      const { revision } = await publish({ counters: mode === 'TRASH' ? { active: -n, trash: n } : { active: n, trash: -n } });
      await facets.applyFacetDelta(client, uid, gen, facetsBefore, await facets.snapshotGroups(client, uid, gen, ids), revision);
      const kind = mode === 'TRASH' ? 'BEAT_TRASHED' : 'BEAT_RESTORED';
      await publish({ events: results.map(({ beatId, version }) => ({ kind, beatId, version })) });
      const result = { items: results, revision };
      const operationId = await recordOperation(client, uid, ctx, { kind: mode, key: idempotencyKey, hash, payload, result });
      return { ...result, replay: false, operationId };
    });
  }
  const trashBeats = (a) => transitionBatch(a, 'TRASH');
  const restoreBeats = (a) => transitionBatch(a, 'RESTORE');

  return { trashOne, restoreOne, trashBeats, restoreBeats };
}

module.exports = { TRASH_RETENTION_DAYS, createTrash };
