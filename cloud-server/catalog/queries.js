'use strict';
// T06 — Consultas paginadas del catálogo (CONTRATO C5, C12-DECISION-RECORD §3.4, §4, §5.2; C12-r4 §3, §6; MATRIZ-V V02).
//  - Solo lectura sobre PostgreSQL: una transacción breve REPEATABLE READ READ ONLY por petición, statement_timeout 1000 ms,
//    tope total 2000 ms → 503 CATALOG_QUERY_TIMEOUT. Nunca 200 vacío ante error; nunca transporte ni INDEX.
//  - Filtros globales en SQL (q = proyección search-js-v1, tags exactos, ANY/ALL, exclusión vence) antes de LIMIT.
//  - Keyset con tupla completa y comparación de filas, en ambas direcciones; cursores HMAC (cursor.js) ligados a tenant,
//    era, época, generación, revisión, perfiles, filtros, sort, order y limit. `edge=last` lee en orden inverso. resumeCursor inclusivo.
//    `order=desc` es el espejo exacto de la tupla completa: mismos índices leídos al revés; la paginación se expresa en la secuencia mostrada.
//  - Resolver legacy acotado (§5.2): único OFFSET permitido, ≤ 10.000; fuera de rango → último bloque por índice inverso.
//  - Conjuntos de consulta (C12-r4 §3): create/step/cancel/release con lotes ≤ 240 invocables por el arnés; T10 los programa.
// Sin importar transporte: solo SQL + crypto.

const crypto = require('crypto');
const { requireUserId } = require('./contract');
const { CatalogQueryError, inputInvalid, createCursorSigner, keysFromEnv, keysFromConfig } = require('./cursor');
const { createLibraryTx, API_TIMEOUT_MS } = require('./library-tx');
const { QUERY_BEAT_COLUMNS, itemDto } = require('./beat-projection');
const { publicProfileSql } = require('./public-visibility');
const { enabled: coworkEnabled } = require('./cowork-access');
const gallery = require('./cowork-gallery');
const { LIMITS, scalar, parseLimit, filterHashOf, parseListRequest, parseFacetsRequest } = require('./list-request');
const { createListPages } = require('./list-page');
const { createBeatLists } = require('./beat-list');
const { createFacetLists } = require('./facet-list');
const { createQuerySets } = require('./query-sets');

const { FILES_LIMIT_MAX } = LIMITS;

