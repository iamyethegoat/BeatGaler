'use strict';
// Selección en el servidor: qué beats de un conjunto están marcados, por un registro de operaciones con versión.

const { canonicalJson, sha256Hex } = require('./authority');
const { ID_RE, CLIENT_KEY_RE, BATCH_MAX } = require('./contract');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { SORTS } = require('./list-request');
const { TUPLES } = require('./list-sql');
const { requireIdempotencyKey } = require('./requests');

// ---------- selección (C12-r4 §4): SQL compartido ----------
const SELECTION_SQL = `SELECT s.selection_id, s.set_id, s.generation_id, s.sort, s.default_selected,
  s.selection_version::text AS selection_version, s.status, s.owner_consumer_id,
  s.selected_count::text AS selected_count, s.base_revision::text AS base_revision
  FROM catalog_selections s
  WHERE s.user_id = $1 AND s.selection_id = $2`;
const selectionDto = (s, extra = {}) => ({
  selectionId: s.selection_id,
  setId: s.set_id,
  sort: s.sort,
  defaultSelected: s.default_selected,
  selectionVersion: s.selection_version,
  status: s.status,
  count: Number(s.selected_count),
  baseRevision: s.base_revision,
  ...extra,
});
// Predicado SQL "miembro m seleccionado" según el log de operaciones (última op que lo cubre, si no default). Alias m = catalog_query_members.
function selectedPredicateSql(sort, params, selParam) {
  const tuple = TUPLES[sort].join(', ');
  const tupleOf = (alias) => TUPLES[sort].map((c) => c.replace(/\bb\./g, `${alias}.`)).join(', ');
  return `coalesce((SELECT o.kind IN ('INCLUDE_IDS', 'INCLUDE_RANGE') FROM catalog_selection_ops o
    WHERE o.user_id = m.user_id AND o.selection_id = ${selParam}
      AND ( o.kind = 'CLEAR'
        OR (o.kind IN ('INCLUDE_IDS', 'EXCLUDE_IDS')
          AND EXISTS (SELECT 1 FROM catalog_selection_op_ids i
            WHERE i.user_id = o.user_id AND i.selection_id = o.selection_id AND i.op_seq = o.op_seq
              AND i.beat_id = m.beat_id))
        OR (o.kind IN ('INCLUDE_RANGE', 'EXCLUDE_RANGE')
          AND ROW(${tuple}) >= (SELECT ${tupleOf('f')} FROM catalog_beats f
            WHERE f.user_id = b.user_id AND f.generation_id = b.generation_id AND f.beat_id = o.from_beat_id)
          AND ROW(${tuple}) <= (SELECT ${tupleOf('t')} FROM catalog_beats t
            WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = o.to_beat_id)))
    ORDER BY o.op_seq DESC LIMIT 1),
    s.default_selected)`;
}
const MEMBERS_FROM = `FROM catalog_query_members m
  JOIN catalog_beats b ON b.user_id = m.user_id AND b.generation_id = m.generation_id
    AND b.beat_id = m.beat_id
  JOIN catalog_selections s ON s.user_id = m.user_id AND s.selection_id = $2
  WHERE m.user_id = $1 AND m.set_id = s.set_id`;
