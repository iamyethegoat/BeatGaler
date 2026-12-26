'use strict';
// Editar un beat dentro de una transacción: bloqueo, documento, tags, portada, visibilidad, historial y versión. Lo usan el PATCH, los lotes
// y el colaborador.

const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { deepDiff, applyPatchToDoc, tagsEqual, writeBeatDoc, refreshBeatTagFacets } = require('./beat-projection');
const history = require('./history');
const rules = require('./metadata-rules');
const facets = require('./facets');
const { nameKey, assertNameFree } = require('./name-uniqueness');
const { insertDoorInTx } = require('./door-store');
const { ensureProfileInTx } = require('./profiles');

const PRIVACIES = Object.freeze(['PRIVATE', 'PUBLIC']);

function sharingOf(sharing) {
  if (sharing == null) return null;
  const valid = (k) => k === 'privacy' && PRIVACIES.includes(sharing.privacy);
  if (typeof sharing !== 'object' || Array.isArray(sharing) || !Object.keys(sharing).length || !Object.keys(sharing).every(valid))
    throw inputInvalid('SHARING');
  return sharing;
}

// La carpeta controla solo la privacidad.
async function writeSharing(client, uid, beatId, share) {
  const cur = (
    await client.query(`SELECT privacy, folder_id FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2 FOR UPDATE`, [
      uid,
      beatId,
    ])
  ).rows[0] || { privacy: 'PRIVATE', folder_id: null };
  const { privacy } = share;
  if (privacy === cur.privacy) return { status: 'SAME' };
  if (cur.folder_id !== null) return { status: 'FOLDER', folderId: cur.folder_id };
  if (privacy === 'PUBLIC' && (await client.query('SELECT catalog_is_saved_copy($1, $2) AS copy', [uid, beatId])).rows[0].copy)
    return { status: 'COPY' };
  await client.query(
    `INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy)
      VALUES ($1, $2, $3)
      ON CONFLICT (owner_user_id, beat_id) DO UPDATE SET privacy = EXCLUDED.privacy, version = catalog_beat_sharing.version + 1,
        updated_at = now()`,
    [uid, beatId, privacy],
  );
  return { status: 'CHANGED' };
}
const folderControls = (folderId) =>
  new CatalogQueryError('FOLDER_CONTROLS_VISIBILITY', 409, 'the folder decides the visibility of its beats', { folderId });
