'use strict';

const { PATCH_FIELDS } = require('./metadata-rules');
const { tagsEqual, deepDiff, writeBeatDoc, refreshBeatTagFacets } = require('./beat-projection');
const { assertNameFree, nameKey } = require('./name-uniqueness');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { mutateOnce } = require('./requests');
const { expectedVersion, ERRORS } = require('./history-contract');
const facets = require('./facets');

const key = (field) => field === 'crop' ? 'image_crop' : field;
function metadata(doc) {
  return Object.fromEntries(PATCH_FIELDS.filter((f) => Object.hasOwn(doc, key(f))).map((f) => [f, doc[key(f)]]));
}

function change(row, after, slots = []) {
  const before = metadata(JSON.parse(row.legacy_json));
  const next = metadata(after);
  const fields = PATCH_FIELDS.filter((f) => deepDiff(before[f], next[f]).length);
  return { beat: row.beat_id, version: row.version, metadata: before, changed: { fields, slots: [...new Set(slots)].sort() } };
}

// Caller owns the library and beat locks. File triggers must see the headers before inserting references.
// Audit describes the incoming state, so the last earlier effect identifies the outgoing author's work even across gaps.
async function archiveCurrentInTx(client, { uid, gen, changes, action, actor = uid, operationId = null, restoredFrom = null }) {
  const entries = changes.filter(({ changed }) => changed.fields.length || changed.slots.length);
  if (!entries.length) return;
  const { rows } = await client.query(`WITH snapshots AS (
    INSERT INTO catalog_beat_history(user_id,generation_id,beat_id,beat_version,metadata_json,actor_id,state_at,action,changed_json)
    SELECT $1,$2,x.beat,x.version,x.metadata::text,a.actor_id,a.occurred_at,$4,x.changed::text
    FROM json_to_recordset($3::json) x(beat text,version bigint,metadata json,changed json)
    LEFT JOIN LATERAL (SELECT actor_id,occurred_at FROM catalog_edit_audit
      WHERE user_id=$1 AND generation_id=$2 AND beat_id=x.beat AND to_version<=x.version
      ORDER BY to_version DESC LIMIT 1) a ON true
    WHERE NOT catalog_is_saved_copy($1,x.beat)
    RETURNING *
  ), effects AS (
    INSERT INTO catalog_edit_audit(user_id,generation_id,beat_id,actor_id,action,from_version,to_version,operation_id,restored_from,slots)
    SELECT user_id,generation_id,beat_id,$5,action,beat_version,beat_version+1,$6,$7,
      ARRAY(SELECT json_array_elements_text(changed_json::json->'slots')) FROM snapshots
  ) SELECT history_id FROM snapshots`, [uid, gen, JSON.stringify(entries), action, actor, operationId, restoredFrom]);
  if (rows.length) await client.query(`INSERT INTO catalog_history_files(user_id,generation_id,beat_id,history_id,slot_key,file_id)
    SELECT user_id,generation_id,beat_id,history_id,slot_key,file_id FROM catalog_beat_history
    JOIN catalog_current_files USING(user_id,generation_id,beat_id)
    WHERE user_id=$1 AND generation_id=$2 AND history_id=ANY($3::uuid[]) ORDER BY file_id`, [uid, gen, rows.map((r) => r.history_id)]);
  if (rows.length && entries.some((e) => e.changed.slots.includes('MASTER'))) {
    await client.query(`UPDATE catalog_prefix_packs SET status='SUPERSEDED',superseded_at=now()
      WHERE user_id=$1 AND generation_id=$2 AND status='PUBLISHED'`, [uid, gen]);
  }
}

// Lo que una restauración del colaborador deja como está (decisión del propietario, 2026-12-19: el colaborador también restaura). El dueño
// restaura el estado archivado entero (los PATCH_FIELDS y los archivos); el colaborador, lo mismo salvo la puntuación del dueño, que no es suya
// (sus estrellas son personales, 0094). Compartir/visibilidad, carpeta, precio/venta y estadísticas nunca forman parte de una instantánea:
// ninguna restauración los toca.
const DELEGATED_KEEPS = Object.freeze(['rating']);