function createCatalogQueries({
  pool = null,
  authority = null,
  env,
  catalogConfig,
  cursorKeys = null,
  resolveAccess = null,
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (!authority || typeof authority.availability !== 'function') throw new Error('createCatalogQueries requires the catalog authority');
  let keyring = { keys: cursorKeys, source: 'explicit' };
  if (!cursorKeys) keyring = catalogConfig ? keysFromConfig(catalogConfig.cursorKeys) : keysFromEnv(env);
  const signer = createCursorSigner({ keys: keyring.keys });

  const libraryTx = createLibraryTx({ pool, authority, variant: 'queries', readDeadlineMs: API_TIMEOUT_MS });
  // Ola 6: galería mixta solo con Cowork encendido y el plan de los dueños resoluble (sin resolveAccess, lo de siempre).
  const mixOn = coworkEnabled(catalogConfig) && typeof resolveAccess === 'function';
  async function loadOwners(userId) {
    const uid = requireUserId(userId);
    try {
      return await gallery.sharedOwners(pool, uid, resolveAccess);
    } catch (error) {
      throw libraryTx.translateError(error);
    }
  }

  const { verifyCursor, finishPage } = createListPages({ signer });
  const { listBeats, resolveLegacyNavigation } = createBeatLists({ libraryTx, mixOn, loadOwners, verifyCursor, finishPage });
  const { listFacets } = createFacetLists({ libraryTx, signer, mixOn, loadOwners, verifyCursor });

  // ---------- GET /catalog/v1/beats/:id ----------
  async function getBeat({ userId, beatId } = {}) {
    if (typeof beatId !== 'string' || !beatId || Buffer.byteLength(beatId, 'utf8') > 1024) throw inputInvalid('BEAT_ID');
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const r = await client.query(
        `SELECT ${QUERY_BEAT_COLUMNS}, b.sort_order, b.telegram_topic_id::text AS telegram_topic_id, b.created_at, b.updated_at,
          (SELECT json_build_object('trashId', te.trash_id, 'trashedAt', te.trashed_at, 'purgeAfter', te.purge_after)
            FROM catalog_trash_entries te
            WHERE te.user_id = b.user_id AND te.generation_id = b.generation_id AND te.beat_id = b.beat_id) AS trash,
          (SELECT json_build_object('folderId', f.folder_id, 'name', f.name)
            FROM catalog_beat_sharing s
            JOIN catalog_folders f ON f.user_id = s.owner_user_id AND f.folder_id = s.folder_id
            WHERE s.owner_user_id = b.user_id AND s.beat_id = b.beat_id) AS folder,
          (SELECT json_build_object('sourceBeatId', c.source_beat_id, 'userId', u.id, 'handle', coalesce(p.handle, u.username))
            FROM catalog_beat_copies c
            LEFT JOIN users u ON u.id = c.source_owner_id
              AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)
            LEFT JOIN catalog_public_profiles p ON p.user_id = u.id AND ${publicProfileSql()}
            WHERE c.user_id = b.user_id AND c.generation_id = b.generation_id AND c.beat_id = b.beat_id
              AND c.state = 'ACTIVE') AS copy_source
          FROM catalog_beats b
          WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = $3 AND b.state IN ('ACTIVE', 'TRASH', 'PURGING')`,
        [uid, lib.active_generation_id, beatId],
      );
      const row = r.rows[0];
      if (!row) throw new CatalogQueryError('NOT_FOUND', 404, 'beat is not accessible', {});
      const dto = itemDto(row);
      // Ola 5: procedencia de una copia guardada; source null si el autor borró su cuenta (la Web dice «Deleted account»).
      const src = row.copy_source;
      const copy = dto.copy && {
        ...dto.copy,
        sourceBeatId: src.sourceBeatId,
        source: src.userId === null ? null : { userId: src.userId, handle: src.handle },
      };
      // Ola 4: su carpeta (como mucho una) o null.
      return {
        ...dto,
        copy,
        folder: row.folder || null,
        manualRank: row.manual_rank,
        trash: row.trash || null,
        updatedAt: row.updated_at,
        etag: `W/"${row.id.length}-${row.version}"`,
        authorityEra: lib.authority_era,
        epoch: lib.authority_epoch,
        revision: lib.revision,
        generationId: lib.active_generation_id,
      };
    });
  }

  // ---------- GET /catalog/v1/beats/:id/files (keyset por file_id COLLATE "C", límite 100) ----------
  async function listBeatFiles({ userId, beatId, query = {} } = {}) {
    if (typeof beatId !== 'string' || !beatId) throw inputInvalid('BEAT_ID');
    const limit = parseLimit(scalar(query, 'limit'), { max: FILES_LIMIT_MAX, dflt: FILES_LIMIT_MAX });
    const after = scalar(query, 'after') || null;
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const exists = await client.query(
        `SELECT 1 FROM catalog_beats b
          WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = $3 AND b.state IN ('ACTIVE', 'TRASH', 'PURGING')`,
        [uid, lib.active_generation_id, beatId],
      );
      if (!exists.rows.length) throw new CatalogQueryError('NOT_FOUND', 404, 'beat is not accessible', {});
      const params = [uid, lib.active_generation_id, beatId, limit + 1];
      let keyset = '';
      if (after) {
        params.push(after);
        keyset = ` AND fv.file_id COLLATE "C" > $${params.length}`;
      }
      const r = await client.query(
        `SELECT fv.file_id, fv.role, fv.revision::text AS revision, fv.filename, fv.mime, fv.size_bytes::text AS size_bytes,
          fv.status, fv.verified_sha256,
          (SELECT cf.slot_key FROM catalog_current_files cf
            WHERE cf.user_id = fv.user_id AND cf.generation_id = fv.generation_id AND cf.file_id = fv.file_id LIMIT 1) AS slot,
          (SELECT count(*)::int FROM catalog_file_parts p
            WHERE p.user_id = fv.user_id AND p.generation_id = fv.generation_id AND p.file_id = fv.file_id) AS part_count
          FROM catalog_file_versions fv
          WHERE fv.user_id = $1 AND fv.generation_id = $2 AND fv.beat_id = $3 AND fv.status <> 'DELETED'${keyset}
          ORDER BY fv.file_id COLLATE "C" LIMIT $4`,
        params,
      );
      const rows = r.rows.slice(0, limit);
      return {
        items: rows.map((f) => ({
          fileId: f.file_id,
          role: f.role,
          revision: f.revision,
          filename: f.filename,
          mime: f.mime,
          sizeBytes: f.size_bytes,
          status: f.status,
          verified: f.verified_sha256 !== null,
          slot: f.slot,
          partCount: f.part_count,
          current: f.slot !== null,
        })),
        nextAfter: r.rows.length > limit ? rows[rows.length - 1].file_id : null,
        revision: lib.revision,
        epoch: lib.authority_epoch,
        authorityEra: lib.authority_era,
      };
    });
  }

  return Object.freeze({
    signer,
    keySource: keyring.source,
    parseListRequest,
    parseFacetsRequest,
    filterHashOf,
    listBeats,
    getBeat,
    listBeatFiles,
    resolveLegacyNavigation,
    listFacets,
    ...createQuerySets({ libraryTx, randomUUID }),
    limits: LIMITS,
  });
}

function buildCatalogQueries(options = null) {
  return options && options.pool && options.authority ? createCatalogQueries(options) : null;
}

module.exports = { createCatalogQueries, buildCatalogQueries };
