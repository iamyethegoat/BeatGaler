'use strict';
// Conjuntos de consulta: el resultado congelado de una búsqueda, que se construye por pasos. Es la única parte de las consultas que escribe.

const { canonicalJson } = require('./authority');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { LIMITS, SEARCH_PROFILE, scopeOf, filterHashOf, parseListRequest } = require('./list-request');
const { planSearch, filterSql } = require('./list-sql');

const { QUERY_SET_BATCH_MAX } = LIMITS;
const PREDICATE_MAX_BYTES = 8192; // CHECK de catalog_query_sets.predicate_json (0026)
const LEASE_MINUTES = 30;

// ---------- Conjuntos de consulta (C12-r4 §3; V02-B paso 5). Escrituras breves; sin scheduling (T10). ----------
const SET_SQL = `SELECT s.set_id, s.generation_id, s.authority_era::text AS authority_era,
  s.authority_epoch::text AS authority_epoch, s.scope, s.predicate_json, s.predicate_hash,
  s.base_revision::text AS base_revision, s.status, s.member_count::text AS member_count, s.frontier_beat_id,
  s.checkpoint_seq::text AS checkpoint_seq, s.error_code, s.created_at, s.updated_at
  FROM catalog_query_sets s
  WHERE s.user_id = $1 AND s.set_id = $2`;
const setDto = (s) => ({
  setId: s.set_id,
  status: s.status,
  scope: s.scope,
  generationId: s.generation_id,
  authorityEra: s.authority_era,
  epoch: s.authority_epoch,
  baseRevision: s.base_revision,
  memberCount: Number(s.member_count),
  checkpointSeq: Number(s.checkpoint_seq),
  predicateHash: s.predicate_hash,
  errorCode: s.error_code,
});
function predicateOf(filters) {
  const p = {
    version: 1,
    searchProfile: SEARCH_PROFILE,
    state: filters.state,
    q: filters.q,
    includeMode: filters.includeMode,
    include: filters.includeTags,
    exclude: filters.excludeTags,
    ...scopeOf(filters),
  };
  const json = canonicalJson(p);
  if (Buffer.byteLength(json, 'utf8') > PREDICATE_MAX_BYTES)
    throw new CatalogQueryError('QUERY_SET_PREDICATE_TOO_LARGE', 413, 'query-set predicate exceeds 8 KiB', {
      max_bytes: PREDICATE_MAX_BYTES,
    });
  return { json, hash: filterHashOf(filters), filters: p };
}

