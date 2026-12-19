'use strict';

const { CatalogQueryError, notFound, inputInvalid } = require('./cursor');
const { HISTORY_PAGE } = require('./history-contract');
const { noKeyring } = require('./file-keys');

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

function createHistoryMedia({ libraryTx, catalogConfig, cursorSigner, fileKeys, media }) {
  async function read({ userId, beatId, epoch, historyId }, detail, fn) {
    if (catalogConfig?.historyEnabled !== true) throw notFound('history');
    if (typeof beatId !== 'string' || !beatId) throw inputInvalid('BEAT_ID');
    if (detail && (typeof historyId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(historyId)))
      throw inputInvalid('HISTORY_ID');
    return libraryTx.read(userId, async ({ client, uid, ctx }) => {
      if (epoch != null && String(epoch) !== ctx.authority_epoch)
        throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'stale library epoch', {});
      const ids = [uid, ctx.active_generation_id, beatId];
      const beat = (await client.query(`SELECT version::text FROM catalog_beats
        WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND state='ACTIVE'
          AND NOT EXISTS (SELECT FROM catalog_tombstones WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3)
          AND NOT catalog_is_saved_copy($1,$3)`, ids)).rows[0];
      if (!beat) throw notFound('history');
      if (detail) ids.push(historyId);
      return fn(client, ids, ctx, beat.version);
    });
  }

  function listHistory(input) {
    return read(input, false, async (client, ids, ctx, currentVersion) => {
      const { limit = HISTORY_PAGE.default, cursor = null } = input;
      if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE.max) throw inputInvalid('LIMIT');
      const scope = JSON.stringify(['history', ...ids, ctx.authority_era, ctx.authority_epoch]);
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
