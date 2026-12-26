'use strict';
// Un lote de una operación: lo ejecuta el worker, en una transacción, con su diario y su punto de avance.

const { ID_RE, BATCH_MAX } = require('./contract');
const { inputInvalid, notFound } = require('./cursor');
const { requireMatch } = require('./inputs');
const { applyPatchToDoc, tagsEqual, writeBeatDoc } = require('./beat-projection');
const history = require('./history');
const rules = require('./metadata-rules');
const facets = require('./facets');
const { findNameOwner } = require('./name-uniqueness');
const {
  writeSharing,
  bumpBeat,
  profileCreated,
  docChanged,
  addTagsToDoc,
  removeTagsFromDoc,
  lockBeats,
  archiveEdits,
} = require('./beat-edit');
const { SELECTION_SQL, selectedPredicateSql, MEMBERS_FROM } = require('./selection');
const { OP_SQL, opDto } = require('./bulk-operations');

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

function createBulkStep({ libraryTx, archive, lookGate, trashOne, restoreOne }) {
  // Un lote ≤50: miembros seleccionados desde next_slot (o beats con el tag desde frontier). Journal + checkpoint + revisión en la misma transacción.
  async function stepOperation({ userId, era, epoch, operationId, batch = BATCH_MAX } = {}) {
    requireMatch(operationId, ID_RE, 'OPERATION_ID');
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
      // Una operación que publica, creada antes de encender la foto de perfil, no publica sin perfil.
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
          // Una carpeta manda sobre sus beats y una copia guardada es siempre privada: ese beat se queda igual y los demás siguen.
          if (shared.status === 'FOLDER' || shared.status === 'COPY') {
            it.result = 'NOT_EXECUTED';
            it.detail = shared.status === 'COPY' ? 'COPY_NOT_SHAREABLE' : 'FOLDER_CONTROLS_VISIBILITY';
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

  return { stepOperation };
}

module.exports = { createBulkStep };
