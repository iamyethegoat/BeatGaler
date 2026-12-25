'use strict';
// La lista de facetas (tags con su número de beats), también con lo compartido conmigo.

const { CatalogQueryError } = require('./cursor');
const gallery = require('./cowork-gallery');
const { SORT_PROFILE, SEARCH_PROFILE, parseFacetsRequest } = require('./list-request');
const { NAME_COLLATION, likePattern } = require('./list-sql');

const facetDto = (f) => ({ key: f.norm_key, label: f.rep_label, count: Number(f.beat_count), representativeBeatId: f.rep_beat_id });

function createFacetLists({ libraryTx, signer, mixOn, loadOwners, verifyCursor }) {
  // Ola 6 (galería mixta, ACTIVE): los contadores suman los tags de lo compartido conmigo (merged) y la respuesta añade la pseudo-faceta
  // fija SHARED (cuántos beats compartidos veo; su filtro es shared=only en /beats). Sin permisos, el camino de siempre más SHARED = 0.
  async function listFacets({ userId, query = {} } = {}) {
    const parsed = parseFacetsRequest(query);
    const mix = mixOn && parsed.scope === 'ACTIVE';
    const req = mix ? { ...parsed, mix } : parsed;
    const owners = mix ? await loadOwners(userId) : [];
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const params = [uid, lib.active_generation_id, req.scope];
      const merged = owners.length ? (params.push(owners), gallery.mergedFacetsSql(`$${params.length}`)) : null;
      let where = merged ? 'TRUE' : 'f.user_id = $1 AND f.generation_id = $2 AND f.scope = $3 AND f.beat_count > 0';
      if (req.q) {
        params.push(likePattern(req.q));
        where += ` AND f.norm_key COLLATE "C" LIKE $${params.length} ESCAPE '\\'`;
      }
      let cur = null;
      if (req.cursor) {
        cur = verifyCursor(req.cursor, lib, uid, { scope: req.scope, limit: req.limit, mix: req.mix }, 'facets');
        if (cur.q !== req.q) throw new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason: 'REQUEST_MISMATCH' });
        const [c, l, k] = cur.boundary.tuple;
        params.push(c, l, k);
        const n = params.length;
        where += ` AND (f.beat_count < $${n - 2}::bigint OR (f.beat_count = $${n - 2}::bigint
          AND ROW(f.rep_label COLLATE ${NAME_COLLATION}, f.norm_key COLLATE "C")
            > ROW($${n - 1}::text COLLATE ${NAME_COLLATION}, $${n}::text COLLATE "C")))`;
      }
      const rows = (
        await client.query(
          `${merged ? `${merged} ` : ''}SELECT f.norm_key, f.rep_label, f.rep_beat_id, f.beat_count::text AS beat_count
            FROM ${merged ? 'merged' : 'catalog_facets'} f
            WHERE ${where} ORDER BY f.beat_count DESC, f.rep_label COLLATE ${NAME_COLLATION} ASC, f.norm_key COLLATE "C" ASC
            LIMIT ${req.limit + 1}`,
          params,
        )
      ).rows;
      const page = rows.slice(0, req.limit);
      const totalFacets = Number(
        (merged
          ? await client.query(`${merged} SELECT count(*)::text AS n FROM merged`, params.slice(0, 4))
          : await client.query(
              `SELECT count(*)::text AS n FROM catalog_facets f
                WHERE f.user_id = $1 AND f.generation_id = $2 AND f.scope = $3 AND f.beat_count > 0`,
              [uid, lib.active_generation_id, req.scope],
            )
        ).rows[0].n,
      );
      const startOrdinal = cur ? cur.startOrdinal : 0;
      const base = {
        kind: 'facets',
        tenantId: uid,
        vaultId: lib.vault_id,
        generationId: lib.active_generation_id,
        era: lib.authority_era,
        epoch: lib.authority_epoch,
        revision: lib.revision,
        searchProfile: SEARCH_PROFILE,
        sortProfile: SORT_PROFILE,
        scope: req.scope,
        q: req.q,
        limit: req.limit,
        totalMatched: totalFacets,
        ...(req.mix ? { mix: true } : {}),
      };
      const last = page[page.length - 1];
      const out = {
        items: page.map(facetDto),
        startOrdinal,
        totalFacets,
        revision: lib.revision,
        epoch: lib.authority_epoch,
        authorityEra: lib.authority_era,
        nextCursor:
          rows.length > req.limit
            ? signer.sign({
                ...base,
                direction: 'forward',
                boundary: { tuple: [last.beat_count, last.rep_label, last.norm_key], inclusive: false },
                startOrdinal: startOrdinal + page.length,
              })
            : null,
      };
      if (mixOn) {
        const shared = owners.length
          ? Number((await client.query(`SELECT count(*)::text AS n ${gallery.sharedFromSql('$2')}`, [uid, owners])).rows[0].n)
          : 0;
        out.sharedFacet = mix ? gallery.sharedFacetDto(shared) : null;
      }
      return out;
    });
  }

  return { listFacets };
}

module.exports = { createFacetLists };
