'use strict';
// Instalar una transferencia verificada: el beat nuevo o la versión nueva, sus archivos, objetos, claves y contadores, en una transacción.

const { ID_RE } = require('./contract');
const { canonicalJson } = require('./authority');
const { CatalogQueryError, notFound } = require('./cursor');
const { requireMatch } = require('./inputs');
const {
  applyPatchToDoc,
  nativeBeatDocument,
  beatRowsFromDoc,
  insertBeatDoc,
  replaceBeatMetadata,
  refreshBeatTagFacets,
} = require('./beat-projection');
const history = require('./history');
const { assertNameFree } = require('./name-uniqueness');
const fileKeysMod = require('./file-keys');
const { endWithoutInstalling } = require('./transfer-cancel');
const { fileIdOf, prependRank, legacyPathOf, USAGE_SQL, quotaExtra, OP_SQL, PARTS_SQL, opDto, isCancelling } = require('./transfer-rows');

// Un commit que nunca se admitirá, se repita cuando se repita: la operación termina FAILED con ese motivo. Lo demás (una avería, una espera,
// la biblioteca sin admitir cambios) no la toca. Un conflicto de versión tiene su propio estado. → el motivo, o null.
const REJECTED = Object.freeze([
  'NAME_TAKEN',
  'BEAT_NOT_ACTIVE',
  'QUOTA_EXCEEDED',
  'RESERVATION_INVALID',
  'CATALOG_EPOCH_STALE', // la operación es de otra época o generación de la biblioteca
  'FILE_KEY_MISSING', // la clave no se preparó con la operación: no hay con qué leer el archivo
  'INPUT_INVALID',
]);
const rejectionOf = (error) => {
  // El mensaje está en borrado (0092): no vuelve. Otra regla nativa (un cajón sin abrir, un historial por reparar) puede arreglarse.
  if (error?.code === 'BGN04') return error.message === 'message unavailable' ? 'CATALOG_NATIVE_RULE' : null;
  return REJECTED.includes(error?.code) ? error.code : null;
};