function createQuerySets({ libraryTx, randomUUID }) {
  async function createQuerySet({ userId, query = {}, consumer = {} } = {}) {
    const req = parseListRequest({
      ...query,
      cursor: undefined,
      edge: undefined,
      limit: undefined,
      includeTotal: undefined,
      sort: undefined,
    });
    const { json, hash } = predicateOf(req);
    const consumerId = typeof consumer.id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(consumer.id) ? consumer.id : null;
    const consumerKind = ['SELECTION', 'SHUFFLE', 'OPERATION', 'BUILD'].includes(consumer.kind) ? consumer.kind : null;
    if (!consumerId || !consumerKind) throw inputInvalid('CONSUMER');
    return libraryTx.deriveWrite(userId, async ({ client, ctx: lib, uid, enqueue }) => {
      const reuse = (
        await client.query(
          `SELECT set_id FROM catalog_query_sets
            WHERE user_id = $1 AND generation_id = $2 AND predicate_hash = $3 AND base_revision = $4::bigint
              AND status IN ('BUILDING', 'READY')`,
          [uid, lib.active_generation_id, hash, lib.revision],
        )
      ).rows[0];
      let setId = reuse ? reuse.set_id : null;
      let created = false;
      if (!setId) {
        // Un BUILDING por biblioteca (índice único parcial de 0026). Pre-comprobación + SAVEPOINT: una carrera 23505 no aborta la transacción.
        const busy = (await client.query("SELECT set_id FROM catalog_query_sets WHERE user_id = $1 AND status = 'BUILDING'", [uid]))
          .rows[0];
        if (busy)
          throw new CatalogQueryError('QUERY_SET_BUILDING_BUSY', 409, 'another query set is already building for this library', {
            set_id: busy.set_id,
          });
        setId = `qs-${randomUUID()}`;
        await client.query('SAVEPOINT qs_insert');
        try {
          await client.query(
            `INSERT INTO catalog_query_sets(user_id, set_id, generation_id, authority_era, authority_epoch, scope, predicate_json,
              predicate_version, predicate_hash, base_revision, status)
              VALUES ($1, $2, $3, $4::uuid, $5::bigint, $6, $7, 1, $8, $9::bigint, 'BUILDING')`,
            [uid, setId, lib.active_generation_id, lib.authority_era, lib.authority_epoch, req.state, json, hash, lib.revision],
          );
          created = true;
        } catch (error) {
          if (error?.code !== '23505') throw error;
          await client.query('ROLLBACK TO SAVEPOINT qs_insert');
          throw new CatalogQueryError('QUERY_SET_BUILDING_BUSY', 409, 'another query set is already building for this library', {
            set_id: null,
            race: true,
          });
        }
      }
      // T10: la construcción la programa el worker (job idempotente por set); la lectura de Gallery no espera a READY (r4 §3).
      if (created) await enqueue({ jobId: `job-qs-${setId}`, kind: 'QUERY_SET_BUILD', operationId: null, payload: { setId } });
      await client.query(
        `INSERT INTO catalog_query_set_leases(user_id, set_id, consumer_id, consumer_kind, lease_until)
          VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5::int))
          ON CONFLICT (user_id, set_id, consumer_id) DO UPDATE SET lease_until = EXCLUDED.lease_until,
            consumer_kind = EXCLUDED.consumer_kind`,
        [uid, setId, consumerId, consumerKind, LEASE_MINUTES],
      );
      const s = (await client.query(SET_SQL, [uid, setId])).rows[0];
      return { ...setDto(s), created, reused: !created, revision: lib.revision };
    });
  }
  // Un paso de construcción: ≤ batch miembros en orden manual, checkpoint atómico; READY bajo lock breve de biblioteca con revisión re-comprobada.
  async function stepQuerySet({ userId, setId, batch = QUERY_SET_BATCH_MAX } = {}) {
    if (!Number.isInteger(batch) || batch < 1 || batch > QUERY_SET_BATCH_MAX) throw inputInvalid('BATCH', { max: QUERY_SET_BATCH_MAX });
    if (typeof setId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(setId)) throw inputInvalid('SET_ID');
    return libraryTx.deriveWrite(userId, async ({ client, ctx: lib, uid }) => {
      const s = (await client.query(`${SET_SQL} FOR UPDATE OF s`, [uid, setId])).rows[0];
      if (!s) throw new CatalogQueryError('NOT_FOUND', 404, 'query set is not accessible', {});
      if (s.status !== 'BUILDING') return { ...setDto(s), advanced: 0 };
      const contextChanged =
        s.generation_id !== lib.active_generation_id ||
        s.authority_era !== lib.authority_era ||
        s.authority_epoch !== lib.authority_epoch ||
        s.base_revision !== lib.revision;
      if (contextChanged) {
        await client.query(`UPDATE catalog_query_sets SET status = 'STALE', updated_at = now() WHERE user_id = $1 AND set_id = $2`, [
          uid,
          setId,
        ]);
        return { ...setDto(s), status: 'STALE', advanced: 0 };
      }
      const pred = JSON.parse(s.predicate_json);
      const filters = {
        state: pred.state,
        q: pred.q,
        includeMode: pred.includeMode,
        includeTags: pred.include,
        excludeTags: pred.exclude,
        folder: pred.folder || null,
        loose: pred.loose === true,
        visibility: pred.visibility || null,
      };
      const params = [uid, s.generation_id, filters.state];
      const splan = filters.q ? await planSearch(client, uid, s.generation_id, filters.state, filters.q) : { mode: null };
      if (splan.mode === 'GRAMS') splan.mode = 'GRAMS_SAFE'; // READ COMMITTED: no asumir que planSearch y la consulta ven las mismas filas NULL
      let where = `b.user_id = $1 AND b.generation_id = $2 AND b.state = $3${filterSql(filters, params, splan.mode)}`;
      if (s.frontier_beat_id) {
        const fr = (
          await client.query(
            'SELECT manual_rank::text AS r FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3',
            [uid, s.generation_id, s.frontier_beat_id],
          )
        ).rows[0];
        if (!fr)
          throw new CatalogQueryError('QUERY_SET_FRONTIER_LOST', 409, 'query-set frontier beat no longer exists in the generation', {
            set_id: setId,
          });
        params.push(fr.r, s.frontier_beat_id);
        where += ` AND ROW(b.manual_rank, b.beat_id COLLATE "C") > ROW($${params.length - 1}::numeric, $${params.length}::text COLLATE "C")`;
      }
      const rows = (
        await client.query(
          `SELECT b.beat_id, b.version::text AS version FROM catalog_beats b
            WHERE ${where} ORDER BY b.manual_rank, b.beat_id COLLATE "C" LIMIT ${batch + 1}`,
          params,
        )
      ).rows;
      const more = rows.length > batch;
      const take = rows.slice(0, batch);
      const start = Number(s.member_count);
      if (take.length) {
        const values = take.map((_, i) => `($1, $2, $${4 + i * 3}::bigint, $3, $${5 + i * 3}, $${6 + i * 3}::bigint)`).join(', ');
        const p = [uid, setId, s.generation_id];
        take.forEach((r, i) => p.push(String(start + i), r.beat_id, r.version));
        await client.query(
          `INSERT INTO catalog_query_members(user_id, set_id, slot, generation_id, beat_id, expected_version) VALUES ${values}`,
          p,
        );
      }
      let status = 'BUILDING';
      if (!more) {
        // Publicación READY: lock breve de la biblioteca y revisión re-comprobada en ese instante.
        const locked = (await client.query('SELECT revision::text AS revision FROM catalog_libraries WHERE user_id = $1 FOR UPDATE', [uid]))
          .rows[0];
        status = locked && locked.revision === s.base_revision ? 'READY' : 'STALE';
      }
      await client.query(
        `UPDATE catalog_query_sets
          SET member_count = $3::bigint, frontier_beat_id = $4, checkpoint_seq = checkpoint_seq + 1, status = $5,
            updated_at = now()
          WHERE user_id = $1 AND set_id = $2`,
        [uid, setId, String(start + take.length), take.length ? take[take.length - 1].beat_id : s.frontier_beat_id, status],
      );
      const after = (await client.query(SET_SQL, [uid, setId])).rows[0];
      return { ...setDto(after), advanced: take.length };
    });
  }
  async function getQuerySet({ userId, setId } = {}) {
    if (typeof setId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(setId)) throw inputInvalid('SET_ID');
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const s = (await client.query(SET_SQL, [uid, setId])).rows[0];
      if (!s) throw new CatalogQueryError('NOT_FOUND', 404, 'query set is not accessible', {});
      const leases = (
        await client.query(
          'SELECT count(*)::int AS n FROM catalog_query_set_leases WHERE user_id = $1 AND set_id = $2 AND lease_until > now()',
          [uid, setId],
        )
      ).rows[0].n;
      return {
        ...setDto(s),
        activeLeases: leases,
        currentRevision: lib.revision,
        stale: s.status === 'READY' && s.base_revision !== lib.revision,
      };
    });
  }
  async function transitionQuerySet({ userId, setId, to } = {}) {
    if (typeof setId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(setId)) throw inputInvalid('SET_ID');
    if (!['CANCELLED', 'RELEASED'].includes(to)) throw inputInvalid('TRANSITION');
    return libraryTx.deriveWrite(userId, async ({ client, uid }) => {
      const s = (await client.query(`${SET_SQL} FOR UPDATE OF s`, [uid, setId])).rows[0];
      if (!s) throw new CatalogQueryError('NOT_FOUND', 404, 'query set is not accessible', {});
      const ok = to === 'CANCELLED' ? s.status === 'BUILDING' : ['READY', 'STALE', 'FAILED', 'CANCELLED'].includes(s.status);
      if (!ok) {
        if (s.status === to) return { ...setDto(s), changed: false };
        throw new CatalogQueryError('QUERY_SET_TRANSITION_INVALID', 409, `query set ${s.status} cannot become ${to}`, { status: s.status });
      }
      await client.query(`UPDATE catalog_query_sets SET status = $3, updated_at = now() WHERE user_id = $1 AND set_id = $2`, [
        uid,
        setId,
        to,
      ]);
      if (to === 'RELEASED') await client.query('DELETE FROM catalog_query_set_leases WHERE user_id = $1 AND set_id = $2', [uid, setId]);
      const after = (await client.query(SET_SQL, [uid, setId])).rows[0];
      return { ...setDto(after), changed: true };
    });
  }

  return {
    createQuerySet,
    stepQuerySet,
    getQuerySet,
    cancelQuerySet: (a) => transitionQuerySet({ ...a, to: 'CANCELLED' }),
    releaseQuerySet: (a) => transitionQuerySet({ ...a, to: 'RELEASED' }),
  };
}

module.exports = { createQuerySets };
