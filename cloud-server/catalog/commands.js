'use strict';
// T07 — Mutaciones del catálogo (CONTRATO C5/C6, C12-r4 §4 selección/bulk y §6 rename, NATIVO r2.1 §7).
//  - Toda mutación: validar antes de BEGIN → catalog_libraries FOR UPDATE → autoridad POSTGRES / IDLE / era+época → idempotencia
//    (clave por usuario; mismo contenido → resultado persistido, distinto → 409 IDEMPOTENCY_MISMATCH) → beats FOR UPDATE en orden de
//    beat_id → versión y estado → cambio → version+1, revision+1, evento, resultado → COMMIT. Sin red, sin Telegram, sin ID3.
//  - PATCH edita un beat (documento canónico v2 + proyecciones + tags + grupos/facetas). Un no-op con la misma intención no suma
//    versión ni revisión y persiste su resultado. Trash/restore: lote ≤50 atómico (todo o nada ante un conflicto).
//  - Selección server-side (CAS selection_version + idempotencyKey), rangos inclusivos evaluados con el sort de creación.
//  - Operaciones bulk/rename por lotes ≤50 invocables (stepOperation); journal + checkpoint + avance de revisión en la misma transacción;
//    una escritura externa (revisión distinta de la esperada) detiene el siguiente lote con CONFLICT conservando lo confirmado.
// El scheduling durable de los pasos es T10; aquí los pasos son funciones de módulo.
// Ola 4 (S3, DISENO-OLA4 §2.3 y §8 D2/Q7): PATCH y BULK_PATCH aceptan `sharing: {privacy}` (público/privado del beat). Escribe la fila de
// catalog_beat_sharing bajo el lock del beat; published_at lo pone el trigger de 0071. Un beat en una carpeta toma la visibilidad de ella:
// pedir otra → 409 FOLDER_CONTROLS_VISIBILITY (en lote, NOT_EXECUTED con ese detalle). Cambiar la privacidad sube versión y revisión aunque
// el documento no cambie. El primer paso a PUBLIC crea el perfil (profiles.ensureProfileInTx) en el mismo mutate. A la papelera, el beat
// sale de su carpeta y pasa a PRIVATE; restaurarlo no lo vuelve a publicar.

const crypto = require('crypto');
const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const {
  deepDiff,
  applyPatchToDoc,
  tagsEqual,
  writeBeatDoc,
  refreshBeatTagFacets,
  PATCH_BEAT_COLUMNS,
  patchBeatDto,
} = require('./beat-projection');
const history = require('./history');
const rules = require('./metadata-rules');
const { TUPLES } = require('./list-sql');
const { SORTS } = require('./list-request');
const facets = require('./facets');
const { nameKey, assertNameFree, findNameOwner } = require('./name-uniqueness');
const { insertDoorInTx } = require('./door-store');
const { ensureProfileInTx } = require('./profiles');
const { requireIdempotencyKey } = require('./requests');

const BATCH_MAX = 50;
const BODY_METADATA_BYTES = 64 * 1024;
const BODY_BATCH_BYTES = 256 * 1024;
const TRASH_RETENTION_DAYS = 14;
const RANK_STEP = 1000n;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BULK_KINDS = Object.freeze(['BULK_PATCH', 'BULK_TRASH', 'BULK_RESTORE']);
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

