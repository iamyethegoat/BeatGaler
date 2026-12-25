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
const { BATCH_MAX, BODY_METADATA_BYTES, BODY_BATCH_BYTES } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { PATCH_BEAT_COLUMNS, patchBeatDto } = require('./beat-projection');
const rules = require('./metadata-rules');
const { idempotency, createOperationLog } = require('./operation-log');
const { sharingOf, patchBeatInTx } = require('./beat-edit');
const { TRASH_RETENTION_DAYS, createTrash } = require('./trash');
const { createSelections } = require('./selection');
const { createBulkOperations } = require('./bulk-operations');
const { createBulkStep } = require('./bulk-step');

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
function parseVersion(expectedVersion, ifMatch) {
  const fromHeader = ifMatch == null ? null : (/^W\/"[0-9]+-([0-9]+)"$/.exec(String(ifMatch)) || [])[1] || null;
  const fromBody = expectedVersion == null ? null : String(expectedVersion);
  if (fromBody !== null && !/^[1-9][0-9]{0,17}$/.test(fromBody)) throw inputInvalid('EXPECTED_VERSION');
  if (fromHeader !== null && fromBody !== null && fromHeader !== fromBody) throw inputInvalid('IF_MATCH_MISMATCH');
  const v = fromBody ?? fromHeader;
  if (v === null) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
  return v;
}

// ---------- transacción de mutación ----------
// lookGate: «nada público sin perfil» (Ola 8, looks/public-gate.lookGateOf; la arma catalog-assembly) o null (sin esa regla).
function createCatalogCommands({
  pool = null,
  authority = null,
  catalogConfig = null,
  lookGate = null,
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (!authority || typeof authority.requireLibraryForMutation !== 'function')
    throw new Error('createCatalogCommands requires the catalog authority');

  const libraryTx = createLibraryTx({ pool, authority, variant: 'commands' });
  const archive = catalogConfig?.historyEnabled === true;

  const { recordOperation } = createOperationLog({ randomUUID });
  const { trashOne, restoreOne, trashBeats, restoreBeats } = createTrash({ libraryTx, randomUUID, recordOperation });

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

  return Object.freeze({
    patchBeat,
    trashBeats,
    restoreBeats,
    ...createSelections({ libraryTx, randomUUID }),
    ...createBulkOperations({ libraryTx, lookGate, recordOperation }),
    ...createBulkStep({ libraryTx, archive, lookGate, trashOne, restoreOne }),
    limits: Object.freeze({ BATCH_MAX, BODY_METADATA_BYTES, BODY_BATCH_BYTES, TRASH_RETENTION_DAYS }),
  });
}

function buildCatalogCommands(options = null) {
  return options && options.pool && options.authority ? createCatalogCommands(options) : null;
}

module.exports = { createCatalogCommands, buildCatalogCommands };
