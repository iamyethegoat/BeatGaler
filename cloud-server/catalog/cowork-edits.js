'use strict';

const { BODY_METADATA_BYTES, patchBeatInTx } = require('./commands');
const { coworkOnceInTx } = require('./cowork');
const { enabled, ownerOf, requirePlan, requireCoworkEditInTx } = require('./cowork-access');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { COWORK, expectedVersion } = require('./history-contract');
const { validatePatch } = require('./metadata-rules');
const { requestHash } = require('./requests');

function createCoworkEdits({ pool, libraryTx, catalogConfig, resolveAccess, doorStore, lockUsers }) {
  async function patchBeat({
    userId: actorId, era, epoch, grantId, grantVersion, beatId, ifMatch, expectedVersion: bodyVersion,
    idempotencyKey, patch, ...extra
  } = {}) {
    if (!enabled(catalogConfig)) throw notFound('cowork');
    if (Object.keys(extra).length) throw inputInvalid('COWORK_PATCH');
    if (typeof beatId !== 'string' || !beatId) throw inputInvalid('BEAT_ID');
    if (typeof grantVersion !== 'string' || !/^[1-9][0-9]{0,17}$/.test(grantVersion)) throw inputInvalid('GRANT_VERSION');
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
  return { patchBeat };
}

module.exports = { createCoworkEdits };