function createTransferInstall({ catalogConfig, resolveAccess, libraryTx, requireDrawers, closeStranded }) {
  // ---------- POST /operations/:id/commit (idempotente; 202 | 200 | 409) ----------
  async function commitOperation({ userId, era, epoch, operationId } = {}) {
    requireMatch(operationId, ID_RE, 'OPERATION_ID');
    return libraryTx.mutate(userId, { era, epoch }, (tx) => install(tx, operationId));
  }
  // `actorId` y `operation` solo llegan de asCollaborator: el colaborador autor de la versión y su operación ya bloqueada.
  async function install(tx, operationId) {
    const { client, uid, enqueue, actorId, operation } = tx;
    const o = operation || (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
    if (!o) throw notFound('operation');
    if (o.delegated && !actorId) {
      const { status } = await closeStranded(tx, o);
      throw Object.assign(new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${status}`, { status }), {
        commit: true,
      });
    }
    if (o.status === 'COMMITTED') return { status: 200, operation: await opDto(client, uid, operationId, { replay: true }) };
    if (isCancelling(o) || ['CANCELED', 'FAILED', 'CONFLICT', 'BLOCKED'].includes(o.status))
      throw new CatalogQueryError('OPERATION_TRANSITION_INVALID', 409, `operation is ${o.status}`, { status: o.status });
    const parts = (await client.query(PARTS_SQL, [uid, operationId])).rows;
    if (parts.some((p) => p.dispatch_state !== 'VERIFIED')) {
      // El commit solicitado se completa por el worker cuando todas las partes estén verificadas (202 ahora).
      await enqueue({ jobId: `job-commit-${operationId}`, kind: 'TRANSFER_COMMIT', operationId, payload: { reason: 'CLIENT_COMMIT' } });
      return {
        status: 202,
        operation: await opDto(client, uid, operationId, {
          pending: parts.filter((p) => p.dispatch_state !== 'VERIFIED').map((p) => p.part_key),
        }),
      };
    }
    if (o.status !== 'READY')
      await client.query(`UPDATE catalog_transfer_operations SET status = 'READY' WHERE user_id = $1 AND operation_id = $2`, [
        uid,
        operationId,
      ]);
    await client.query('SAVEPOINT install');
    try {
      return await installVerified(tx, o, parts);
    } catch (error) {
      const reason = rejectionOf(error);
      if (!reason) throw error;
      await client.query('ROLLBACK TO SAVEPOINT install');
      await endWithoutInstalling(client, uid, o, { status: 'FAILED', lastError: reason });
      throw Object.assign(error, { commit: true });
    }
  }
  async function installVerified({ client, ctx, uid, publish, actorId }, o, parts) {
    const operationId = o.operation_id;
    const gen = o.generation_id;
    if (gen !== ctx.generation_id || o.authority_epoch !== ctx.authority_epoch)
      throw new CatalogQueryError('CATALOG_EPOCH_STALE', 409, 'operation belongs to a previous epoch/generation', {});
    const intent = JSON.parse(o.intent_json);
    // Revalidación: versión/estado, Access/cuota y reserva HELD. Vencida no importa: comprobar aquí la cuota ES la readmisión
    // (subida larga, cliente suspendido o ausente); el barrido nunca toca lo verificado.
    if (o.kind === 'IMPORT') {
      const res = (
        await client.query('SELECT state FROM catalog_reservations WHERE user_id = $1 AND operation_id = $2 FOR UPDATE', [uid, operationId])
      ).rows[0];
      if (!res || res.state !== 'HELD')
        throw new CatalogQueryError('RESERVATION_INVALID', 409, 'reservation is not held', { state: res ? res.state : null });
      const access = await resolveAccess(uid);
      const c = (await client.query(USAGE_SQL, [uid])).rows[0];
      const used = c.a + c.t + c.p + (c.n - 1) - c.copies;
      if (access && access.maxBeats !== null && access.maxBeats !== undefined && used >= access.maxBeats + quotaExtra(intent)) {
        throw new CatalogQueryError('QUOTA_EXCEEDED', 409, 'library quota no longer admits this import', { used, max: access.maxBeats });
      }
    }
    // Barrera de mensajes (0092): los mensajes que se instalan y los vigentes del beat (que pasan al historial) se bloquean juntos, en
    // orden de chat y mensaje, antes de escribir; los triggers rechazan (BGN04) lo que esté en borrado y la instalación entera se deshace.
    if (catalogConfig?.historyEnabled === true) {
      await client.query(
        `SELECT catalog_lock_message(chat_id, message_id)
          FROM ( SELECT chat_id, provider_message_id AS message_id FROM catalog_operation_parts
            WHERE user_id = $1 AND operation_id = $2
            UNION SELECT m.chat_id, m.message_id FROM catalog_current_files f
            JOIN catalog_part_locations l USING (user_id, generation_id, file_id)
            JOIN catalog_media_objects m USING (user_id, object_id)
            WHERE f.user_id = $1 AND f.generation_id = $3 AND f.beat_id = $4 ) messages
          ORDER BY chat_id, message_id`,
        [uid, operationId, gen, o.beat_id],
      );
    }
    let beatVersion;
    let facetsBefore = [];
    let tagsChanged = false;
    let metadata = intent.metadata;
    let artworkUnlinked = null;
    if (o.kind === 'IMPORT') {
      // carrera entre importaciones simultáneas: la segunda en confirmar recibe NAME_TAKEN
      await assertNameFree(client, uid, gen, intent.metadata.name);
      const doc = nativeBeatDocument(o.beat_id, intent.metadata);
      const rows = beatRowsFromDoc(doc);
      await insertBeatDoc(client, [uid, gen, o.beat_id], rows, {
        manualRank: await prependRank(client, uid, gen),
        hasArtwork: parts.some((x) => x.slot_key === 'ARTWORK'),
      });
      beatVersion = '1';
    } else {
      const b = (
        await client.query(
          `SELECT state, version::text AS version FROM catalog_beats
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 FOR UPDATE`,
          [uid, gen, o.beat_id],
        )
      ).rows[0];
      if (!b || b.state !== 'ACTIVE')
        throw new CatalogQueryError('BEAT_NOT_ACTIVE', 409, 'beat is no longer ACTIVE', { state: b ? b.state : null });
      if (b.version !== o.expected_version) {
        // Conflicto: la versión ganadora no se sobrescribe; los objetos nuevos quedan sin vincular para resolución/cleanup.
        await client.query(
          `UPDATE catalog_transfer_operations
            SET status = 'CONFLICT', last_error = 'VERSION_CONFLICT'
            WHERE user_id = $1 AND operation_id = $2`,
          [uid, operationId],
        );
        throw Object.assign(
          new CatalogQueryError('VERSION_CONFLICT', 409, 'beat version changed since the operation was created', {
            current_version: b.version,
            expected_version: o.expected_version,
          }),
          { commit: true },
        );
      }
      if (typeof intent.metadata?.name === 'string')
        await assertNameFree(client, uid, gen, intent.metadata.name, o.beat_id, { revealOwner: !o.delegated });
      // `metadata.artwork: null` retira la portada vigente en esta misma versión (como el PATCH: sale del slot, queda RETIRED y su
      // recorte se borra); el resto de los metadatos se aplica igual.
      if (metadata && 'artwork' in metadata) {
        const { artwork: _removed, ...rest } = metadata;
        artworkUnlinked =
          (
            await client.query(
              `SELECT file_id FROM catalog_current_files
                WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'`,
              [uid, gen, o.beat_id],
            )
          ).rows[0]?.file_id ?? null;
        metadata = artworkUnlinked ? { ...rest, crop: null } : Object.keys(rest).length ? rest : null;
      }
      const row =
        metadata || catalogConfig?.historyEnabled
          ? (
              await client.query(`SELECT legacy_json FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3`, [
                uid,
                gen,
                o.beat_id,
              ])
            ).rows[0]
          : null;
      const before = row && JSON.parse(row.legacy_json);
      if (catalogConfig?.historyEnabled === true) {
        const after = applyPatchToDoc(before, metadata || {}, { replace: true });
        const entry = history.change({ ...row, beat_id: o.beat_id, version: b.version }, after, [
          ...parts.map((p) => p.slot_key),
          ...(artworkUnlinked ? ['ARTWORK'] : []),
        ]);
        await history.archiveCurrentInTx(client, { uid, gen, changes: [entry], action: 'REPLACE', operationId, actor: actorId });
      }
      if (artworkUnlinked) {
        await client.query(
          `UPDATE catalog_file_versions
            SET status = 'RETIRED', retained_until = now() + interval '35 days'
            WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`,
          [uid, gen, artworkUnlinked],
        );
        await client.query(
          "DELETE FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = 'ARTWORK'",
          [uid, gen, o.beat_id],
        );
      }
      if (metadata) {
        facetsBefore = await replaceBeatMetadata(client, uid, gen, o.beat_id, before, metadata);
        tagsChanged = true;
      }
      beatVersion = (
        await client.query(
          `UPDATE catalog_beats
            SET version = version + 1, updated_at = now(), has_artwork = ${artworkUnlinked ? '$4' : 'has_artwork OR $4'}
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 RETURNING version::text AS v`,
          [uid, gen, o.beat_id, parts.some((x) => x.slot_key === 'ARTWORK')],
        )
      ).rows[0].v;
    }
    // Instalación de vínculos: objetos verificados (PRESENT solo tras verificación del proveedor), partes, ubicaciones KNOWN, versiones
    // VERIFIED, slots actuales; anteriores RETIRED.
    const bySlot = new Map();
    for (const p of parts) {
      if (!bySlot.has(p.slot_key)) bySlot.set(p.slot_key, []);
      bySlot.get(p.slot_key).push(p);
    }
    const installed = [];
    for (const [slotKey, slotParts] of bySlot) {
      const first = slotParts.find((x) => x.part_index === 0) || slotParts[0];
      const fileId = fileIdOf(operationId, slotKey);
      const total = slotParts.reduce((n, x) => n + Number(x.verified_size), 0);
      await client.query(
        `INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime,
          size_bytes, declared_sha256, verified_sha256, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10,$11,'VERIFIED')
          ON CONFLICT (user_id, generation_id, file_id) DO UPDATE SET status = 'VERIFIED', size_bytes = EXCLUDED.size_bytes,
            verified_sha256 = EXCLUDED.verified_sha256`,
        [
          uid,
          gen,
          fileId,
          o.beat_id,
          first.role,
          legacyPathOf(slotKey),
          first.filename,
          first.mime,
          total,
          first.declared_sha256,
          slotParts.length === 1 ? first.verified_sha256 : null,
        ],
      );
      for (const p of slotParts) {
        const objectId = `tg:${p.chat_id}:${p.provider_message_id}`;
        // sender numérico del proveedor (recibo) — la identidad del bot de transporte no es un id de Telegram.
        const providerSender = (() => {
          try {
            const r = JSON.parse(p.receipt_json || '{}');
            return r && r.senderId != null && /^-?[0-9]{1,20}$/.test(String(r.senderId)) ? String(r.senderId) : null;
          } catch {
            return null;
          }
        })();
        await client.query(
          `INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id,
            verified_at, status)
            VALUES ($1, $2, 'telegram', $3, $4::bigint, $5, $6, now(), 'PRESENT')
            ON CONFLICT (user_id, object_id) DO UPDATE SET status = 'PRESENT',
              verified_at = now()${catalogConfig?.historyEnabled ? " WHERE catalog_media_objects.status NOT IN ('DELETING','DELETED')" : ''}`,
          [uid, objectId, p.chat_id, p.provider_message_id, p.provider_document_id, providerSender],
        );
        await client.query(
          `INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, plain_size, declared_sha256,
            verified_sha256)
            VALUES ($1,$2,$3,$4,$5::bigint,$6::bigint,$7,$8)
            ON CONFLICT DO NOTHING`,
          [uid, gen, fileId, p.part_index, p.verified_size, p.plain_size, p.declared_sha256, p.verified_sha256],
        );
        await client.query(
          `INSERT INTO catalog_part_locations(user_id, generation_id, file_id, part_index, location, reference_class, object_id,
            provider, locator, verification_level, checksum_sha256, verified_at)
            VALUES ($1,$2,$3,$4,'PRIMARY','KNOWN',$5,'telegram',$6,'PROVIDER',$7,now())
            ON CONFLICT DO NOTHING`,
          [uid, gen, fileId, p.part_index, objectId, `direct:${p.provider_message_id}`, p.verified_sha256],
        );
      }
      const prev = (
        await client.query(
          'SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = $4',
          [uid, gen, o.beat_id, slotKey],
        )
      ).rows[0];
      if (prev && prev.file_id !== fileId) {
        await client.query(
          `UPDATE catalog_file_versions
            SET status = 'RETIRED', retained_until = now() + interval '35 days'
            WHERE user_id = $1 AND generation_id = $2 AND file_id = $3`,
          [uid, gen, prev.file_id],
        );
        await client.query(
          `UPDATE catalog_current_files SET file_id = $5
            WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3 AND slot_key = $4`,
          [uid, gen, o.beat_id, slotKey, fileId],
        );
      } else if (!prev) {
        await client.query(
          'INSERT INTO catalog_current_files(user_id, generation_id, beat_id, slot_key, file_id) VALUES ($1,$2,$3,$4,$5)',
          [uid, gen, o.beat_id, slotKey, fileId],
        );
      }
      installed.push({ slotKey, fileId, retired: prev && prev.file_id !== fileId ? prev.file_id : null });
    }
    // Cada archivo instalado recibe la clave preparada con la operación; los cajones cuentan sus objetos y bytes guardados (cifrados).
    await fileKeysMod.installKeysAtCommit(client, {
      userId: uid,
      operationId,
      generationId: gen,
      files: installed.map((i) => ({ slotKey: i.slotKey, fileId: i.fileId, beatId: o.beat_id })),
    });
    const stored = new Map();
    for (const p of parts) {
      const s = stored.get(p.chat_id) || { chatId: p.chat_id, objects: 0, bytes: 0 };
      s.objects++;
      s.bytes += Number(p.verified_size);
      stored.set(p.chat_id, s);
    }
    await requireDrawers().recordStored(client, [...stored.values()]);
    // Contadores, reserva consumida una vez, revisión, evento y resultado en la misma transacción.
    const { revision } = await publish({ counters: o.kind === 'IMPORT' ? { active: 1, pending: -1 } : { active: 0, pending: 0 } });
    if (o.kind === 'IMPORT')
      await client.query(
        "UPDATE catalog_reservations SET state = 'CONSUMED', resolved_at = now() WHERE user_id = $1 AND operation_id = $2",
        [uid, operationId],
      );
    // Subir un beat puede cumplir metas de la foto de perfil de quien lo subió (el colaborador, si es delegada): las que ya
    // cumple se regalan en esta misma transacción (look_reach_due, la misma regla que /me). Idempotente; sin metas no hace nada.
    if (o.kind === 'IMPORT') await client.query('SELECT look_reach_due($1)', [o.delegated && actorId ? actorId : uid]);
    const {
      eventSeqs: [eventSeq],
    } = await publish({
      events: [
        {
          kind: 'BEAT_PATCHED',
          beatId: o.beat_id,
          version: beatVersion,
          operationId,
          payload: { kind: o.kind, slots: installed.map((i) => i.slotKey), ...(artworkUnlinked ? { artworkUnlinked } : {}) },
        },
      ],
    });
    if (o.kind === 'IMPORT' || (o.kind === 'REPLACE' && tagsChanged)) {
      // Grupos del beat (IMPORT: nuevo; REPLACE: reescritos) y facetas por delta en la misma transacción, bajo el lock de
      // biblioteca tomado por requireLibraryForMutation (ver facets.js). Sin recuento completo del grupo.
      await refreshBeatTagFacets(client, uid, gen, [o.beat_id], facetsBefore, revision);
    }
    const result = { beatId: o.beat_id, version: beatVersion, revision, installed, eventSeq };
    await client.query(
      `UPDATE catalog_transfer_operations
        SET status = 'COMMITTED', result_json = $3, completed_at = now()
        WHERE user_id = $1 AND operation_id = $2`,
      [uid, operationId, canonicalJson(result)],
    );
    return { status: 200, operation: await opDto(client, uid, operationId, { replay: false }) };
  }

  return { commitOperation, install };
}

module.exports = { createTransferInstall };
