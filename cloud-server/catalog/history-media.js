'use strict';

const { CatalogAuthorityError } = require('./authority');
const { CatalogQueryError, notFound, inputInvalid } = require('./cursor');
const { HISTORY_PAGE } = require('./history-contract');
const { noKeyring } = require('./file-keys');
const { enabled: coworkEnabled, ownerOf, scopeSql } = require('./cowork-access');

const SUMMARY = `h.history_id,h.beat_version::text,h.changed_json,h.archived_at,
  CASE WHEN EXISTS (SELECT FROM users u WHERE u.id=h.actor_id)
    AND NOT EXISTS (SELECT FROM account_tombstones t WHERE t.user_id=h.actor_id)
    THEN h.actor_id END AS actor`;
const summary = r => ({
  historyId: r.history_id, version: r.beat_version, actor: r.actor,
  archivedAt: r.archived_at.toISOString(), changed: JSON.parse(r.changed_json),
});
// Quién hizo la versión vigente: el último efecto de edición que llegó hasta ella (la misma regla que da su autor a cada estado archivado).
const CURRENT_ACTOR = `SELECT CASE WHEN EXISTS (SELECT FROM users u WHERE u.id=a.actor_id)
    AND NOT EXISTS (SELECT FROM account_tombstones t WHERE t.user_id=a.actor_id)
    THEN a.actor_id END AS actor FROM catalog_edit_audit a
  WHERE a.user_id=$1 AND a.generation_id=$2 AND a.beat_id=$3 AND a.to_version<=$4::bigint
  ORDER BY a.to_version DESC LIMIT 1`;
const unavailable = () => new CatalogQueryError('HISTORY_FILE_UNAVAILABLE', 409, 'history file unavailable', {});
// El beat de un permiso del colaborador ($1 dueño, $2 colaborador, $3 permiso, $4 beat): el mismo alcance que sus lecturas y ediciones.
const GUEST_SCOPE_SQL = `SELECT 1 ${scopeSql} AND b.beat_id=$4`;