const bumpBeat = async (client, uid, gen, beatId) =>
  (
    await client.query(
      `UPDATE catalog_beats SET version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, beatId],
    )
  ).rows[0].version;
// El primer paso a PUBLIC crea el perfil con su puerta PROFILE. → { handle, created: true } si lo creó; si no, null.
async function profileCreated(client, uid) {
  const { profile, created } = await ensureProfileInTx(client, { uid, insertDoorInTx });
  return created ? { handle: profile.handle, created: true } : null;
}

// ---------- documento canónico v2 y proyecciones ----------
function docChanged(before, after) {
  return deepDiff(before, after).length > 0;
}
// Bulk add/remove de tags sobre BULK_PATCH (payload.tagsOp); nunca reemplaza el conjunto (eso sigue siendo TAG_RENAME
// para un tag o PATCH individual para el set completo). Añade preservando orden y dedupe por norm_key; quita por norm_key.
function addTagsToDoc(doc, tags) {
  const current = Array.isArray(doc.tags) ? doc.tags : [];
  const seen = new Set(current.filter((t) => typeof t === 'string').map((t) => rules.normalizeTag(t)));
  const next = [...current];
  let changed = false;
  for (const t of tags) {
    const n = rules.normalizeTag(t);
    if (!seen.has(n)) {
      seen.add(n);
      next.push(t);
      changed = true;
    }
  }
  return changed ? { ...doc, tags: next } : null;
}
function removeTagsFromDoc(doc, tags) {
  if (!Array.isArray(doc.tags)) return null;
  const removeSet = new Set(tags.map((t) => rules.normalizeTag(t)));
  const next = doc.tags.filter((t) => !(typeof t === 'string' && removeSet.has(rules.normalizeTag(t))));
  return next.length !== doc.tags.length ? { ...doc, tags: next } : null;
}

const lockBeats = async (client, uid, gen, beatIds, archive = false) =>
  (
    await client.query(
      `SELECT beat_id, state, version::text AS version, legacy_json,
        manual_rank::text AS manual_rank${archive ? ', has_artwork' : ''}
        FROM catalog_beats
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = ANY($3::text[]) ORDER BY beat_id COLLATE "C" FOR UPDATE`,
      [uid, gen, beatIds],
    )
  ).rows;

// Acquire the physical locks in one order across all files and beats in this archive.
async function archiveEdits(client, input) {
  const { uid, gen, changes } = input;
  const ids = changes.filter(({ changed }) => changed.fields.length || changed.slots.length).map(({ beat }) => beat);
  if (!ids.length) return;
  await client.query(
    `SELECT catalog_lock_message(chat_id,message_id)
      FROM ( SELECT DISTINCT o.chat_id,o.message_id FROM catalog_current_files f
        JOIN catalog_part_locations l USING(user_id,generation_id,file_id)
        JOIN catalog_media_objects o USING(user_id,object_id)
        WHERE f.user_id=$1 AND f.generation_id=$2 AND f.beat_id=ANY($3::text[])
          AND NOT catalog_is_saved_copy($1,f.beat_id) ) messages
      ORDER BY chat_id,message_id`,
    [uid, gen, ids],
  );
  await history.archiveCurrentInTx(client, input);
}

// The caller owns the library lock, validates the patch, and authorizes any delegated actor.
// lookGate (inyectada: looks/public-gate.js): con la foto de perfil encendida, pasar a PUBLIC exige haber creado el perfil (409
// LOOK_PROFILE_REQUIRED).
async function patchBeatInTx(
  { client, ctx, uid, publish },
  { beatId, expected, set, share = null, archive, actor = uid, lookGate = null },
) {
  const gen = ctx.generation_id;
  const { artwork, ...docSet } = set;
  const removeArtwork = artwork === null;
  const [row] = await lockBeats(client, uid, gen, [beatId], archive);
  if (!row || !['ACTIVE', 'TRASH'].includes(row.state)) throw notFound('beat');
  if (row.state !== 'ACTIVE') throw new CatalogQueryError('BEAT_NOT_ACTIVE', 409, 'only ACTIVE beats can be edited', { state: row.state });
  if (row.version !== expected)
    throw new CatalogQueryError('VERSION_CONFLICT', 409, 'beat version does not match', {
      current_version: row.version,
      expected_version: expected,
    });
  const before = JSON.parse(row.legacy_json);
  const after = applyPatchToDoc(before, docSet);
  // Quitar portada = DESVINCULAR: el slot ARTWORK deja de existir y su versión de archivo pasa a RETIRED (misma retención que un
  // reemplazo). El objeto de Telegram, sus ubicaciones y partes no se tocan: ninguna llamada externa ni borrado físico.
  const artworkSlot = removeArtwork
    ? (
        await client.query(
          `SELECT file_id FROM catalog_current_files
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'`,
          [uid, gen, beatId],
        )
      ).rows[0] || null
    : null;
  if (artworkSlot && after.image_crop != null) after.image_crop = null; // el recorte pertenecía a la portada desvinculada
  // Renombrar: el nuevo nombre no puede coincidir (trim + minúsculas) con otro beat ACTIVO; bajo el lock de la biblioteca.
  if (typeof set.name === 'string' && nameKey(set.name) !== nameKey(before.name))
    await assertNameFree(client, uid, gen, set.name, beatId, { revealOwner: actor === uid });
  const shared = share ? await writeSharing(client, uid, beatId, share) : { status: 'SAME' };
  if (shared.status === 'FOLDER') throw folderControls(shared.folderId);
  if (shared.status === 'COPY') throw new CatalogQueryError('COPY_NOT_SHAREABLE', 409, 'a saved copy is always private', { beatId });
  const sharingChanged = shared.status === 'CHANGED';
  if (sharingChanged && share.privacy === 'PUBLIC' && lookGate) await lookGate.assertInTx(client, uid);
  const profile = sharingChanged && share.privacy === 'PUBLIC' ? await profileCreated(client, uid) : null;
  const changedDoc = docChanged(before, after);
  if (!changedDoc && !artworkSlot && !sharingChanged) return { noop: true, version: row.version, revision: ctx.revision };
  const tagsChanged = changedDoc && !tagsEqual(before.tags, after.tags);
  const facetsBefore = tagsChanged ? await facets.snapshotGroups(client, uid, gen, [beatId]) : [];
  let version;
  if (archive && (changedDoc || artworkSlot)) {
    await archiveEdits(client, { uid, gen, action: 'PATCH', actor, changes: [history.change(row, after, artworkSlot ? ['ARTWORK'] : [])] });
  }
  if (changedDoc) ({ version } = await writeBeatDoc(client, uid, gen, beatId, after, { tagsChanged, hasArtwork: row.has_artwork }));
  if (artworkSlot) {
    await client.query(
      `UPDATE catalog_file_versions
        SET status = 'RETIRED', retained_until = now() + interval '35 days'
        WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`,
      [uid, gen, artworkSlot.file_id],
    );
    await client.query(
      "DELETE FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'",
      [uid, gen, beatId],
    );
    const r = await client.query(
      `UPDATE catalog_beats
        SET has_artwork = false, updated_at = now()${changedDoc ? '' : ', version = version + 1'}
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, beatId],
    );
    version = r.rows[0].version;
  }
  if (sharingChanged && !changedDoc && !artworkSlot) version = await bumpBeat(client, uid, gen, beatId);
  const { revision } = await publish({ counters: { active: 0, trash: 0 } });
  if (tagsChanged) {
    await refreshBeatTagFacets(client, uid, gen, [beatId], facetsBefore, revision);
  }
  const {
    eventSeqs: [eventSeq],
  } = await publish({
    events: [
      {
        kind: 'BEAT_PATCHED',
        beatId,
        version,
        payload: {
          fields: Object.keys(set),
          ...(artworkSlot ? { artworkUnlinked: artworkSlot.file_id } : {}),
          ...(sharingChanged ? { sharing: true } : {}),
        },
      },
    ],
  });
  return { noop: false, version, revision, eventSeq, ...(profile ? { profile } : {}) };
}

module.exports = {
  sharingOf,
  writeSharing,
  bumpBeat,
  profileCreated,
  docChanged,
  addTagsToDoc,
  removeTagsFromDoc,
  lockBeats,
  archiveEdits,
  patchBeatInTx,
};
