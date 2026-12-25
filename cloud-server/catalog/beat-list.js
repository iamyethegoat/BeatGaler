'use strict';
// Las listas de beats: la biblioteca propia, la galería mixta (con lo compartido conmigo) y la navegación heredada por offset.

const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { QUERY_BEAT_COLUMNS, itemDto } = require('./beat-projection');
const gallery = require('./cowork-gallery');
const { LIMITS, SORTS, scalar, parseEnum, filterHashOf, parseListRequest } = require('./list-request');
const {
  TUPLES,
  TUPLE_TEXT,
  planSearch,
  filterSql,
  tupleRow,
  boundaryRefs,
  boundaryRow,
  orderBy,
  tupleOf,
  tupleSelect,
  OWNER_KEY,
  branchKeys,
  unionOrder,
  ownOperator,
  sharedSearchMode,
} = require('./list-sql');
const { contextDto, cursorBase } = require('./list-page');

const { LEGACY_BLOCK, LEGACY_OFFSET_MAX } = LIMITS;

function createBeatLists({ libraryTx, mixOn, loadOwners, verifyCursor, finishPage }) {
  // ---------- GET /catalog/v1/beats ----------
  async function listBeats({ userId, query = {}, request = null } = {}) {
    const req = request || parseListRequest(query, { cowork: mixOn });
    if (req.mix) return listMixed(userId, req);
    return libraryTx
      .read(userId, async ({ client, ctx: lib, uid }) => {
        const hasFilters =
          Boolean(req.q) || req.includeTags.length > 0 || req.excludeTags.length > 0 || Boolean(req.folder || req.loose || req.visibility);
        // Una carpeta ajena o inexistente es 404, no una lista vacía.
        if (
          req.folder &&
          !(await client.query('SELECT 1 FROM catalog_folders WHERE user_id = $1 AND folder_id = $2', [uid, req.folder])).rows.length
        )
          throw notFound('folder');
        let cur = null;
        if (req.cursor) cur = verifyCursor(req.cursor, lib, uid, req);
        const direction = req.edge === 'last' ? 'last' : cur ? cur.direction : 'first';
        const params = [uid, lib.active_generation_id, req.state];
        const plan = req.q ? await planSearch(client, uid, lib.active_generation_id, req.state, req.q) : { mode: null, n: null };
        const where = `b.user_id = $1 AND b.generation_id = $2 AND b.state = $3${filterSql(req, params, plan.mode)}`;

        // total del mismo snapshot: contadores sin filtros; COUNT exacto si includeTotal o si hace falta para edge=last; si no, el firmado.
        let total = null;
        if (!hasFilters) total = Number(req.state === 'ACTIVE' ? lib.active_count : lib.trash_count);
        else if (
          (req.includeTotal || direction === 'last') &&
          plan.n !== null &&
          req.includeTags.length === 0 &&
          req.excludeTags.length === 0
        )
          total = plan.n; // 0039: contador exacto de q de 1-2 caracteres
        else if (req.includeTotal || direction === 'last')
          total = Number((await client.query(`SELECT count(*)::text AS n FROM catalog_beats b WHERE ${where}`, params)).rows[0].n);
        else if (cur && cur.totalMatched !== null) total = cur.totalMatched;

        // La paginación lógica (first/forward/backward/last, ordinales) va en la secuencia mostrada; `order=desc` solo invierte
        // el operador del keyset y la dirección del ORDER BY.
        const mirrored = req.order === 'desc';
        let keyset = '';
        if (cur && cur.direction !== 'first') {
          const after = (cur.direction === 'forward') !== mirrored; // tupla mayor que la frontera
          const op = `${after ? '>' : '<'}${cur.boundary.inclusive ? '=' : ''}`;
          keyset = ` AND ${tupleRow(req.sort)} ${op} ${boundaryRow(req.sort, params, cur.boundary.tuple)}`;
        }
        const reversed = direction === 'last' || Boolean(cur && cur.direction === 'backward'); // se lee al revés de lo mostrado
        const sql = `SELECT ${QUERY_BEAT_COLUMNS}, ${tupleSelect(req.sort)} FROM catalog_beats b
          WHERE ${where}${keyset} ORDER BY ${orderBy(req.sort, reversed !== mirrored)} LIMIT ${req.limit + 1}`;
        const rows = (await client.query(sql, params)).rows;
        const extra = rows.length > req.limit;
        let page = rows.slice(0, req.limit);
        if (reversed) page = page.reverse();

        let startOrdinal;
        if (direction === 'first') startOrdinal = 0;
        else if (direction === 'last') startOrdinal = Math.max(0, total - page.length);
        else startOrdinal = cur.startOrdinal;
        const hasNext = direction === 'last' ? false : cur && cur.direction === 'backward' ? true : extra;
        const hasPrev = startOrdinal > 0; // ordinal 0 → previousCursor null (C12 §4.3)

        const base = { ...cursorBase(lib, uid, req), totalMatched: total };
        const items = page.map(itemDto);
        const firstTuple = page.length ? tupleOf(page[0], req.sort) : null;
        const lastTuple = page.length ? tupleOf(page[page.length - 1], req.sort) : null;
        const nextCursor =
          hasNext && lastTuple
            ? { ...base, direction: 'forward', boundary: { tuple: lastTuple, inclusive: false }, startOrdinal: startOrdinal + page.length }
            : null;
        let previousCursor = null;
        if (hasPrev && firstTuple) {
          previousCursor =
            startOrdinal < req.limit
              ? { ...base, direction: 'first', boundary: null, startOrdinal: 0 }
              : {
                  ...base,
                  direction: 'backward',
                  boundary: { tuple: firstTuple, inclusive: false },
                  startOrdinal: startOrdinal - req.limit,
                };
        }
        const resumeCursor = firstTuple
          ? { ...base, direction: 'forward', boundary: { tuple: firstTuple, inclusive: true }, startOrdinal }
          : { ...base, direction: 'first', boundary: null, startOrdinal: 0 };
        return {
          items,
          startOrdinal,
          totalMatched: total,
          totalLibrary: Number(req.state === 'ACTIVE' ? lib.active_count : lib.trash_count),
          context: contextDto(lib),
          cursors: { next: nextCursor, previous: previousCursor, resume: resumeCursor },
          hasNext,
          hasPrev,
        };
      })
      .then((r) => finishPage(r));
  }
  // ---------- GET /catalog/v1/beats en la galería mixta (Ola 6) ----------
  // Una sola consulta por keyset: mis beats (su índice ordenado, LIMIT+1) UNION ALL los compartidos conmigo (acotados por los permisos,
  // LIMIT+1), la unión elige LIMIT+1 claves y solo esas filas se proyectan. Tupla = la del sort + dueño. totalLibrary sigue siendo mi
  // biblioteca; totalShared, lo compartido visible; totalMatched, la unión filtrada.
  async function listMixed(userId, req) {
    const owners = await loadOwners(userId);
    return libraryTx
      .read(userId, async ({ client, ctx: lib, uid }) => {
        const gen = lib.active_generation_id;
        const mine = req.shared !== 'only';
        const theirs = owners.length > 0;
        const filtered = Boolean(req.q) || req.includeTags.length > 0 || req.excludeTags.length > 0;
        const cur = req.cursor ? verifyCursor(req.cursor, lib, uid, req) : null;
        const direction = req.edge === 'last' ? 'last' : cur ? cur.direction : 'first';
        const plan = mine && req.q ? await planSearch(client, uid, gen, req.state, req.q) : { mode: null, n: null };
        // Cada sentencia lleva solo los parámetros que nombra. Mis beats: $1 yo, $2 generación, $3 estado. Lo compartido: $1 yo y los dueños.
        const ownWhere = (params) => `b.user_id = $1 AND b.generation_id = $2 AND b.state = $3${filterSql(req, params, plan.mode)}`;
        const sharedSet = (params) => {
          params.push(owners);
          const ownersRef = `$${params.length}`;
          if (req.grant) params.push(req.grant);
          return gallery.sharedSetSql(ownersRef, req.grant ? `$${params.length}` : null);
        };

        const mirrored = req.order === 'desc';
        const reversed = direction === 'last' || Boolean(cur && cur.direction === 'backward');
        const desc = reversed !== mirrored;
        const n = req.limit + 1;
        const params = mine ? [uid, gen, req.state] : [uid];
        let ownKeyset = '';
        let sharedKeyset = '';
        if (cur && cur.direction !== 'first') {
          const after = (cur.direction === 'forward') !== mirrored;
          const tuple = cur.boundary.tuple;
          if (!Array.isArray(tuple) || tuple.length < 2 || typeof tuple.at(-1) !== 'string')
            throw new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason: 'BOUNDARY_SHAPE' });
          const refs = boundaryRefs(req.sort, params, tuple.slice(0, -1));
          const owner = tuple.at(-1);
          if (mine)
            ownKeyset = ` AND ${tupleRow(req.sort)} ${ownOperator(after, cur.boundary.inclusive, uid, owner)} ROW(${refs.join(', ')})`;
          if (theirs) {
            params.push(owner);
            sharedKeyset = ` AND ROW(${TUPLES[req.sort].join(', ')}, b.user_id ${OWNER_KEY})
              ${after ? '>' : '<'}${cur.boundary.inclusive ? '=' : ''} ROW(${refs.join(', ')}, $${params.length}::text ${OWNER_KEY})`;
          }
        }
        let rows = [];
        let totalShared = 0;
        if (!theirs && mine) {
          rows = (
            await client.query(
              `SELECT ${QUERY_BEAT_COLUMNS}, ${tupleSelect(req.sort)}, b.user_id AS ko
                FROM catalog_beats b
                WHERE ${ownWhere(params)}${ownKeyset} ORDER BY ${orderBy(req.sort, desc)} LIMIT ${n}`,
              params,
            )
          ).rows;
        } else if (theirs) {
          // Una sentencia: el conjunto compartido se calcula una vez (MATERIALIZED) y da la página y totalShared; sin página, una fila vacía.
          const branches = [];
          if (mine) {
            branches.push(`(SELECT b.user_id AS ko, b.generation_id AS kg, b.beat_id AS kb, NULL::uuid AS grant_id,
              NULL::text AS grant_version, NULL::text AS owner_era, NULL::text AS owner_epoch,
              NULL::smallint AS my_rating, ${branchKeys(req.sort)}
              FROM catalog_beats b
              WHERE ${ownWhere(params)}${ownKeyset} ORDER BY ${orderBy(req.sort, desc)} LIMIT ${n})`);
          }
          const set = sharedSet(params);
          const d = desc ? ' DESC' : '';
          branches.push(`(SELECT b.user_id AS ko, b.generation_id AS kg, b.beat_id AS kb, b.grant_id, b.grant_version,
            b.era AS owner_era, b.epoch AS owner_epoch, b.rating_display AS my_rating, ${branchKeys(req.sort)}
            FROM sh b
            WHERE TRUE${filterSql(req, params, sharedSearchMode(req.q))}${sharedKeyset}
            ORDER BY ${[...TUPLES[req.sort], `b.user_id ${OWNER_KEY}`].map((c) => `${c}${d}`).join(', ')}
            LIMIT ${n})`);
          const all = (
            await client.query(
              `WITH sh AS MATERIALIZED (${set}),
                pick AS (SELECT * FROM (${branches.join(' UNION ALL ')}) u ORDER BY ${unionOrder('u', req.sort, desc)}
                  LIMIT ${n}) SELECT tot.shared_total,
                ${QUERY_BEAT_COLUMNS}, ${TUPLE_TEXT[req.sort].map((_, i) => `pick.k${i}`).join(', ')}, pick.ko,
                pick.grant_id::text AS grant_id, pick.grant_version, pick.owner_era, pick.owner_epoch, pick.my_rating,
                ${gallery.OWNER_CARD_SQL}
                FROM (SELECT count(*)::text AS shared_total FROM sh) tot
                LEFT JOIN (pick
                  JOIN catalog_beats b ON b.user_id = pick.ko AND b.generation_id = pick.kg
                    AND b.beat_id = pick.kb ${gallery.OWNER_JOIN_SQL}) ON true
                ORDER BY ${unionOrder('pick', req.sort, desc)}`,
              params,
            )
          ).rows;
          totalShared = Number(all[0].shared_total);
          rows = all.filter((r) => r.id !== null);
        }
        let total = null;
        if (!filtered) total = (mine ? Number(lib.active_count) : 0) + totalShared;
        else if (req.includeTotal || direction === 'last') {
          const count = async (p, build) => {
            const sql = build(p);
            return Number((await client.query(sql, p)).rows[0].n);
          };
          let own = 0;
          if (mine && plan.n !== null && req.includeTags.length === 0 && req.excludeTags.length === 0) own = plan.n;
          else if (mine)
            own = await count([uid, gen, req.state], (p) => `SELECT count(*)::text AS n FROM catalog_beats b WHERE ${ownWhere(p)}`);
          const theirsMatched = theirs
            ? await count(
                [uid],
                (p) =>
                  `WITH sh AS MATERIALIZED (${sharedSet(p)}) SELECT count(*)::text AS n FROM sh b
                    WHERE TRUE${filterSql(req, p, sharedSearchMode(req.q))}`,
              )
            : 0;
          total = own + theirsMatched;
        } else if (cur && cur.totalMatched !== null) total = cur.totalMatched;

        const extra = rows.length > req.limit;
        let page = rows.slice(0, req.limit);
        if (reversed) page = page.reverse();

        let startOrdinal;
        if (direction === 'first') startOrdinal = 0;
        else if (direction === 'last') startOrdinal = Math.max(0, total - page.length);
        else startOrdinal = cur.startOrdinal;
        const hasNext = direction === 'last' ? false : cur && cur.direction === 'backward' ? true : extra;
        const hasPrev = startOrdinal > 0;

        const base = { ...cursorBase(lib, uid, req), totalMatched: total };
        const items = page.map((row) => gallery.decorate(itemDto(row), row));
        const keyOf = (row) => [...tupleOf(row, req.sort), row.ko];
        const firstTuple = page.length ? keyOf(page[0]) : null;
        const lastTuple = page.length ? keyOf(page[page.length - 1]) : null;
        const nextCursor =
          hasNext && lastTuple
            ? { ...base, direction: 'forward', boundary: { tuple: lastTuple, inclusive: false }, startOrdinal: startOrdinal + page.length }
            : null;
        let previousCursor = null;
        if (hasPrev && firstTuple) {
          previousCursor =
            startOrdinal < req.limit
              ? { ...base, direction: 'first', boundary: null, startOrdinal: 0 }
              : {
                  ...base,
                  direction: 'backward',
                  boundary: { tuple: firstTuple, inclusive: false },
                  startOrdinal: startOrdinal - req.limit,
                };
        }
        const resumeCursor = firstTuple
          ? { ...base, direction: 'forward', boundary: { tuple: firstTuple, inclusive: true }, startOrdinal }
          : { ...base, direction: 'first', boundary: null, startOrdinal: 0 };
        return {
          items,
          startOrdinal,
          totalMatched: total,
          totalLibrary: Number(lib.active_count),
          totalShared,
          context: contextDto(lib),
          cursors: { next: nextCursor, previous: previousCursor, resume: resumeCursor },
          hasNext,
          hasPrev,
        };
      })
      .then((r) => finishPage(r));
  }

  // ---------- GET /catalog/v1/navigation/legacy (C12 §5.2, solo ACTIVE, sin filtros, bloque 240) ----------
  async function resolveLegacyNavigation({ userId, query = {} } = {}) {
    for (const k of ['cursor', 'q', 'includeTag', 'excludeTag', 'edge', 'state'])
      if (query[k] !== undefined) throw inputInvalid('LEGACY_WITH_CATALOG_PARAMS', { param: k });
    const sort = parseEnum(scalar(query, 'sort'), SORTS, 'rating', 'sort');
    const limitRaw = scalar(query, 'limit');
    if (limitRaw !== undefined && limitRaw !== String(LEGACY_BLOCK)) throw inputInvalid('LIMIT', { allowed: [LEGACY_BLOCK] });
    const offsetRaw = scalar(query, 'offset');
    if (offsetRaw === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(offsetRaw) || !Number.isSafeInteger(Number(offsetRaw))) {
      throw new CatalogQueryError('LEGACY_OFFSET_INVALID', 400, 'legacy offset must be a canonical safe non-negative integer', {
        action: 'first-page',
      });
    }
    const offset = Number(offsetRaw);
    const req = Object.freeze({
      state: 'ACTIVE',
      q: '',
      includeMode: 'any',
      includeTags: [],
      excludeTags: [],
      sort,
      order: 'asc',
      limit: LEGACY_BLOCK,
      includeTotal: true,
      cursor: null,
      edge: null,
      filterHash: filterHashOf({ state: 'ACTIVE', q: '', includeMode: 'any', includeTags: [], excludeTags: [] }),
    });
    const r = await libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const total = Number(lib.active_count);
      const params = [uid, lib.active_generation_id];
      const where = "b.user_id = $1 AND b.generation_id = $2 AND b.state = 'ACTIVE'";
      const base = { ...cursorBase(lib, uid, req), totalMatched: total };
      const empty = (resolution, resolvedOffset) => ({
        items: [],
        startOrdinal: 0,
        totalMatched: total,
        totalLibrary: total,
        context: contextDto(lib),
        cursors: { next: null, previous: null, resume: { ...base, direction: 'first', boundary: null, startOrdinal: 0 } },
        resolution,
        resolvedOffset,
        requestedOffset: offset,
      });
      if (total === 0) return empty('empty', 0); // vacío SQL certificado, no fallback
      let page;
      let startOrdinal;
      let resolution;
      if (offset >= total) {
        const lastStart = Math.floor((total - 1) / LEGACY_BLOCK) * LEGACY_BLOCK;
        const n = total - lastStart; // 1…240, por índice inverso
        page = (
          await client.query(
            `SELECT ${QUERY_BEAT_COLUMNS}, ${tupleSelect(sort)} FROM catalog_beats b
              WHERE ${where} ORDER BY ${orderBy(sort, true)} LIMIT ${n}`,
            params,
          )
        ).rows.reverse();
        startOrdinal = lastStart;
        resolution = 'last';
      } else if (offset <= LEGACY_OFFSET_MAX) {
        // Único OFFSET autorizado: claves por índice de orden, DTO solo de las 241 filas devueltas.
        page = (
          await client.query(
            `SELECT ${QUERY_BEAT_COLUMNS}, ${tupleSelect(sort)} FROM catalog_beats b
              JOIN (SELECT k.beat_id FROM catalog_beats k
                WHERE k.user_id = $1 AND k.generation_id = $2 AND k.state = 'ACTIVE'
                ORDER BY ${orderBy(sort, false).replace(/\bb\./g, 'k.')} OFFSET ${offset}
                LIMIT ${LEGACY_BLOCK + 1}) sel ON sel.beat_id = b.beat_id
              WHERE ${where} ORDER BY ${orderBy(sort, false)}`,
            params,
          )
        ).rows;
        startOrdinal = offset;
        resolution = 'exact';
      } else {
        throw new CatalogQueryError(
          'LEGACY_OFFSET_UNRESOLVABLE',
          409,
          'legacy offset is inside the library but beyond the bounded conversion range',
          { max_offset: LEGACY_OFFSET_MAX, total, action: 'go-to-start' },
        );
      }
      const extra = page.length > LEGACY_BLOCK;
      page = page.slice(0, LEGACY_BLOCK);
      const firstTuple = page.length ? tupleOf(page[0], sort) : null;
      const lastTuple = page.length ? tupleOf(page[page.length - 1], sort) : null;
      const hasNext = resolution === 'last' ? false : extra;
      const next = hasNext
        ? { ...base, direction: 'forward', boundary: { tuple: lastTuple, inclusive: false }, startOrdinal: startOrdinal + page.length }
        : null;
      const prev =
        startOrdinal === 0
          ? null
          : startOrdinal < LEGACY_BLOCK
            ? { ...base, direction: 'first', boundary: null, startOrdinal: 0 }
            : {
                ...base,
                direction: 'backward',
                boundary: { tuple: firstTuple, inclusive: false },
                startOrdinal: startOrdinal - LEGACY_BLOCK,
              };
      return {
        items: page.map(itemDto),
        startOrdinal,
        totalMatched: total,
        totalLibrary: total,
        context: contextDto(lib),
        resolution,
        resolvedOffset: startOrdinal,
        requestedOffset: offset,
        cursors: {
          next,
          previous: prev,
          resume: { ...base, direction: 'forward', boundary: { tuple: firstTuple, inclusive: true }, startOrdinal },
        },
      };
    });
    return finishPage(r);
  }

  return { listBeats, resolveLegacyNavigation };
}

module.exports = { createBeatLists };