// Sin `guest`: el historial del dueño, sobre su biblioteca (la sesión la elige). Con `guest` ({pool, resolveAccess}; decisión del propietario
// 2026-12-19): el mismo historial leído por un colaborador con un permiso Cowork ACTIVE que cubre el beat (cowork-access.scopeSql: amistad,
// plan del dueño, generación, beat ACTIVE, carpeta), en la instantánea del dueño. Toda entrada lleva `grantId`; el dueño sale del permiso,
// nunca de la petición. Cualquier negativa es el mismo 404 que el resto de Cowork. Restaurar no está aquí: el del dueño es history.js; el del colaborador, cowork-edits.restoreVersion.
function createHistoryMedia({ libraryTx, catalogConfig, cursorSigner, fileKeys, media, guest = null }) {
  async function read(input, detail, fn) {
    const { userId, beatId, epoch, historyId } = input;
    if (catalogConfig?.historyEnabled !== true) throw notFound('history');
    if (guest && !coworkEnabled(catalogConfig)) throw notFound('cowork');
    if (typeof beatId !== 'string' || !beatId || beatId.length > 1024) throw inputInvalid('BEAT_ID');
    if (detail && (typeof historyId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(historyId)))
      throw inputInvalid('HISTORY_ID');
    const owner = guest ? await ownerOf(guest.pool, catalogConfig, userId, input.grantId, 'received') : userId;
    if (guest && !await guest.resolveAccess(owner)) throw notFound('cowork');
    const snapshot = () => libraryTx.read(owner, async ({ client, uid, ctx }) => {
      if (epoch != null && String(epoch) !== ctx.authority_epoch)
        throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'stale library epoch', {});
      if (guest && !(await client.query(GUEST_SCOPE_SQL, [uid, userId, input.grantId, beatId])).rowCount) throw notFound('cowork');
      const ids = [uid, ctx.active_generation_id, beatId];
      const beat = (await client.query(`SELECT version::text FROM catalog_beats
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND state='ACTIVE'
          AND NOT EXISTS (SELECT FROM catalog_tombstones WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3)
          AND NOT catalog_is_saved_copy($1,$3)`, ids)).rows[0];
      if (!beat) throw notFound('history');
      if (detail) ids.push(historyId);
      return fn(client, ids, ctx, beat.version);
    });
    if (!guest) return snapshot();
    try { return await snapshot(); } catch (error) {
      // Para el colaborador, lo que diga la biblioteca del dueño (sin aprovisionar, a reiniciar) o un estado o beat ausente es «no existe».
      if ((error instanceof CatalogAuthorityError || error instanceof CatalogQueryError) && error.status === 404) throw notFound('cowork');
      if (error instanceof CatalogAuthorityError && error.status === 409) throw notFound('cowork');
      throw error;
    }
  }
  // El alcance de un cursor: el beat en la biblioteca del dueño y, para un colaborador, quién lo lee y por qué permiso.
  const scopeOf = (input, ids, ctx) => JSON.stringify(['history', ...ids, ctx.authority_era, ctx.authority_epoch, ...(guest ? [input.userId, input.grantId] : [])]);

  function listHistory(input) {
    return read(input, false, async (client, ids, ctx, currentVersion) => {
      const { limit = HISTORY_PAGE.default, cursor = null } = input;
      if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE.max) throw inputInvalid('LIMIT');
      const scope = scopeOf(input, ids, ctx);
      const page = cursor === null ? null : cursorSigner.verify(cursor).payload;
      if (page && page.scope !== scope) throw inputInvalid('CURSOR_SCOPE');
      const { rows } = await client.query(`SELECT ${SUMMARY} FROM catalog_beat_history h
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND ($4::bigint IS NULL OR beat_version<$4)
        ORDER BY beat_version DESC LIMIT $5`, [...ids, page?.before ?? null, limit + 1]);
      const items = rows.slice(0, limit).map(summary);
      const next = rows.length > limit ? cursorSigner.sign({ scope, before: items.at(-1).version }) : null;
      const currentActor = (await client.query(CURRENT_ACTOR, [...ids, currentVersion])).rows[0]?.actor ?? null;
      return { currentVersion, currentActor, items, next };
    });
  }

  function getHistory(input) {
    return read(input, true, async (client, ids) => {
      const row = (await client.query(`SELECT ${SUMMARY},metadata_json FROM catalog_beat_history h
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND history_id=$4`, ids)).rows[0];
      if (!row) throw notFound('history');
      const { rows: files } = await client.query(`SELECT slot_key AS "slotKey",role,filename
        FROM catalog_history_files JOIN catalog_file_versions USING(user_id,generation_id,beat_id,file_id)
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND history_id=$4 ORDER BY slot_key`, ids);
      return { ...summary(row), metadata: JSON.parse(row.metadata_json), files };
    });
  }

  async function issueHistoryAccess(input) {
    const { row, ctx, ids } = await read(input, true, async (client, ids, ctx) => {
      if (typeof input.slotKey !== 'string' || !input.slotKey) throw inputInvalid('SLOT_KEY');
      const row = await media.loadHistoricalSlot(client, ...ids, input.slotKey);
      if (!row) throw notFound('history');
      if (row.problem) throw unavailable();
      return { row, ctx, ids };
    });
    if (!fileKeys) throw noKeyring();
    let rawKey;
    try {
      rawKey = fileKeys.unwrapKeyRow(row.key, { userId: ids[0] });
      // Un colaborador la recibe como cualquier acceso compartido (shared-media): sin la época ni la revisión de la biblioteca del dueño.
      if (guest) return media.toAccessDto(row, { rawKey, cacheKey: JSON.stringify(['history', input.userId, input.grantId, ...ids, row.fileId, row.revision]) });
      return media.toAccessDto(row, { rawKey, epoch: ctx.authority_epoch, revisionLibrary: ctx.revision,
        cacheKey: JSON.stringify(['history', ...ids, ctx.authority_epoch, row.fileId, row.revision]) });
    } catch (error) {
      if (error.code === 'FILE_KEY_UNAVAILABLE') throw unavailable();
      throw error;
    } finally { rawKey?.fill(0); }
  }
  return Object.freeze({ listHistory, getHistory, issueHistoryAccess });
}

module.exports = { createHistoryMedia };