// Ola 3 · S2: los beats seleccionados AHORA (solo ACTIVE), en el orden del conjunto (slot), dentro de la transacción del llamador (que ya
// tiene la biblioteca bloqueada). No congela ni cambia la selección. Selección ajena, inexistente, fuera de ACTIVE, en otra versión o de
// otra revisión de la biblioteca → 409 SELECTION_CONFLICT (o 404), como al congelarla para una operación. Devuelve como mucho max + 1 ids,
// así el llamador sabe que la selección pasa de `max` sin leerla entera.
async function selectedBeatIdsInTx(client, uid, { selectionId, selectionVersion, max } = {}) {
  if (typeof selectionId !== 'string' || !ID_RE.test(selectionId)) throw inputInvalid('SELECTION_ID');
  if (!/^[0-9]{1,18}$/.test(String(selectionVersion ?? ''))) throw inputInvalid('SELECTION_VERSION');
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError('selectedBeatIdsInTx requires a positive max');
  const s = (await client.query(SELECTION_SQL, [uid, selectionId])).rows[0];
  if (!s) throw notFound('selection');
  const revision = (await client.query('SELECT revision::text AS revision FROM catalog_libraries WHERE user_id = $1', [uid])).rows[0]
    ?.revision;
  if (s.status !== 'ACTIVE' || s.selection_version !== String(selectionVersion) || s.base_revision !== revision) {
    throw new CatalogQueryError('SELECTION_CONFLICT', 409, 'selection is not ACTIVE at that version and revision', {
      status: s.status,
      current_version: s.selection_version,
    });
  }
  const params = [uid, selectionId, max + 1];
  return (
    await client.query(
      `SELECT m.beat_id ${MEMBERS_FROM} AND b.state = 'ACTIVE' AND ${selectedPredicateSql(s.sort, params, '$2')} ORDER BY m.slot
        LIMIT $3`,
      params,
    )
  ).rows.map((r) => r.beat_id);
}

// ---------- selección (C12-r4 §4) ----------
async function countSelected(client, uid, selectionId, sort) {
  const params = [uid, selectionId];
  return (await client.query(`SELECT count(*)::text AS n ${MEMBERS_FROM} AND ${selectedPredicateSql(sort, params, '$2')}`, params)).rows[0]
    .n;
}