// `actor`: quien restaura (el dueño, o el colaborador por su permiso: entonces `delegated` y la auditoría lo nombra a él).
async function restoreInTx({ client, ctx, uid, publish }, { beatId, historyId, version, keepCurrentName, actor = uid, delegated = false }) {
  const gen = ctx.generation_id;
  const ids = [uid, gen, beatId, historyId];
  const row = (await client.query(`SELECT b.beat_id,b.legacy_json,b.version::text,h.metadata_json
    FROM catalog_beats b JOIN catalog_beat_history h USING(user_id,generation_id,beat_id)
    WHERE b.user_id=$1 AND b.generation_id=$2 AND b.beat_id=$3 AND h.history_id=$4
      AND b.state='ACTIVE' AND NOT catalog_is_saved_copy($1,$3) FOR UPDATE OF b`, ids)).rows[0];
  if (!row) throw notFound('history');
  if (row.version !== version) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'beat changed', { current_version: row.version });
  const before = JSON.parse(row.legacy_json);
  const after = { ...before };
  const saved = JSON.parse(row.metadata_json);
  for (const f of PATCH_FIELDS) {
    if (keepCurrentName && f === 'name') continue;
    if (delegated && DELEGATED_KEEPS.includes(f)) continue;
    if (Object.hasOwn(saved, f)) after[key(f)] = saved[f];
    else delete after[key(f)];
  }
  if (nameKey(after.name) !== nameKey(before.name)) await assertNameFree(client, uid, gen, after.name, beatId);

  // Barrera de mensajes (0092), como archiveEdits y la instalación de una operación: los mensajes vigentes (pasan al historial) y los de
  // la instantánea (vuelven a ser vigentes) se bloquean juntos, en orden de chat y mensaje, antes de comprobarlos y escribir. Sin esto los
  // triggers los bloquearían archivo a archivo y dos restauraciones o una purga podrían esperarse en orden cruzado.
  await client.query(`SELECT catalog_lock_message(chat_id,message_id) FROM (
    SELECT o.chat_id,o.message_id FROM catalog_current_files f
      JOIN catalog_part_locations l USING(user_id,generation_id,file_id)
      JOIN catalog_media_objects o USING(user_id,object_id)
      WHERE f.user_id=$1 AND f.generation_id=$2 AND f.beat_id=$3
    UNION SELECT o.chat_id,o.message_id FROM catalog_history_files h
      JOIN catalog_part_locations l USING(user_id,generation_id,file_id)
      JOIN catalog_media_objects o USING(user_id,object_id)
      WHERE h.user_id=$1 AND h.generation_id=$2 AND h.beat_id=$3 AND h.history_id=$4
  ) messages ORDER BY chat_id,message_id`, ids);

  const { rows } = await client.query(`SELECT slot_key,c.file_id AS old,h.file_id AS target,
      CASE WHEN h.file_id IS NOT NULL THEN catalog_history_intact($1,$2,$3,h.file_id) ELSE true END AS intact
    FROM (SELECT slot_key,file_id FROM catalog_current_files WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3) c
    FULL JOIN (SELECT slot_key,file_id FROM catalog_history_files WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND history_id=$4) h
    USING(slot_key) ORDER BY h.file_id`, ids);
  if (rows.some((r) => !r.intact)) throw new CatalogQueryError('HISTORY_FILE_UNAVAILABLE', ERRORS.HISTORY_FILE_UNAVAILABLE, 'historical file unavailable', {});
  const slots = rows.filter((r) => r.old !== r.target).map((r) => r.slot_key);
  const entry = change(row, after, slots);
  const { changed } = entry;
  if (!slots.length && !changed.fields.length) return { beatId, version, revision: ctx.revision, changed };

  await archiveCurrentInTx(client, { uid, gen, changes: [entry], action: 'RESTORE', actor, restoredFrom: historyId });
  if (slots.length) {
    const targets = rows.filter((r) => r.target).map((r) => r.target);
    const displaced = rows.filter((r) => r.old && !targets.includes(r.old)).map((r) => r.old);
    await client.query(`UPDATE catalog_file_versions SET status='RETIRED',retained_until=now()+interval '35 days'
      WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND file_id=ANY($4::text[])`, [uid, gen, beatId, displaced]);
    await client.query(`UPDATE catalog_file_versions SET status='VERIFIED',retained_until=NULL
      WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND file_id=ANY($4::text[]) AND status='RETIRED'`, [uid, gen, beatId, targets]);
    await client.query('DELETE FROM catalog_current_files WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3', ids.slice(0, 3));
    await client.query(`INSERT INTO catalog_current_files(user_id,generation_id,beat_id,slot_key,file_id)
      SELECT user_id,generation_id,beat_id,slot_key,file_id FROM catalog_history_files
      WHERE user_id=$1 AND generation_id=$2 AND beat_id=$3 AND history_id=$4`, ids);
  }
  const tagsChanged = !tagsEqual(before.tags, after.tags);
  const prior = tagsChanged ? await facets.snapshotGroups(client, uid, gen, [beatId]) : [];
  const hasArtwork = rows.some((r) => r.slot_key === 'ARTWORK' && r.target);
  const result = await writeBeatDoc(client, uid, gen, beatId, after, { tagsChanged, hasArtwork });
  const { revision } = await publish({ counters: { active: 0, trash: 0 } });
  if (tagsChanged) await refreshBeatTagFacets(client, uid, gen, [beatId], prior, revision);
  await publish({ events: [{ kind: 'BEAT_PATCHED', beatId, version: result.version, payload: { cause: 'RESTORE', ...changed } }] });
  return { beatId, version: result.version, revision, changed };
}

function createHistory({ libraryTx, catalogConfig }) {
  return { async restore(input) {
    if (catalogConfig?.historyEnabled !== true) throw notFound('history');
    const { beatId, historyId, keepCurrentName } = input;
    if (typeof beatId !== 'string' || !beatId || typeof historyId !== 'string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(historyId) ||
        (keepCurrentName !== undefined && keepCurrentName !== true)) throw inputInvalid('RESTORE');
    const request = { beatId, historyId, era: input.era, epoch: input.epoch,
      keepCurrentName: !!keepCurrentName, version: expectedVersion(input.ifMatch, input.expectedVersion) };
    return mutateOnce(libraryTx, 'HISTORY_RESTORE', input, request, (tx) => restoreInTx(tx, request));
  } };
}

module.exports = { change, archiveCurrentInTx, createHistory, restoreInTx, DELEGATED_KEEPS };