// ---------- documento canónico v2 y proyecciones (codec T04) ----------
function docChanged(before, after) {
  return deepDiff(before, after).length > 0;
}
// T16/V09 — bulk add/remove de tags sobre BULK_PATCH (payload.tagsOp); nunca reemplaza el conjunto (eso sigue siendo TAG_RENAME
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
async function normKeysOf(client, uid, gen, beatIds) {
  if (!beatIds.length) return [];
  return (
    await client.query(
      'SELECT DISTINCT norm_key FROM catalog_beat_tags WHERE user_id = $1 AND generation_id = $2 AND beat_id = ANY($3::text[])',
      [uid, gen, beatIds],
    )
  ).rows.map((r) => r.norm_key);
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
// lookGate (Ola 8, inyectada: looks/public-gate.js): con la foto de perfil encendida, pasar a PUBLIC exige haber creado el perfil (409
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

// ---------- transacción de mutación ----------
// lookGate: «nada público sin perfil» (Ola 8, looks/public-gate.lookGateOf; la arma catalog-assembly) o null (sin esa regla).
function createCatalogCommands({
  pool = null,
  authority = null,
  catalogConfig = null,
  lookGate = null,
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogCommands requires the catalog authority');

  const libraryTx = createLibraryTx({ pool, authority, variant: 'commands' });
  const archive = catalogConfig?.historyEnabled === true;
  // Idempotencia C5: misma clave y mismo hash → resultado persistido; distinto → 409 sin efectos.
  async function idempotency(client, uid, key, hash) {
    requireIdempotencyKey(key);
    const r = (
      await client.query(
        'SELECT operation_id, request_hash, result_json, status FROM catalog_operations WHERE user_id = $1 AND idempotency_key = $2',
        [uid, key],
      )
    ).rows[0];
    if (!r) return null;
    if (r.request_hash !== hash)
      throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {
        operation_id: r.operation_id,
      });
    return { replay: true, operationId: r.operation_id, result: r.result_json ? JSON.parse(r.result_json) : null, status: r.status };
  }
  async function recordOperation(client, uid, ctx, { kind, key, hash, payload, result, status = 'COMPLETED', extra = {} }) {
    const operationId = `op-${randomUUID()}`;
    await client.query(
      `INSERT INTO catalog_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key,
        request_hash, payload_json, result_json, status, set_id, selection_id, selection_version, expected_revision,
        total_frozen, frontier_beat_id, completed_at)
        VALUES ($1, $2, $3, $4::uuid, $5::bigint, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::bigint, $16::bigint, $17, CASE
          WHEN $11 IN ('COMPLETED','PARTIAL','CANCELLED') THEN now() ELSE NULL END)`,
      [
        uid,
        operationId,
        ctx.generation_id,
        ctx.authority_era,
        ctx.authority_epoch,
        kind,
        key,
        hash,
        canonicalJson(payload),
        result ? canonicalJson(result) : null,
        status,
        extra.setId || null,
        extra.selectionId || null,
        extra.selectionVersion ?? null,
        extra.expectedRevision ?? null,
        extra.totalFrozen ?? 0,
        extra.frontierBeatId || null,
      ],
    );
    return operationId;
  }
  // withSharing: añade sharing { privacy, publishedAt } (la respuesta de un PATCH con sharing).
  const beatDto = async (client, uid, gen, beatId, { withSharing = false } = {}) => {
    const r = (
      await client.query(
        `SELECT ${PATCH_BEAT_COLUMNS}${
          withSharing
            ? `,
        (SELECT json_build_object('privacy', s.privacy, 'publishedAt', s.published_at) FROM catalog_beat_sharing s
          WHERE s.owner_user_id = b.user_id AND s.beat_id = b.beat_id) AS sharing`
            : ''
        }
          FROM catalog_beats b
          WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = $3`,
        [uid, gen, beatId],
      )
    ).rows[0];
    const dto = patchBeatDto(r);
    if (!dto || !withSharing) return dto;
    const sh = r.sharing || { privacy: 'PRIVATE', publishedAt: null };
    return { ...dto, sharing: { privacy: sh.privacy, publishedAt: sh.publishedAt ? new Date(sh.publishedAt).toISOString() : null } };
  };

  // ---------- PATCH /catalog/v1/beats/:id ----------
  async function patchBeat({ userId, beatId, era, epoch, idempotencyKey, expectedVersion, ifMatch = null, patch, sharing } = {}) {
    if (typeof beatId !== 'string' || !beatId) throw inputInvalid('BEAT_ID');
    if (Buffer.byteLength(JSON.stringify(patch ?? null), 'utf8') > BODY_METADATA_BYTES)
      throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'patch exceeds 64 KiB', { max_bytes: BODY_METADATA_BYTES });
    const share = sharingOf(sharing);
    // patch y/o sharing: con sharing solo, el documento no se toca.
    const v =
      share && (patch === undefined || patch === null) ? { ok: true, set: {} } : rules.validatePatch(patch, { allowArtworkRemoval: true });
    if (!v.ok) throw inputInvalid('PATCH', { errors: v.errors });
    const expected = parseVersion(expectedVersion, ifMatch);
    const payload = { kind: 'PATCH', target: beatId, patch: v.set, expectedVersion: expected, ...(share ? { sharing: share } : {}) };
    const hash = sha256Hex(canonicalJson(payload));
    return libraryTx.mutate(userId, { era, epoch }, async (tx) => {
      const { client, ctx, uid } = tx;
      const replay = await idempotency(client, uid, idempotencyKey, hash);
      if (replay) return { ...replay.result, replay: true, operationId: replay.operationId };
      const { noop, revision, eventSeq, profile } = await patchBeatInTx(tx, { beatId, set: v.set, share, expected, archive, lookGate });
      const beat = await beatDto(client, uid, ctx.generation_id, beatId, { withSharing: Boolean(share) });
      const result = { noop, beat, revision, ...(noop ? {} : { eventSeq }), ...(profile ? { profile } : {}) };
      const operationId = await recordOperation(client, uid, ctx, { kind: 'PATCH', key: idempotencyKey, hash, payload, result });
      return { ...result, replay: false, operationId };
    });
  }
  function parseVersion(expectedVersion, ifMatch) {
    const fromHeader = ifMatch == null ? null : (/^W\/"[0-9]+-([0-9]+)"$/.exec(String(ifMatch)) || [])[1] || null;
    const fromBody = expectedVersion == null ? null : String(expectedVersion);
    if (fromBody !== null && !/^[1-9][0-9]{0,17}$/.test(fromBody)) throw inputInvalid('EXPECTED_VERSION');
    if (fromHeader !== null && fromBody !== null && fromHeader !== fromBody) throw inputInvalid('IF_MATCH_MISMATCH');
    const v = fromBody ?? fromHeader;
    if (v === null) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
    return v;
  }

  // ---------- trash / restore (lote ≤50 atómico) ----------
  function parseBatch(items) {
    if (!Array.isArray(items) || items.length < 1) throw inputInvalid('BATCH_EMPTY');
    if (items.length > BATCH_MAX) throw inputInvalid('BATCH_TOO_LARGE', { max: BATCH_MAX });
    if (Buffer.byteLength(JSON.stringify(items), 'utf8') > BODY_BATCH_BYTES)
      throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'batch exceeds 256 KiB', { max_bytes: BODY_BATCH_BYTES });
    const out = [];
    const seen = new Set();
    for (const it of items) {
      if (!it || typeof it.beatId !== 'string' || !it.beatId) throw inputInvalid('BATCH_ITEM');
      const ev = String(it.expectedVersion ?? '');
      if (!/^[1-9][0-9]{0,17}$/.test(ev)) throw inputInvalid('EXPECTED_VERSION', { beatId: it.beatId });
      if (seen.has(it.beatId)) throw inputInvalid('BATCH_DUPLICATE', { beatId: it.beatId });
      seen.add(it.beatId);
      out.push({ beatId: it.beatId, expectedVersion: ev });
    }
    return out.sort((a, b) => Buffer.compare(Buffer.from(a.beatId), Buffer.from(b.beatId)));
  }
  async function trashOne(client, uid, gen, row) {
    const pos = (
      await client.query(
        'SELECT coalesce(max(export_position), -1) + 1 AS p FROM catalog_trash_entries WHERE user_id = $1 AND generation_id = $2',
        [uid, gen],
      )
    ).rows[0].p;
    const trashId = `trash-${randomUUID()}`;
    const r = await client.query(
      `UPDATE catalog_beats SET state = 'TRASH', version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, row.beat_id],
    );
    // Ola 4: sale de su carpeta y pasa a PRIVATE (restaurarlo no lo vuelve a publicar).
    await client.query(
      `UPDATE catalog_beat_sharing
        SET privacy = 'PRIVATE', folder_id = NULL, version = version + 1, updated_at = now()
        WHERE owner_user_id = $1 AND beat_id = $2 AND (privacy <> 'PRIVATE' OR folder_id IS NOT NULL)`,
      [uid, row.beat_id],
    );
    await client.query(
      `INSERT INTO catalog_trash_entries(user_id, generation_id, beat_id, beat_state, wrapper_present, trash_id, trashed_at,
        purge_after, wrapper_json, export_position)
        VALUES ($1, $2, $3, 'TRASH', true, $4, now(), now() + make_interval(days => ${TRASH_RETENTION_DAYS}), $5, $6)`,
      [uid, gen, row.beat_id, trashId, canonicalJson({ trash_id: trashId }), pos],
    );
    return r.rows[0].version;
  }
  async function restoreOne(client, uid, gen, row) {
    // Restaurar no puede crear un duplicado de un beat ACTIVO: se rechaza con NAME_TAKEN (renombra el beat activo o el de la papelera antes).
    await assertNameFree(client, uid, gen, JSON.parse(row.legacy_json).name, row.beat_id);
    const tomb = await client.query(`SELECT 1 FROM catalog_tombstones WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
      uid,
      gen,
      row.beat_id,
    ]);
    if (tomb.rows.length) throw new CatalogQueryError('PURGE_PENDING', 409, 'beat has a tombstone', { beatId: row.beat_id });
    const maxRank = (
      await client.query(
        `SELECT coalesce(max(manual_rank), 0)::text AS r FROM catalog_beats
          WHERE user_id = $1 AND generation_id = $2 AND state = 'ACTIVE'`,
        [uid, gen],
      )
    ).rows[0].r;
    const rank = (BigInt(maxRank) + RANK_STEP).toString();
    await client.query(`DELETE FROM catalog_trash_entries WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
      uid,
      gen,
      row.beat_id,
    ]);
    const r = await client.query(
      `UPDATE catalog_beats
        SET state = 'ACTIVE', manual_rank = $4::numeric, version = version + 1, updated_at = now()
        WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS version`,
      [uid, gen, row.beat_id, rank],
    );
    return r.rows[0].version;
  }
  async function transitionBatch({ userId, era, epoch, idempotencyKey, items } = {}, mode) {
    const batch = parseBatch(items);
    const payload = { kind: mode, items: batch };
    const hash = sha256Hex(canonicalJson(payload));
    const from = mode === 'TRASH' ? 'ACTIVE' : 'TRASH';
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, publish }) => {
      const gen = ctx.generation_id;
      const replay = await idempotency(client, uid, idempotencyKey, hash);
      if (replay) return { ...replay.result, replay: true, operationId: replay.operationId };
      const rows = await lockBeats(
        client,
        uid,
        gen,
        batch.map((b) => b.beatId),
      );
      const byId = new Map(rows.map((r) => [r.beat_id, r]));
      const conflicts = [];
      for (const it of batch) {
        const row = byId.get(it.beatId);
        if (!row || row.state === 'PURGED') conflicts.push({ beatId: it.beatId, reason: 'NOT_FOUND' });
        else if (row.version !== it.expectedVersion)
          conflicts.push({ beatId: it.beatId, reason: 'VERSION_CONFLICT', currentVersion: row.version });
        else if (row.state !== from)
          conflicts.push({ beatId: it.beatId, reason: row.state === 'PURGING' ? 'PURGE_PENDING' : 'STATE_CONFLICT', state: row.state });
      }
      if (conflicts.length)
        throw new CatalogQueryError('VERSION_CONFLICT', 409, `${mode.toLowerCase()} batch rejected: no item was applied`, { conflicts });
      const results = [];
      const ids = batch.map((b) => b.beatId);
      // Facetas por delta: los grupos NO se reescriben; state/manual_rank siguen al beat por la FK ON UPDATE CASCADE (0026).
      const facetsBefore = await facets.snapshotGroups(client, uid, gen, ids);
      for (const it of batch) {
        const version =
          mode === 'TRASH'
            ? await trashOne(client, uid, gen, byId.get(it.beatId))
            : await restoreOne(client, uid, gen, byId.get(it.beatId));
        results.push({ beatId: it.beatId, version });
      }
      const n = batch.length;
      const { revision } = await publish({ counters: mode === 'TRASH' ? { active: -n, trash: n } : { active: n, trash: -n } });
      await facets.applyFacetDelta(client, uid, gen, facetsBefore, await facets.snapshotGroups(client, uid, gen, ids), revision);
      const kind = mode === 'TRASH' ? 'BEAT_TRASHED' : 'BEAT_RESTORED';
      await publish({ events: results.map(({ beatId, version }) => ({ kind, beatId, version })) });
      const result = { items: results, revision };
      const operationId = await recordOperation(client, uid, ctx, { kind: mode, key: idempotencyKey, hash, payload, result });
      return { ...result, replay: false, operationId };
    });
  }
  const trashBeats = (a) => transitionBatch(a, 'TRASH');
  const restoreBeats = (a) => transitionBatch(a, 'RESTORE');

  // ---------- selección (C12-r4 §4) ----------
  async function countSelected(client, uid, selectionId, sort) {
    const params = [uid, selectionId];
    return (await client.query(`SELECT count(*)::text AS n ${MEMBERS_FROM} AND ${selectedPredicateSql(sort, params, '$2')}`, params))
      .rows[0].n;
  }
  async function createSelection({ userId, era, epoch, setId, sort = 'rating', defaultSelected = false, consumerId } = {}) {
    if (typeof setId !== 'string' || !ID_RE.test(setId)) throw inputInvalid('SET_ID');
    if (!SORTS.includes(sort)) throw inputInvalid('ENUM', { param: 'sort' });
    if (typeof defaultSelected !== 'boolean') throw inputInvalid('DEFAULT_SELECTED');
    if (typeof consumerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(consumerId)) throw inputInvalid('CONSUMER');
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

  // ---------- rename de tags (C12-r4 §6) ----------
  async function previewTagRename({ userId, from, to } = {}) {
    if (typeof from !== 'string' || !from.trim()) throw inputInvalid('RENAME_FROM');
    const target = rules.validateTag(to);
    if (!target.valid) throw inputInvalid('RENAME_TO', { reason: target.reason });
    const fromKey = rules.normalizeTag(from);
    return libraryTx.read(userId, async ({ client, ctx: lib, uid }) => {
      const counts = (
        await client.query(
          `SELECT b.state, count(*)::int AS n FROM catalog_beat_tag_groups g
            JOIN catalog_beats b USING (user_id, generation_id, beat_id)
            WHERE g.user_id = $1 AND g.generation_id = $2 AND g.norm_key = $3 AND b.state IN ('ACTIVE', 'TRASH')
            GROUP BY b.state`,
          [uid, lib.active_generation_id, fromKey],
        )
      ).rows;
      const n = (st) => counts.find((c) => c.state === st)?.n || 0;
      const existing = (
        await client.query(
          `SELECT coalesce(sum(beat_count), 0)::int AS n FROM catalog_facets
            WHERE user_id = $1 AND generation_id = $2 AND norm_key = $3`,
          [uid, lib.active_generation_id, target.normalized],
        )
      ).rows[0].n;
      return {
        from: fromKey,
        to: target.normalized,
        countActive: n('ACTIVE'),
        countTrash: n('TRASH'),
        mergesInto: existing > 0 ? existing : 0,
        revision: lib.revision,
        epoch: lib.authority_epoch,
        authorityEra: lib.authority_era,
      };
    });
  }
  // Renombra en el documento: sustituye solo los tags cuyo norm coincide con `from`; deduplica cadenas exactamente iguales preservando orden.
  function renameTagsInDoc(doc, fromKey, to) {
    if (!Array.isArray(doc.tags)) return null;
    const next = [];
    const seen = new Set();
    let changed = false;
    for (const t of doc.tags) {
      const v = typeof t === 'string' && rules.normalizeTag(t) === fromKey ? to : t;
      if (v !== t) changed = true;
      if (typeof v === 'string') {
        if (seen.has(v)) {
          changed = true;
          continue;
        }
        seen.add(v);
      }
      next.push(v);
    }
    return changed ? { ...doc, tags: next } : null;
  }
  // ---------- operaciones bulk (C12-r4 §4) y rename como operación ----------
  const OP_SQL = `SELECT o.operation_id, o.kind, o.status, o.set_id, o.selection_id,
    o.selection_version::text AS selection_version, o.expected_revision::text AS expected_revision,
    o.committed_revision::text AS committed_revision, o.total_frozen::text AS total_frozen,
    o.confirmed::text AS confirmed, o.not_executed::text AS not_executed, o.cancelled::text AS cancelled,
    o.conflict_batch_seq, o.next_slot::text AS next_slot, o.frontier_beat_id, o.payload_json, o.result_json,
    o.generation_id, o.created_at, o.updated_at, o.completed_at
    FROM catalog_operations o
    WHERE o.user_id = $1 AND o.operation_id = $2`;
  const opDto = (o, extra = {}) => ({
    operationId: o.operation_id,
    kind: o.kind,
    status: o.status,
    setId: o.set_id,
    selectionId: o.selection_id,
    selectionVersion: o.selection_version,
    expectedRevision: o.expected_revision,
    committedRevision: o.committed_revision,
    progress: {
      total: Number(o.total_frozen),
      confirmed: Number(o.confirmed),
      notExecuted: Number(o.not_executed),
      cancelled: Number(o.cancelled),
      conflictBatchSeq: o.conflict_batch_seq,
    },
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    completedAt: o.completed_at,
    ...extra,
  });

  async function createOperation({
    userId,
    era,
    epoch,
    idempotencyKey,
    kind,
    selectionId = null,
    selectionVersion = null,
    patch = null,
    rename = null,
    tagsOp = null,
    sharing = null,
  } = {}) {
    if (!['BULK_PATCH', 'BULK_TRASH', 'BULK_RESTORE', 'TAG_RENAME'].includes(kind)) throw inputInvalid('OPERATION_KIND');
    if (tagsOp !== null && tagsOp !== undefined && kind !== 'BULK_PATCH')
      throw inputInvalid('BULK_TAGS_OP', { reason: 'tagsOp only applies to BULK_PATCH' });
    const share = sharingOf(sharing);
    if (share && kind !== 'BULK_PATCH') throw inputInvalid('SHARING', { reason: 'sharing only applies to BULK_PATCH' });
    let validatedPatch = null;
    let renameSpec = null;
    let validatedTagsOp = null;
    if (kind === 'BULK_PATCH') {
      const v = rules.validatePatch(patch ?? {});
      const onlyNoFields = !v.ok && v.errors.length === 1 && v.errors[0].field === '$' && v.errors[0].reason === 'patch has no fields';
      if (!v.ok && !(onlyNoFields && (tagsOp || share))) throw inputInvalid('PATCH', { errors: v.errors });
      if ('tags' in v.set)
        throw inputInvalid('BULK_PATCH_TAGS', {
          hint: 'bulk patch cannot replace tags; use TAG_RENAME for one tag or tagsOp add/remove for a batch',
        });
      validatedPatch = v.set;
      // Bulk add/remove de tags (C12-V-INTERACTION: "bulk desde Drawer con reporte por lote"); nunca reemplaza el conjunto.
      if (tagsOp !== null && tagsOp !== undefined) {
        if (typeof tagsOp !== 'object' || Array.isArray(tagsOp) || !['add', 'remove'].includes(tagsOp.op))
          throw inputInvalid('BULK_TAGS_OP', { reason: 'tagsOp must be {op:"add"|"remove", tags:[...]}' });
        if (!Array.isArray(tagsOp.tags) || tagsOp.tags.length === 0)
          throw inputInvalid('BULK_TAGS_OP', { reason: 'tagsOp.tags must be a non-empty array' });
        if (tagsOp.tags.length > rules.TAGS_MAX) throw inputInvalid('BULK_TAGS_OP', { reason: `at most ${rules.TAGS_MAX} tags` });
        const seen = new Set();
        const normalizedTags = [];
        for (const t of tagsOp.tags) {
          if (typeof t !== 'string') throw inputInvalid('BULK_TAGS_OP_ITEM', { reason: 'tag must be a string' });
          const r = rules.validateTag(t);
          if (!r.valid) throw inputInvalid('BULK_TAGS_OP_ITEM', { tag: t, reason: r.reason });
          if (!seen.has(r.normalized)) {
            seen.add(r.normalized);
            normalizedTags.push(r.normalized);
          }
        }
        validatedTagsOp = { op: tagsOp.op, tags: normalizedTags };
      }
      if (Object.keys(validatedPatch).length === 0 && !validatedTagsOp && !share)
        throw inputInvalid('PATCH', { errors: [{ field: '$', reason: 'patch has no fields' }] });
    }
    if (kind === 'TAG_RENAME') {
      if (!rename || typeof rename.from !== 'string' || !rename.from.trim()) throw inputInvalid('RENAME_FROM');
      const t = rules.validateTag(rename.to);
      if (!t.valid) throw inputInvalid('RENAME_TO', { reason: t.reason });
      renameSpec = { from: rules.normalizeTag(rename.from), to: t.normalized };
    } else {
      if (typeof selectionId !== 'string' || !ID_RE.test(selectionId)) throw inputInvalid('SELECTION_ID');
      if (!/^[0-9]{1,18}$/.test(String(selectionVersion ?? ''))) throw inputInvalid('SELECTION_VERSION');
    }
    const payload = {
      kind,
      selectionId,
      selectionVersion: selectionVersion == null ? null : String(selectionVersion),
      patch: validatedPatch,
      rename: renameSpec,
      tagsOp: validatedTagsOp,
      ...(share ? { sharing: share } : {}),
    };
    const hash = sha256Hex(canonicalJson(payload));
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, enqueue }) => {
      const replay = await idempotency(client, uid, idempotencyKey, hash);
      if (replay) {
        const o = (await client.query(OP_SQL, [uid, replay.operationId])).rows[0];
        return opDto(o, { replay: true });
      }
      if (share?.privacy === 'PUBLIC' && lookGate) await lookGate.assertInTx(client, uid);
      let extra = { expectedRevision: ctx.revision };
      if (kind === 'TAG_RENAME') {
        const total = (
          await client.query(
            `SELECT count(*)::text AS n FROM catalog_beat_tag_groups g
              JOIN catalog_beats b USING (user_id, generation_id, beat_id)
              WHERE g.user_id = $1 AND g.generation_id = $2 AND g.norm_key = $3 AND b.state IN ('ACTIVE', 'TRASH')`,
            [uid, ctx.generation_id, renameSpec.from],
          )
        ).rows[0].n;
        extra = { ...extra, totalFrozen: total };
      } else {
        const s = (await client.query(`${SELECTION_SQL} FOR UPDATE OF s`, [uid, selectionId])).rows[0];
        if (!s) throw notFound('selection');
        if (s.status !== 'ACTIVE' || s.selection_version !== String(selectionVersion))
          throw new CatalogQueryError('SELECTION_CONFLICT', 409, 'selection is not ACTIVE at that version', {
            status: s.status,
            current_version: s.selection_version,
          });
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
        await client.query(`UPDATE catalog_selections SET status = 'FROZEN', updated_at = now() WHERE user_id = $1 AND selection_id = $2`, [
          uid,
          selectionId,
        ]);
        extra = { ...extra, setId: s.set_id, selectionId, selectionVersion: s.selection_version, totalFrozen: s.selected_count };
      }
      const operationId = await recordOperation(client, uid, ctx, {
        kind,
        key: idempotencyKey,
        hash,
        payload,
        result: null,
        status: 'QUEUED',
        extra,
      });
      // T10: los lotes los ejecuta el worker (job idempotente por operación).
      await enqueue({ jobId: `job-op-${operationId}`, kind: 'OPERATION_STEP', operationId, payload: { operationId } });
      const o = (await client.query(OP_SQL, [uid, operationId])).rows[0];
      return opDto(o, { replay: false, created: true });
    });
  }
  // Un lote ≤50: miembros seleccionados desde next_slot (o beats con el tag desde frontier). Journal + checkpoint + revisión en la misma transacción.
  async function stepOperation({ userId, era, epoch, operationId, batch = BATCH_MAX } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    if (!Number.isInteger(batch) || batch < 1 || batch > BATCH_MAX) throw inputInvalid('BATCH', { max: BATCH_MAX });
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, publish }) => {
      const gen = ctx.generation_id;
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (!['QUEUED', 'RUNNING', 'CANCELLING'].includes(o.status)) return opDto(o, { advanced: 0 });
      const batchSeq = Number(
        (
          await client.query(
            'SELECT coalesce(max(batch_seq), 0) + 1 AS s FROM catalog_operation_batches WHERE user_id = $1 AND operation_id = $2',
            [uid, operationId],
          )
        ).rows[0].s,
      );
      const payload = JSON.parse(o.payload_json);
      // Miembros del lote
      let members;
      if (o.kind === 'TAG_RENAME') {
        const p = [uid, gen, payload.rename.from, batch + 1];
        let frontier = '';
        if (o.frontier_beat_id) {
          p.push(o.frontier_beat_id);
          frontier = ` AND b.beat_id COLLATE "C" > $5::text COLLATE "C"`;
        }
        members = (
          await client.query(
            `SELECT b.beat_id, b.version::text AS expected_version, NULL::bigint AS slot
              FROM catalog_beat_tag_groups g
              JOIN catalog_beats b USING (user_id, generation_id, beat_id)
              WHERE g.user_id = $1 AND g.generation_id = $2 AND g.norm_key = $3 AND b.state IN ('ACTIVE', 'TRASH')${frontier}
              ORDER BY b.beat_id COLLATE "C" LIMIT $4`,
            p,
          )
        ).rows;
      } else {
        const s = (await client.query(SELECTION_SQL, [uid, o.selection_id])).rows[0];
        const params = [uid, o.selection_id, o.next_slot, batch + 1];
        members = (
          await client.query(
            `SELECT m.beat_id, m.expected_version::text AS expected_version, m.slot::text AS slot ${MEMBERS_FROM}
              AND m.slot >= $3::bigint AND ${selectedPredicateSql(s.sort, params, '$2')}
              ORDER BY m.slot LIMIT $4`,
            params,
          )
        ).rows;
      }
      const more = members.length > batch;
      const take = members.slice(0, batch);
      if (o.status === 'CANCELLING') {
        // Cancelación: los lotes siguientes no se ejecutan; se registra lo pendiente como cancelado.
        const remaining = Number(o.total_frozen) - Number(o.confirmed) - Number(o.not_executed);
        await client.query(
          `UPDATE catalog_operations
            SET status = 'CANCELLED', cancelled = $3::bigint, completed_at = now()
            WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId, Math.max(0, remaining)],
        );
        if (o.selection_id)
          await client.query(
            `UPDATE catalog_selections SET status = 'INVALIDATED', updated_at = now()
              WHERE user_id = $1 AND selection_id = $2 AND status = 'FROZEN'`,
            [uid, o.selection_id],
          );
        return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { advanced: 0 });
      }
      if (!take.length) {
        const final = Number(o.not_executed) > 0 ? 'PARTIAL' : 'COMPLETED';
        await client.query(`UPDATE catalog_operations SET status = $3, completed_at = now() WHERE user_id = $1 AND operation_id = $2`, [
          uid,
          operationId,
          final,
        ]);
        if (o.selection_id)
          await client.query(
            `UPDATE catalog_selections SET status = 'INVALIDATED', updated_at = now()
              WHERE user_id = $1 AND selection_id = $2 AND status = 'FROZEN'`,
            [uid, o.selection_id],
          );
        return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { advanced: 0 });
      }
      // Escritura externa desde el último commit propio → CONFLICT sin ejecutar este lote (lo confirmado se conserva).
      if (o.expected_revision !== ctx.revision) {
        await client.query(
          `INSERT INTO catalog_operation_batches(user_id, operation_id, batch_seq, from_slot, to_slot, item_count, status)
            VALUES ($1,$2,$3,$4::bigint,$5::bigint,0,'CONFLICT')`,
          [uid, operationId, batchSeq, o.next_slot, o.next_slot],
        );
        await client.query(
          `UPDATE catalog_operations SET status = 'CONFLICT', conflict_batch_seq = $3 WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId, batchSeq],
        );
        return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], {
          advanced: 0,
          conflict: { reason: 'REVISION_CHANGED', expected_revision: o.expected_revision, current_revision: ctx.revision },
        });
      }
      const ids = take.map((m) => m.beat_id).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const rows = await lockBeats(client, uid, gen, ids, archive);
      const byId = new Map(rows.map((r) => [r.beat_id, r]));
      const items = [];
      let conflict = null;
      for (const m of take) {
        const row = byId.get(m.beat_id);
        if (!row) {
          items.push({ beatId: m.beat_id, result: 'NOT_EXECUTED', detail: 'NOT_FOUND' });
          continue;
        }
        if (o.kind !== 'TAG_RENAME' && row.version !== m.expected_version) {
          conflict = { beatId: m.beat_id, reason: 'VERSION_CONFLICT', expected: m.expected_version, current: row.version };
          break;
        }
        items.push({ beatId: m.beat_id, row, fromVersion: row.version });
      }
      if (conflict) {
        await client.query(
          `INSERT INTO catalog_operation_batches(user_id, operation_id, batch_seq, from_slot, to_slot, item_count, status)
            VALUES ($1,$2,$3,$4::bigint,$5::bigint,$6,'CONFLICT')`,
          [uid, operationId, batchSeq, take[0].slot ?? 0, take[take.length - 1].slot ?? 0, take.length],
        );
        await client.query(
          `INSERT INTO catalog_operation_batch_items(user_id, operation_id, batch_seq, beat_id, result, from_version, detail)
            VALUES ($1,$2,$3,$4,'CONFLICT',$5::bigint,$6)`,
          [uid, operationId, batchSeq, conflict.beatId, conflict.current, conflict.reason],
        );
        await client.query(
          `UPDATE catalog_operations SET status = 'CONFLICT', conflict_batch_seq = $3 WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId, batchSeq],
        );
        return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { advanced: 0, conflict });
      }
      // Aplicar
      let applied = 0;
      let notExecuted = 0;
      const touched = [];
      const rewriteIds = [];
      let delta = { active: 0, trash: 0 };
      const events = [];
      let madePublic = false;
      const facetsBefore = await facets.snapshotGroups(client, uid, gen, ids);
      const edits = [];
      const stateOnly = new Set(); // trash/restore: los grupos NO se reescriben (FK ON UPDATE CASCADE propaga state/manual_rank)
      // Ola 8: una operación que publica, creada antes de encender la foto de perfil, no publica sin perfil.
      const publicBlocked =
        o.kind === 'BULK_PATCH' && payload.sharing?.privacy === 'PUBLIC' && lookGate !== null && !(await lookGate.hasInTx(client, uid));
      for (const it of items) {
        if (!it.row) {
          notExecuted++;
          continue;
        }
        const row = it.row;
        const doc = JSON.parse(row.legacy_json);
        if (o.kind === 'BULK_PATCH') {
          if (row.state !== 'ACTIVE') {
            it.result = 'NOT_EXECUTED';
            it.detail = `STATE_${row.state}`;
            notExecuted++;
            continue;
          }
          if (publicBlocked) {
            it.result = 'NOT_EXECUTED';
            it.detail = lookGate.code;
            notExecuted++;
            continue;
          }
          let after = payload.patch && Object.keys(payload.patch).length ? applyPatchToDoc(doc, payload.patch) : doc;
          if (payload.tagsOp)
            after =
              (payload.tagsOp.op === 'add' ? addTagsToDoc(after, payload.tagsOp.tags) : removeTagsFromDoc(after, payload.tagsOp.tags)) ??
              after;
          const shared = payload.sharing ? await writeSharing(client, uid, row.beat_id, payload.sharing) : { status: 'SAME' };
          if (shared.status === 'FOLDER') {
            it.result = 'NOT_EXECUTED';
            it.detail = 'FOLDER_CONTROLS_VISIBILITY';
            notExecuted++;
            continue;
          }
          const sharingChanged = shared.status === 'CHANGED';
          const changedDoc = docChanged(doc, after);
          if (!changedDoc && !sharingChanged) {
            it.result = 'NOOP';
            it.toVersion = row.version;
            applied++;
            continue;
          }
          if (changedDoc) {
            edits.push({ it, row, after, sharingChanged });
            continue;
          }
          const version = await bumpBeat(client, uid, gen, row.beat_id);
          if (sharingChanged && payload.sharing.privacy === 'PUBLIC') madePublic = true;
          it.result = 'APPLIED';
          it.toVersion = version;
          applied++;
          touched.push(row.beat_id);
          events.push(['BEAT_PATCHED', row.beat_id, version, sharingChanged ? { sharing: true } : null]);
        } else if (o.kind === 'BULK_TRASH' || o.kind === 'BULK_RESTORE') {
          const want = o.kind === 'BULK_TRASH' ? 'ACTIVE' : 'TRASH';
          if (row.state !== want) {
            it.result = 'NOT_EXECUTED';
            it.detail = `STATE_${row.state}`;
            notExecuted++;
            continue;
          }
          if (o.kind === 'BULK_RESTORE') {
            const tomb = await client.query(`SELECT 1 FROM catalog_tombstones WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
              uid,
              gen,
              row.beat_id,
            ]);
            if (tomb.rows.length) {
              it.result = 'NOT_EXECUTED';
              it.detail = 'PURGE_PENDING';
              notExecuted++;
              continue;
            }
          }
          // Un nombre ocupado deja fuera ese beat, no el lote entero.
          if (o.kind === 'BULK_RESTORE' && (await findNameOwner(client, uid, gen, doc.name, row.beat_id))) {
            it.result = 'NOT_EXECUTED';
            it.detail = 'NAME_TAKEN';
            notExecuted++;
            continue;
          }
          const version = o.kind === 'BULK_TRASH' ? await trashOne(client, uid, gen, row) : await restoreOne(client, uid, gen, row);
          delta =
            o.kind === 'BULK_TRASH'
              ? { active: delta.active - 1, trash: delta.trash + 1 }
              : { active: delta.active + 1, trash: delta.trash - 1 };
          stateOnly.add(row.beat_id);
          it.result = 'APPLIED';
          it.toVersion = version;
          applied++;
          touched.push(row.beat_id);
          events.push([o.kind === 'BULK_TRASH' ? 'BEAT_TRASHED' : 'BEAT_RESTORED', row.beat_id, version]);
        } else {
          // TAG_RENAME: metadata de tags, sin tocar estado, fechas ni referencias
          const after = renameTagsInDoc(doc, payload.rename.from, payload.rename.to);
          if (!after) {
            it.result = 'NOOP';
            it.toVersion = row.version;
            applied++;
            continue;
          }
          edits.push({ it, row, after, sharingChanged: false });
        }
      }
      if (archive && edits.length)
        await archiveEdits(client, {
          uid,
          gen,
          action: o.kind,
          operationId,
          changes: edits.map(({ row, after }) => history.change(row, after)),
        });
      for (const { it, row, after, sharingChanged } of edits) {
        const tagsChanged = !tagsEqual(JSON.parse(row.legacy_json).tags, after.tags);
        const { version } = await writeBeatDoc(client, uid, gen, row.beat_id, after, { tagsChanged, hasArtwork: row.has_artwork });
        if (tagsChanged) rewriteIds.push(row.beat_id);
        if (sharingChanged && payload.sharing.privacy === 'PUBLIC') madePublic = true;
        it.result = 'APPLIED';
        it.toVersion = version;
        applied++;
        touched.push(row.beat_id);
        events.push([
          o.kind === 'TAG_RENAME' ? 'TAGS_RENAMED' : 'BEAT_PATCHED',
          row.beat_id,
          version,
          sharingChanged ? { sharing: true } : null,
        ]);
      }
      if (madePublic) await profileCreated(client, uid);
      const { revision } = await publish({ counters: touched.length ? delta : undefined });
      // Facetas por delta bajo el lock de biblioteca; solo se reescriben los grupos de los beats cuyos tags cambiaron.
      const facetIds = [...new Set([...rewriteIds, ...stateOnly])];
      if (facetIds.length) {
        await facets.insertGroups(client, uid, gen, rewriteIds);
        const facetSet = new Set(facetIds);
        await facets.applyFacetDelta(
          client,
          uid,
          gen,
          facetsBefore.filter((r) => facetSet.has(r.beat_id)),
          await facets.snapshotGroups(client, uid, gen, facetIds),
          revision,
        );
      }
      await publish({
        events: events.map(([kind, beatId, version, payload]) => ({ kind, beatId, version, operationId, ...(payload ? { payload } : {}) })),
      });
      await client.query(
        `INSERT INTO catalog_operation_batches(user_id, operation_id, batch_seq, from_slot, to_slot, item_count, status,
          committed_revision)
          VALUES ($1,$2,$3,$4::bigint,$5::bigint,$6,'COMMITTED',$7::bigint)`,
        [uid, operationId, batchSeq, take[0].slot ?? 0, take[take.length - 1].slot ?? 0, take.length, revision],
      );
      for (const it of items)
        await client.query(
          `INSERT INTO catalog_operation_batch_items(user_id, operation_id, batch_seq, beat_id, result, from_version, to_version,
            detail)
            VALUES ($1,$2,$3,$4,$5,$6::bigint,$7::bigint,$8)`,
          [uid, operationId, batchSeq, it.beatId, it.result, it.fromVersion ?? null, it.toVersion ?? null, it.detail ?? null],
        );
      const nextSlot = o.kind === 'TAG_RENAME' ? o.next_slot : (BigInt(take[take.length - 1].slot) + 1n).toString();
      const frontier = o.kind === 'TAG_RENAME' ? take[take.length - 1].beat_id : o.frontier_beat_id;
      const finished = !more;
      const confirmed = Number(o.confirmed) + applied;
      const ne = Number(o.not_executed) + notExecuted;
      const status = finished ? (ne > 0 ? 'PARTIAL' : 'COMPLETED') : 'RUNNING';
      await client.query(
        `UPDATE catalog_operations
          SET status = $3, confirmed = $4::bigint, not_executed = $5::bigint, next_slot = $6::bigint, frontier_beat_id = $7,
            expected_revision = $8::bigint, committed_revision = $8::bigint, completed_at = CASE
            WHEN $3 IN ('COMPLETED', 'PARTIAL') THEN now() ELSE NULL END
          WHERE user_id = $1 AND operation_id = $2`,
        [uid, operationId, status, confirmed, ne, nextSlot, frontier, revision],
      );
      if (finished && o.selection_id)
        await client.query(
          `UPDATE catalog_selections SET status = 'INVALIDATED', updated_at = now()
            WHERE user_id = $1 AND selection_id = $2 AND status = 'FROZEN'`,
          [uid, o.selection_id],
        );
      if (finished) await publish({ events: [{ kind: 'OPERATION_STATUS', operationId, payload: { status } }] });
      return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { advanced: take.length, batchSeq, revision });
    });
  }
  async function getOperation({ userId, operationId, detailsAfter = null } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.status(userId, async ({ client, uid }) => {
      const o = (await client.query(OP_SQL, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      const params = [uid, operationId, BATCH_MAX + 1];
      let after = '';
      if (detailsAfter) {
        const m = /^([0-9]+):(.+)$/.exec(String(detailsAfter));
        if (!m) throw inputInvalid('DETAILS_CURSOR');
        params.push(Number(m[1]), m[2]);
        after = ' AND (i.batch_seq, i.beat_id COLLATE "C") > ($4::int, $5::text COLLATE "C")';
      }
      const items = (
        await client.query(
          `SELECT i.batch_seq, i.beat_id, i.result, i.from_version::text AS from_version, i.to_version::text AS to_version,
            i.detail
            FROM catalog_operation_batch_items i
            WHERE i.user_id = $1 AND i.operation_id = $2${after} ORDER BY i.batch_seq, i.beat_id COLLATE "C" LIMIT $3`,
          params,
        )
      ).rows;
      const page = items.slice(0, BATCH_MAX);
      const batches = (
        await client.query(
          `SELECT batch_seq, status, item_count, committed_revision::text AS committed_revision
            FROM catalog_operation_batches
            WHERE user_id = $1 AND operation_id = $2 ORDER BY batch_seq`,
          [uid, operationId],
        )
      ).rows;
      return opDto(o, {
        batches: batches.map((b) => ({
          batchSeq: b.batch_seq,
          status: b.status,
          itemCount: b.item_count,
          committedRevision: b.committed_revision,
        })),
        details: page.map((i) => ({
          batchSeq: i.batch_seq,
          beatId: i.beat_id,
          result: i.result,
          fromVersion: i.from_version,
          toVersion: i.to_version,
          detail: i.detail,
        })),
        detailsNext: items.length > BATCH_MAX ? `${page[page.length - 1].batch_seq}:${page[page.length - 1].beat_id}` : null,
      });
    });
  }
  async function cancelOperation({ userId, era, epoch, operationId } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (['COMPLETED', 'PARTIAL', 'CANCELLED'].includes(o.status)) return opDto(o, { changed: false });
      const pending = Number(o.total_frozen) - Number(o.confirmed) - Number(o.not_executed);
      const direct = o.status === 'QUEUED' || o.status === 'CONFLICT' || o.status === 'BLOCKED';
      if (direct) {
        await client.query(
          `UPDATE catalog_operations
            SET status = 'CANCELLED', cancelled = $3::bigint, completed_at = now()
            WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId, Math.max(0, pending)],
        );
        if (o.selection_id)
          await client.query(
            `UPDATE catalog_selections SET status = 'INVALIDATED', updated_at = now()
              WHERE user_id = $1 AND selection_id = $2 AND status = 'FROZEN'`,
            [uid, o.selection_id],
          );
      } else if (o.status === 'RUNNING') {
        await client.query(`UPDATE catalog_operations SET status = 'CANCELLING' WHERE user_id = $1 AND operation_id = $2`, [
          uid,
          operationId,
        ]);
      }
      return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { changed: true });
    });
  }
  // CONFLICT → RUNNING solo con una revisión explícita igual a la actual (reanudar no es retry ciego).
  async function resumeOperation({ userId, era, epoch, operationId, revision } = {}) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    const requestedRevision = String(revision ?? '');
    if (!/^[1-9][0-9]{0,17}$/.test(requestedRevision)) throw inputInvalid('REVISION');
    const jobId = `job-op-${operationId}-resume-${requestedRevision}`;
    if (!ID_RE.test(jobId)) throw inputInvalid('OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, ctx, uid, enqueue }) => {
      const o = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!o) throw notFound('operation');
      if (o.status !== 'CONFLICT') {
        const { rows } = await client.query(
          "SELECT 1 FROM catalog_jobs WHERE job_id = $1 AND user_id = $2 AND operation_id = $3 AND kind = 'OPERATION_STEP'",
          [jobId, uid, operationId],
        );
        if (rows.length) return opDto(o, { resumed: true, replay: true });
        throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
      }
      if (requestedRevision !== ctx.revision)
        throw new CatalogQueryError('REVISION_MISMATCH', 409, 'revision provided is not the current one', {
          current_revision: ctx.revision,
        });
      await client.query(
        `UPDATE catalog_operations
          SET status = 'RUNNING', expected_revision = $3::bigint, conflict_batch_seq = NULL
          WHERE user_id = $1 AND operation_id = $2`,
        [uid, operationId, ctx.revision],
      );
      await enqueue({ jobId, kind: 'OPERATION_STEP', operationId, payload: { operationId, resumedAt: ctx.revision } });
      return opDto((await client.query(OP_SQL, [uid, operationId])).rows[0], { resumed: true });
    });
  }

  return Object.freeze({
    patchBeat,
    trashBeats,
    restoreBeats,
    createSelection,
    applySelectionOp,
    getSelection,
    releaseSelection,
    previewTagRename,
    createOperation,
    stepOperation,
    getOperation,
    cancelOperation,
    resumeOperation,
    limits: Object.freeze({ BATCH_MAX, BODY_METADATA_BYTES, BODY_BATCH_BYTES, TRASH_RETENTION_DAYS }),
  });
}

function buildCatalogCommands(options = null) {
  return options && options.pool && options.authority ? createCatalogCommands(options) : null;
}

module.exports = {
  BATCH_MAX,
  BODY_METADATA_BYTES,
  BODY_BATCH_BYTES,
  TRASH_RETENTION_DAYS,
  BULK_KINDS,
  applyPatchToDoc,
  docChanged,
  addTagsToDoc,
  removeTagsFromDoc,
  normKeysOf,
  selectedBeatIdsInTx,
  patchBeatInTx,
  createCatalogCommands,
  buildCatalogCommands,
};