function createSelections({ libraryTx, randomUUID }) {
  async function createSelection({ userId, era, epoch, setId, sort = 'rating', defaultSelected = false, consumerId } = {}) {
    if (typeof setId !== 'string' || !ID_RE.test(setId)) throw inputInvalid('SET_ID');
    if (!SORTS.includes(sort)) throw inputInvalid('ENUM', { param: 'sort' });
    if (typeof defaultSelected !== 'boolean') throw inputInvalid('DEFAULT_SELECTED');
    if (typeof consumerId !== 'string' || !CLIENT_KEY_RE.test(consumerId)) throw inputInvalid('CONSUMER');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid }) => {
      const set = (
        await client.query(
          `SELECT status, generation_id, base_revision::text AS base_revision FROM catalog_query_sets
            WHERE user_id = $1 AND set_id = $2`,
          [uid, setId],
        )
      ).rows[0];
      if (!set) throw notFound('query set');
      if (set.status !== 'READY' || set.generation_id !== ctx.generation_id || set.base_revision !== ctx.revision)
        throw new CatalogQueryError('CURSOR_STALE', 409, 'query set is not READY for the current revision', {
          set_status: set.status,
          set_revision: set.base_revision,
          current_revision: ctx.revision,
        });
      const selectionId = `sel-${randomUUID()}`;
      await client.query(
        `INSERT INTO catalog_selections(user_id, selection_id, set_id, generation_id, sort, default_selected, owner_consumer_id,
          base_revision, selected_count)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, CASE
            WHEN $6 THEN (SELECT member_count FROM catalog_query_sets WHERE user_id = $1 AND set_id = $3) ELSE 0 END)`,
        [uid, selectionId, setId, ctx.generation_id, sort, defaultSelected, consumerId, ctx.revision],
      );
      const s = (await client.query(SELECTION_SQL, [uid, selectionId])).rows[0];
      return selectionDto(s, { created: true });
    });
  }
  async function applySelectionOp({ userId, era, epoch, selectionId, selectionVersion, idempotencyKey, op } = {}) {
    if (typeof selectionId !== 'string' || !ID_RE.test(selectionId)) throw inputInvalid('SELECTION_ID');
    if (!/^[0-9]{1,18}$/.test(String(selectionVersion ?? ''))) throw inputInvalid('SELECTION_VERSION');
    if (!op || !['INCLUDE_IDS', 'EXCLUDE_IDS', 'INCLUDE_RANGE', 'EXCLUDE_RANGE', 'CLEAR'].includes(op.kind))
      throw inputInvalid('SELECTION_OP');
    const ids = op.kind.endsWith('_IDS') ? op.beatIds : [];
    if (
      op.kind.endsWith('_IDS') &&
      (!Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > BATCH_MAX ||
        ids.some((x) => typeof x !== 'string' || !x) ||
        new Set(ids).size !== ids.length)
    )
      throw inputInvalid('SELECTION_IDS', { max: BATCH_MAX });
    if (
      op.kind.endsWith('_RANGE') &&
      (typeof op.fromBeatId !== 'string' || typeof op.toBeatId !== 'string' || !op.fromBeatId || !op.toBeatId)
    )
      throw inputInvalid('SELECTION_RANGE');
    const payload = {
      kind: 'SELECTION_OP',
      selectionId,
      selectionVersion: String(selectionVersion),
      op: { kind: op.kind, beatIds: ids.length ? [...ids].sort() : undefined, fromBeatId: op.fromBeatId, toBeatId: op.toBeatId },
    };
    const hash = sha256Hex(canonicalJson(payload));
    requireIdempotencyKey(idempotencyKey);
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid }) => {
      const s = (await client.query(`${SELECTION_SQL} FOR UPDATE OF s`, [uid, selectionId])).rows[0];
      if (!s) throw notFound('selection');
      const prior = (
        await client.query(
          `SELECT op_seq::text AS op_seq, request_hash FROM catalog_selection_ops
            WHERE user_id = $1 AND selection_id = $2 AND idempotency_key = $3`,
          [uid, selectionId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        if (prior.request_hash !== hash)
          throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {});
        return selectionDto(s, { replay: true });
      }
      if (s.status !== 'ACTIVE') throw new CatalogQueryError('SELECTION_CONFLICT', 409, `selection is ${s.status}`, { status: s.status });
      if (s.base_revision !== ctx.revision) {
        await client.query(
          "UPDATE catalog_selections SET status = 'CONFLICT', updated_at = now() WHERE user_id = $1 AND selection_id = $2",
          [uid, selectionId],
        );
        throw Object.assign(
          new CatalogQueryError('SELECTION_CONFLICT', 409, 'library revision changed since the selection was created', {
            base_revision: s.base_revision,
            current_revision: ctx.revision,
          }),
          { commit: true },
        );
      }
      if (s.selection_version !== String(selectionVersion))
        throw new CatalogQueryError('SELECTION_CONFLICT', 409, 'selectionVersion does not match (CAS)', {
          current_version: s.selection_version,
        });
      if (op.kind.endsWith('_RANGE')) {
        const inSet = (
          await client.query(
            'SELECT count(*)::int AS n FROM catalog_query_members WHERE user_id = $1 AND set_id = $2 AND beat_id = ANY($3::text[])',
            [uid, s.set_id, [op.fromBeatId, op.toBeatId]],
          )
        ).rows[0].n;
        if (inSet !== new Set([op.fromBeatId, op.toBeatId]).size) throw inputInvalid('SELECTION_RANGE_OUTSIDE_SET');
      }
      const seq = (BigInt(s.selection_version) + 1n).toString();
      // Rango: se normaliza al orden del sort (from ≤ to) en el momento de aplicar, con la tupla actual.
      let from = op.fromBeatId || null;
      let to = op.toBeatId || null;
      if (op.kind.endsWith('_RANGE')) {
        const tupleOf = (alias) => TUPLES[s.sort].map((c) => c.replace(/\bb\./g, `${alias}.`)).join(', ');
        const cmp = (
          await client.query(
            `SELECT ROW(${tupleOf('f')}) <= ROW(${tupleOf('t')}) AS ok
              FROM catalog_beats f, catalog_beats t
              WHERE f.user_id = $1 AND f.generation_id = $2 AND f.beat_id = $3 AND t.user_id = $1 AND t.generation_id = $2
                AND t.beat_id = $4`,
            [uid, s.generation_id, from, to],
          )
        ).rows[0]?.ok;
        if (cmp === false) [from, to] = [to, from];
      }
      await client.query(
        `INSERT INTO catalog_selection_ops(user_id, selection_id, op_seq, idempotency_key, request_hash, kind, from_beat_id,
          to_beat_id, revision)
          VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9::bigint)`,
        [uid, selectionId, seq, idempotencyKey, hash, op.kind, from, to, ctx.revision],
      );
      for (const id of ids)
        await client.query(`INSERT INTO catalog_selection_op_ids(user_id, selection_id, op_seq, beat_id) VALUES ($1,$2,$3::bigint,$4)`, [
          uid,
          selectionId,
          seq,
          id,
        ]);
      if (op.kind === 'CLEAR')
        await client.query(`UPDATE catalog_selections SET default_selected = false WHERE user_id = $1 AND selection_id = $2`, [
          uid,
          selectionId,
        ]);
      const count = op.kind === 'CLEAR' ? '0' : await countSelected(client, uid, selectionId, s.sort);
      await client.query(
        `UPDATE catalog_selections
          SET selection_version = $3::bigint, selected_count = $4::bigint, updated_at = now()
          WHERE user_id = $1 AND selection_id = $2`,
        [uid, selectionId, seq, count],
      );
      const after = (await client.query(SELECTION_SQL, [uid, selectionId])).rows[0];
      return selectionDto(after, { replay: false });
    });
  }
  async function getSelection({ userId, selectionId, beatIds = [] } = {}) {
    if (typeof selectionId !== 'string' || !ID_RE.test(selectionId)) throw inputInvalid('SELECTION_ID');
    if (!Array.isArray(beatIds) || beatIds.length > 240 || beatIds.some((x) => typeof x !== 'string'))
      throw inputInvalid('FLAGS_IDS', { max: 240 });
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const s = (await client.query(SELECTION_SQL, [uid, selectionId])).rows[0];
      if (!s) throw notFound('selection');
      let flags = {};
      if (beatIds.length) {
        const params = [uid, selectionId, beatIds];
        const rows = (
          await client.query(
            `SELECT m.beat_id, ${selectedPredicateSql(s.sort, params, '$2')} AS selected ${MEMBERS_FROM}
              AND m.beat_id = ANY($3::text[])`,
            params,
          )
        ).rows;
        flags = Object.fromEntries(beatIds.map((id) => [id, rows.find((r) => r.beat_id === id)?.selected ?? false]));
      }
      return selectionDto(s, { currentRevision: lib.revision, stale: s.base_revision !== lib.revision, flags });
    });
  }
  async function releaseSelection({ userId, era, epoch, selectionId } = {}) {
    if (typeof selectionId !== 'string' || !ID_RE.test(selectionId)) throw inputInvalid('SELECTION_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const s = (await client.query(`${SELECTION_SQL} FOR UPDATE OF s`, [uid, selectionId])).rows[0];
      if (!s) throw notFound('selection');
      if (s.status === 'FROZEN') throw new CatalogQueryError('SELECTION_CONFLICT', 409, 'selection is frozen by an operation', {});
      await client.query(`UPDATE catalog_selections SET status = 'RELEASED', updated_at = now() WHERE user_id = $1 AND selection_id = $2`, [
        uid,
        selectionId,
      ]);
      return selectionDto({ ...s, status: 'RELEASED' });
    });
  }

  return { createSelection, applySelectionOp, getSelection, releaseSelection };
}

module.exports = { SELECTION_SQL, selectedPredicateSql, MEMBERS_FROM, selectedBeatIdsInTx, createSelections };
