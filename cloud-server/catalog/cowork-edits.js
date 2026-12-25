'use strict';

const { BODY_METADATA_BYTES } = require('./contract');
const { patchBeatInTx } = require('./beat-edit');
const { coworkOnceInTx } = require('./cowork');
const { enabled, ownerOf, requirePlan, requireCoworkEditInTx } = require('./cowork-access');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { COWORK, expectedVersion } = require('./history-contract');
const { validatePatch } = require('./metadata-rules');
const { requestHash } = require('./requests');
const { restoreInTx } = require('./history');

const HISTORY_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const GRANT_VERSION = /^[1-9][0-9]{0,17}$/;

function createCoworkEdits({ pool, libraryTx, catalogConfig, resolveAccess, doorStore, lockUsers }) {
  async function patchBeat({
    userId: actorId, era, epoch, grantId, grantVersion, beatId, ifMatch, expectedVersion: bodyVersion,
    idempotencyKey, patch, ...extra
  } = {}) {
    if (!enabled(catalogConfig)) throw notFound('cowork');
    if (Object.keys(extra).length) throw inputInvalid('COWORK_PATCH');
    if (typeof beatId !== 'string' || !beatId) throw inputInvalid('BEAT_ID');
    if (typeof grantVersion !== 'string' || !GRANT_VERSION.test(grantVersion)) throw inputInvalid('GRANT_VERSION');
    const version = expectedVersion(ifMatch, bodyVersion);
    if (Buffer.byteLength(JSON.stringify(patch ?? null), 'utf8') > BODY_METADATA_BYTES) {
      throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'patch exceeds 64 KiB', { max_bytes: BODY_METADATA_BYTES });
    }
    const { ok, set, errors } = validatePatch(patch, { allowArtworkRemoval: true });
    if (!ok) throw inputInvalid('PATCH', { errors });
    if (Object.keys(set).some((field) => field !== 'artwork' && !COWORK.editable.includes(field))) throw inputInvalid('COWORK_PATCH_FIELD');

    const hash = requestHash('cowork.patch', idempotencyKey, {
      era: era ?? null, epoch: epoch ?? null, grantId: grantId ?? null, grantVersion, beatId, version, patch: set,
    });
    const ownerId = await ownerOf(pool, catalogConfig, actorId, grantId, 'received');
    const plan = await requirePlan(resolveAccess, ownerId);
    return libraryTx.mutate(ownerId, { era, epoch }, async (tx) => {
      await requireCoworkEditInTx(tx, { doorStore, lockUsers, plan, actorId, grantId, grantVersion, beatId });
      return coworkOnceInTx(tx.client, { uid: tx.uid, actorId, idempotencyKey, hash }, async () => {
        const effect = await patchBeatInTx(tx, { beatId, expected: version, set, archive: true, actor: actorId });
        return { beatId, version: effect.version, revision: effect.revision, noop: effect.noop };
      });
    });
  }

  // Decisión del propietario (2026-12-19): «si tiene permisos de editar, ¿por qué no tendría permisos de restaurar?». El colaborador restaura
  // una versión del beat de su permiso por el mismo camino delegado que sus ediciones: el actor sale de la sesión y el dueño del permiso,
  // requireCoworkEditInTx (versión del permiso, alcance, amistad, plan del dueño, beat ACTIVE) bajo los mismos cerrojos y en el mismo orden
  // (usuarios → beat → mensajes, como restoreInTx del dueño), idempotencia por actor (catalog_cowork_requests) e If-Match de la versión actual.
  // La restauración es la del dueño (instala el estado archivado como versión NUEVA; el historial lo guarda todo) salvo la puntuación del
  // dueño (history.DELEGATED_KEEPS). La auditoría y el historial nombran al colaborador.
  async function restoreVersion({
    userId: actorId, era, epoch, grantId, grantVersion, beatId, historyId, ifMatch, expectedVersion: bodyVersion,
    idempotencyKey, keepCurrentName, ...extra
  } = {}) {
    if (!enabled(catalogConfig)) throw notFound('cowork');
    if (Object.keys(extra).length) throw inputInvalid('COWORK_RESTORE');
    if (typeof beatId !== 'string' || !beatId || beatId.length > 1024) throw inputInvalid('BEAT_ID');
    if (typeof historyId !== 'string' || !HISTORY_ID.test(historyId)) throw inputInvalid('HISTORY_ID');
    if (typeof grantVersion !== 'string' || !GRANT_VERSION.test(grantVersion)) throw inputInvalid('GRANT_VERSION');
    if (keepCurrentName !== undefined && keepCurrentName !== true) throw inputInvalid('RESTORE');
    const version = expectedVersion(ifMatch, bodyVersion);
    const hash = requestHash('cowork.restore', idempotencyKey, {
      era: era ?? null, epoch: epoch ?? null, grantId: grantId ?? null, grantVersion, beatId, historyId, version, keepCurrentName: !!keepCurrentName,
    });
    const ownerId = await ownerOf(pool, catalogConfig, actorId, grantId, 'received');
    const plan = await requirePlan(resolveAccess, ownerId);
    return libraryTx.mutate(ownerId, { era, epoch }, async (tx) => {
      await requireCoworkEditInTx(tx, { doorStore, lockUsers, plan, actorId, grantId, grantVersion, beatId });
      return coworkOnceInTx(tx.client, { uid: tx.uid, actorId, idempotencyKey, hash }, () => restoreInTx(tx, {
        beatId, historyId, version, keepCurrentName: !!keepCurrentName, actor: actorId, delegated: true,
      }));
    });
  }
  return { patchBeat, restoreVersion };
}

module.exports = { createCoworkEdits };
