'use strict';
// La página de una lista: el contexto que firma su cursor, la comprobación de un cursor recibido y la respuesta con sus cursores firmados.

const { CatalogQueryError } = require('./cursor');
const { LIMITS, SORT_PROFILE, SEARCH_PROFILE } = require('./list-request');
const { MIX_CURSOR } = require('./list-sql');

const { PAGE_MAX_BYTES } = LIMITS;

function contextDto(lib) {
  return {
    authority: 'POSTGRES',
    authorityEra: lib.authority_era,
    epoch: lib.authority_epoch,
    revision: lib.revision,
    generationId: lib.active_generation_id,
    migrationState: lib.migration_state,
    sortProfile: SORT_PROFILE,
    searchProfile: SEARCH_PROFILE,
    counts: {
      active: Number(lib.active_count),
      trash: Number(lib.trash_count),
      purging: Number(lib.purging_count),
      pending: Number(lib.pending_count),
    },
  };
}

// ---------- cursor ↔ contexto ----------
function cursorBase(lib, uid, req) {
  return {
    kind: 'beats',
    tenantId: uid,
    vaultId: lib.vault_id,
    generationId: lib.active_generation_id,
    era: lib.authority_era,
    epoch: lib.authority_epoch,
    revision: lib.revision,
    searchProfile: SEARCH_PROFILE,
    sortProfile: SORT_PROFILE,
    filterHash: req.filterHash,
    sort: req.sort,
    order: req.order,
    limit: req.limit,
    ...(req.mix ? { mix: MIX_CURSOR } : {}),
  };
}

function createListPages({ signer }) {
  function verifyCursor(token, lib, uid, req, kind = 'beats') {
    const { payload } = signer.verify(token);
    const bad = (reason) => new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason });
    if (payload.kind !== kind) throw bad('KIND');
    // Ajeno o incongruente con la petición → 400 genérico sin datos de otra cuenta.
    if (payload.tenantId !== uid) throw bad('TENANT');
    // Un cursor sin `order` (emitido antes de existir la dirección) vale como 'asc'.
    if (
      kind === 'beats' &&
      (payload.filterHash !== req.filterHash ||
        payload.sort !== req.sort ||
        (payload.order ?? 'asc') !== req.order ||
        payload.limit !== req.limit)
    )
      throw bad('REQUEST_MISMATCH');
    if (kind === 'facets' && (payload.scope !== req.scope || payload.limit !== req.limit)) throw bad('REQUEST_MISMATCH');
    // Propio pero viejo → 409 CURSOR_STALE.
    if (
      payload.vaultId !== lib.vault_id ||
      payload.generationId !== lib.active_generation_id ||
      payload.era !== lib.authority_era ||
      payload.epoch !== lib.authority_epoch ||
      payload.revision !== lib.revision ||
      payload.searchProfile !== SEARCH_PROFILE ||
      payload.sortProfile !== SORT_PROFILE
    ) {
      throw new CatalogQueryError('CURSOR_STALE', 409, 'cursor belongs to a previous revision or context', {
        current_revision: lib.revision,
      });
    }
    // Ola 6: un cursor de antes de encender (o apagar) la galería mixta tiene otra tupla: viejo, no inválido.
    // La lista lleva la versión de su tupla (MIX_CURSOR); las facetas, que no ordenan por puntuación, siguen con mix: true.
    if ((payload.mix ?? null) !== (req.mix === true ? (kind === 'beats' ? MIX_CURSOR : true) : null))
      throw new CatalogQueryError('CURSOR_STALE', 409, 'cursor belongs to a previous revision or context', {
        current_revision: lib.revision,
      });
    if (!['forward', 'backward', 'first'].includes(payload.direction)) throw bad('DIRECTION');
    if (payload.direction !== 'first' && (!payload.boundary || typeof payload.boundary.inclusive !== 'boolean')) throw bad('BOUNDARY');
    if (!Number.isSafeInteger(payload.startOrdinal) || payload.startOrdinal < 0) throw bad('ORDINAL');
    if (payload.totalMatched !== null && !Number.isSafeInteger(payload.totalMatched)) throw bad('TOTAL');
    return payload;
  }

  // Firma fuera de la transacción y acota el tamaño serializado (2 MiB → 413 CATALOG_PAGE_TOO_LARGE).
  function finishPage(r) {
    const body = {
      items: r.items,
      authorityEra: r.context.authorityEra,
      epoch: r.context.epoch,
      revision: r.context.revision,
      generationId: r.context.generationId,
      sortProfile: SORT_PROFILE,
      searchProfile: SEARCH_PROFILE,
      totalLibrary: r.totalLibrary,
      totalMatched: r.totalMatched,
      startOrdinal: r.startOrdinal,
      nextCursor: r.cursors.next ? signer.sign(r.cursors.next) : null,
      previousCursor: r.cursors.previous ? signer.sign(r.cursors.previous) : null,
      resumeCursor: signer.sign(r.cursors.resume),
    };
    if (r.resolution)
      Object.assign(body, {
        resolution: r.resolution,
        resolvedOffset: r.resolvedOffset,
        requestedOffset: r.requestedOffset,
        anchorOrdinal: r.startOrdinal,
      });
    if (r.totalShared !== undefined) body.totalShared = r.totalShared; // Ola 6: solo en la galería mixta
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    if (bytes > PAGE_MAX_BYTES)
      throw new CatalogQueryError('CATALOG_PAGE_TOO_LARGE', 413, 'serialized page exceeds 2 MiB', { bytes, max_bytes: PAGE_MAX_BYTES });
    return body;
  }

  return { verifyCursor, finishPage };
}

module.exports = { contextDto, cursorBase, createListPages };
