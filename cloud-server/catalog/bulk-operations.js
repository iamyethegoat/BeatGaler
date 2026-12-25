'use strict';
// Operaciones por lotes sobre una selección (PATCH, papelera, restaurar) y renombrar un tag: crear, consultar, cancelar y reanudar.

const { canonicalJson, sha256Hex } = require('./authority');
const { ID_RE, BATCH_MAX } = require('./contract');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const rules = require('./metadata-rules');
const { idempotency } = require('./operation-log');
const { sharingOf } = require('./beat-edit');
const { SELECTION_SQL } = require('./selection');

// ---------- operaciones bulk (C12-r4 §4) y rename como operación ----------
const OP_SQL = `SELECT o.operation_id, o.kind, o.status, o.set_id, o.selection_id, o.selection_version::text AS selection_version,
  o.expected_revision::text AS expected_revision, o.committed_revision::text AS committed_revision,
  o.total_frozen::text AS total_frozen, o.confirmed::text AS confirmed, o.not_executed::text AS not_executed,
  o.cancelled::text AS cancelled, o.conflict_batch_seq, o.next_slot::text AS next_slot, o.frontier_beat_id,
  o.payload_json, o.result_json, o.generation_id, o.created_at, o.updated_at, o.completed_at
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

function createBulkOperations({ libraryTx, lookGate, recordOperation }) {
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

  return { previewTagRename, createOperation, getOperation, cancelOperation, resumeOperation };
}

module.exports = { OP_SQL, opDto, createBulkOperations };
