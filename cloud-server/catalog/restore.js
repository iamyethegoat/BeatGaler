'use strict';
// Una base del catálogo restaurada con `pg_restore` (scripts/backup/pg-restore.sh): qué se exige antes de volver a abrirla. Sin AWS ni
// Telegram real: el journal externo de borrados, el gateway y el lector de bytes se inyectan. Los bytes no están en la copia SQL.
//   adoptRestoredDatabase  postura HELD: restore_hold y época+1 en TODAS las bibliotecas, capacidades/concesiones revocadas, arriendos
//                          soltados y una corrida HELD que impide a los workers reclamar jobs hasta reconciliar (operations.claimJobs).
//   reconcileRestore       journal externo posterior a la copia contra SQL y proveedor: nunca marca presente por restaurar una fila.
//   verifyBytes            hash de bytes de cada parte con un LECTOR de operador (operator/telegram-file-io): herramienta local,
//                          independiente del Cloud, que no descarga archivos (scripts/backup/verify-bytes.cjs).
//   releaseRestoreHold     solo con la corrida RECONCILED (delega en purge.releaseRestoreHold, que además exige cleanup aprobado).
const crypto = require('crypto');
const { CatalogQueryError } = require('./cursor');
const { ID_RE, partJobId } = require('./contract');
const { enqueue } = require('./queue');
const { PART_MAY_HAVE_SENT_SQL } = require('./transfer-rows'); // la misma condición de «pudo enviarse» que el cancel

const HISTORY_BATCH = 1000;
const BLOCKING = Object.freeze(['UNRECOVERABLE', 'PROVIDER_UNREACHABLE', 'BYTES_MISMATCH', 'BYTES_MISSING']);

class RestoreError extends CatalogQueryError {
  constructor(code, message, detail = {}) {
    super(code, 409, message, detail);
    this.name = 'RestoreError';
  }
}

function createCatalogRestore({ pool, fileKeys = null, log = () => {} } = {}) {
  if (!pool) throw new Error('createCatalogRestore requires a pool');

  // Época+1 y restore_hold en TODAS las bibliotecas, capacidades/concesiones revocadas, leases soltados y corrida HELD: nadie reclama
  // jobs ni sirve medios hasta reconciliar contra el journal externo y el proveedor. Sin esto, una base restaurada sería utilizable
  // con permisos y datos anteriores a la copia.
  async function applyRestorePosture(q, { restoreId, backupId, manifestSha256, takenAt }) {
    // Un permiso pudo retirarse después de la copia: se cierran todos, con sus puertas.
    await q("UPDATE catalog_cowork SET state='CLOSED',reason='RESTORE',closed_at=now(),version=version+1 WHERE state<>'CLOSED'");
    await q("UPDATE access_doors SET state='REVOKED',revoked_at=now(),version=version+1 WHERE kind='COWORK' AND state='ACTIVE'");
    // Una operación delegada en vuelo ya no tiene permiso que la respalde; se cierra como un permiso retirado (FAILED, COWORK_CLOSED)
    // en vez de esperar a que alguien la toque: nadie la instala y no bloquea la purga. Lo que pudo enviarse va a reconciliación (nunca se
    // reenvía). El trigger de 0091 exige la marca de la operación en cada fila; se pone y se quita operación a operación.
    const delegated = (
      await q(`SELECT o.user_id, o.operation_id FROM catalog_transfer_operations o
        JOIN catalog_cowork_operations c USING (user_id, operation_id)
        WHERE o.status NOT IN ('COMMITTED', 'CANCELED', 'FAILED') ORDER BY o.user_id, o.operation_id`)
    ).rows;
    for (const { user_id: uid, operation_id: operationId } of delegated) {
      await q("SELECT set_config('beatgaler.cowork_operation', $1, true)", [operationId]);
      await q(
        `UPDATE catalog_transfer_operations SET status = 'FAILED', completed_at = now(), last_error = 'COWORK_CLOSED'
          WHERE user_id = $1 AND operation_id = $2`,
        [uid, operationId],
      );
      const sent = (
        await q(
          `SELECT p.part_key FROM catalog_operation_parts p WHERE p.user_id = $1 AND p.operation_id = $2
            AND p.dispatch_state = 'DISPATCHED' AND ${PART_MAY_HAVE_SENT_SQL} ORDER BY p.part_key`,
          [uid, operationId],
        )
      ).rows;
      for (const { part_key: partKey } of sent) {
        await enqueue({ query: q }, uid, {
          jobId: partJobId('reconcile', operationId, partKey),
          kind: 'TRANSFER_RECONCILE',
          operationId,
          payload: { partKey },
        });
      }
    }
    if (delegated.length) await q("SELECT set_config('beatgaler.cowork_operation', '', true)");
    const bumped = (
      await q(`UPDATE catalog_libraries
        SET restore_hold = true, authority_epoch = authority_epoch + 1, updated_at = now()`)
    ).rowCount;
    await q(
      `UPDATE catalog_transfer_capabilities
        SET status = 'REVOKED', resolved_at = now(), last_error = 'RESTORE'
        WHERE status = 'ISSUED'`,
    );
    // Un ticket de envío directo en curso al tomar el backup (REDEEMED) tiene efecto desconocido: queda INCIERTO (nunca se reenvía).
    // (REVOKED no es un estado válido para una fila ya redimida: el CHECK de 0031 lo rechazaba y abortaba el restore.)
    await q(
      `UPDATE catalog_transfer_capabilities
        SET status = 'CONSUMED', outcome = 'UNCERTAIN', resolved_at = now(), last_error = 'RESTORE'
        WHERE status = 'REDEEMED'`,
    );
    await q("UPDATE catalog_media_grants SET status = 'REVOKED' WHERE status = 'ACTIVE'");
    await q(
      `UPDATE catalog_jobs
        SET state = 'QUEUED', lease_owner = NULL, lease_until = NULL, next_attempt_at = now()
        WHERE state = 'LEASED'`,
    );
    // Ninguna sesión Direct de antes del backup sigue viva; el intervalo de atribución (created_at → expires_at) no cambia.
    await q("UPDATE direct_session_leases SET status = 'EXPIRED' WHERE status IN ('RESERVED', 'ACTIVE')");
    await q(
      `INSERT INTO catalog_restore_runs(restore_id, backup_id, manifest_sha256, source_taken_at, status, libraries_epoch_bumped)
        VALUES ($1, $2, $3, $4, 'HELD', $5)`,
      [restoreId, backupId, manifestSha256, takenAt, bumped],
    );
    return bumped;
  }
  // Se «adopta» ANTES de abrirla al tráfico: exige la activación nativa (STOP-DATA si la copia es anterior), aplica la postura HELD y
  // ANALYZE. Idempotente: si ya hay una corrida abierta de esa copia devuelve ALREADY_ADOPTED sin subir otra época.
  async function adoptRestoredDatabase({ backupId, manifestSha256, takenAt, restoreId = `rs-${crypto.randomUUID()}` } = {}) {
    if (!ID_RE.test(String(backupId || ''))) throw new RestoreError('BACKUP_ID_INVALID', 'invalid backup id');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const q = (t, p) => client.query(t, p);
      if (!(await q('SELECT 1 FROM catalog_native_activation LIMIT 1')).rows.length)
        throw new RestoreError('RESTORE_BEFORE_ACTIVATION', 'STOP-DATA: the restored database has no native activation record', {
          stop: 'STOP-DATA',
        });
      const dup = (
        await q(
          `SELECT 1
            FROM catalog_restore_runs
            WHERE restore_id = $1 OR (backup_id = $2 AND status <> 'RECONCILED')`,
          [restoreId, backupId],
        )
      ).rows.length; // una segunda adopción del mismo backup no vuelve a subir la época
      if (dup) {
        await client.query('ROLLBACK');
        return { restoreId, status: 'ALREADY_ADOPTED' };
      }
      const bumped = await applyRestorePosture(q, {
        restoreId,
        backupId,
        manifestSha256: manifestSha256 || '',
        takenAt: takenAt || new Date().toISOString(),
      });
      await q('COMMIT');
      // Sin estadísticas PostgreSQL elige planes cuadráticos para búsquedas de 1-2 caracteres; no revierte lo ya confirmado.
      try {
        await client.query('ANALYZE');
      } catch (error) {
        log('catalog-restore-analyze-failed', { code: error && error.code });
      }
      return { restoreId, status: 'HELD', librariesEpochBumped: bumped };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  // ---------- bytes ----------
  async function hashPart(reader, loc) {
    const h = crypto.createHash('sha256');
    let size = 0;
    const it = await reader.downloadPart({ chatId: loc.chat_id, messageId: loc.message_id });
    for await (const c of it) {
      h.update(c);
      size += c.length;
    }
    return { size, sha256: h.digest('hex') };
  }
  async function addFinding(q, restoreId, userId, objectId, kind, detail = null) {
    await q(
      `INSERT INTO catalog_restore_findings(restore_id, user_id, object_id, kind, detail)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (restore_id, user_id, object_id) DO UPDATE SET kind = EXCLUDED.kind, detail = EXCLUDED.detail
        WHERE catalog_restore_findings.kind <> ALL($6::text[]) OR EXCLUDED.kind = ANY($6::text[])
          AND catalog_restore_findings.kind IN ('BYTES_MISSING', 'BYTES_MISMATCH')`,
      [restoreId, userId, objectId, kind, detail && String(detail).slice(0, 900), ['UNRECOVERABLE', 'PROVIDER_UNREACHABLE']],
    );
  }
  // Verifica por hash los bytes de cada parte PRIMARY conocida cuyo objeto SQL siga PRESENT. Un faltante o discrepancia es un hallazgo bloqueante.
  async function verifyBytes({ reader, restoreId = null, userId = null } = {}) {
    if (!reader || typeof reader.downloadPart !== 'function')
      throw new RestoreError('BYTES_READER_REQUIRED', 'an operator byte reader with downloadPart is required to verify bytes');
    const parts = (
      await pool.query(
        `SELECT l.user_id, l.file_id, l.part_index, l.object_id, o.chat_id, o.message_id::text AS message_id,
          coalesce(p.verified_sha256, p.declared_sha256) AS want_sha, p.size_bytes::text AS want_size
          FROM catalog_part_locations l
          JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id AND o.status = 'PRESENT'
          JOIN catalog_file_parts p ON p.user_id = l.user_id AND p.generation_id = l.generation_id AND p.file_id = l.file_id
            AND p.part_index = l.part_index
          JOIN catalog_file_versions v ON v.user_id = l.user_id AND v.generation_id = l.generation_id AND v.file_id = l.file_id
          JOIN catalog_libraries lib ON lib.user_id = l.user_id
          WHERE ((lib.active_generation_id=l.generation_id AND v.status='VERIFIED')
            OR catalog_has_history_ref(l.user_id,l.generation_id,l.file_id))
            AND l.location = 'PRIMARY' AND l.reference_class = 'KNOWN' AND ($1::text IS NULL OR l.user_id = $1)
          ORDER BY l.user_id, l.file_id, l.part_index`,
        [userId],
      )
    ).rows;
    const report = { checked: 0, ok: 0, mismatches: [], missing: [] };
    for (const p of parts) {
      report.checked++;
      const ref = { userId: p.user_id, fileId: p.file_id, partIndex: p.part_index, objectId: p.object_id };
      try {
        const got = await hashPart(reader, p);
        if (!p.want_sha || got.sha256 !== p.want_sha || (p.want_size != null && String(got.size) !== p.want_size)) {
          report.mismatches.push({ ...ref, expected: p.want_sha, actual: got.sha256 });
          if (restoreId)
            await addFinding(
              (t, a) => pool.query(t, a),
              restoreId,
              p.user_id,
              p.object_id,
              'BYTES_MISMATCH',
              `${p.file_id}#${p.part_index}`,
            );
        } else report.ok++;
      } catch (error) {
        if (error && (error.code === 'PROVIDER_MESSAGE_NOT_FOUND' || error.status === 404)) {
          report.missing.push(ref);
          if (restoreId)
            await addFinding(
              (t, a) => pool.query(t, a),
              restoreId,
              p.user_id,
              p.object_id,
              'BYTES_MISSING',
              `${p.file_id}#${p.part_index}`,
            );
        } else throw error; // proveedor inaccesible: no se concluye nada (no es "ausente")
      }
    }
    return report;
  }

  // ---------- reconciliación del journal externo ----------
  async function reconcileJournal({ restoreId, journal, gateway, reader = null, recoverBytes = null } = {}) {
    if (!journal || typeof journal.list !== 'function')
      throw new RestoreError('JOURNAL_UNAVAILABLE', 'the external deletion journal is required to reconcile a restore');
    const run = (await pool.query('SELECT status FROM catalog_restore_runs WHERE restore_id = $1', [restoreId])).rows[0];
    if (!run) throw new RestoreError('RESTORE_RUN_UNKNOWN', 'unknown restore run', { restoreId });
    const q = (t, a) => pool.query(t, a);
    const out = { entries: 0, byKind: {} };
    // el journal es la fuente por objeto: su dictamen reemplaza hallazgos previos de la misma corrida (p. ej. UNRECOVERABLE → BYTES_RESTORED)
    const note = async (uid, oid, kind, detail) => {
      out.byKind[kind] = (out.byKind[kind] || 0) + 1;
      await q('DELETE FROM catalog_restore_findings WHERE restore_id = $1 AND user_id = $2 AND object_id = $3', [restoreId, uid, oid]);
      await addFinding(q, restoreId, uid, oid, kind, detail);
    };
    const users = (await q('SELECT user_id FROM catalog_libraries ORDER BY user_id')).rows.map((r) => r.user_id);
    for (const uid of users) {
      for (const e of await journal.list(uid)) {
        out.entries++;
        const obj = (
          await q(
            `SELECT object_id, chat_id, message_id::text AS message_id, status
              FROM catalog_media_objects
              WHERE user_id = $1 AND object_id = $2`,
            [uid, e.objectId],
          )
        ).rows[0];
        if (!obj) {
          await note(uid, e.objectId, 'JOURNAL_NOT_IN_SQL', 'journal entry has no SQL object (created and deleted after the backup)');
          continue;
        }
        if (obj.status === 'DELETED') continue;
        let probe;
        try {
          probe = await gateway.probeAbsence({ chatId: obj.chat_id, messageId: obj.message_id });
        } catch (error) {
          await note(uid, e.objectId, 'PROVIDER_UNREACHABLE', error && error.code);
          continue;
        }
        if (!probe.absent) {
          await note(uid, e.objectId, 'PRESENT_CONFIRMED', 'journal says deleted but the provider still holds the message');
          continue;
        }
        const historical = await q(
          `SELECT FROM catalog_media_objects o JOIN catalog_part_locations l USING(user_id,object_id)
            JOIN catalog_history_files h USING(user_id,generation_id,file_id)
            WHERE o.chat_id=$1 AND o.message_id=$2 LIMIT 1`,
          [obj.chat_id, obj.message_id],
        );
        if (historical.rows.length) {
          await note(uid, e.objectId, 'UNRECOVERABLE', 'missing immutable historical message');
          continue;
        }
        const live = (
          await q(
            `SELECT coalesce(bool_or(b.state = 'ACTIVE'), false) AS live FROM catalog_part_locations l
              JOIN catalog_file_versions v ON v.user_id = l.user_id AND v.generation_id = l.generation_id AND v.file_id = l.file_id
              JOIN catalog_beats b ON b.user_id = v.user_id AND b.generation_id = v.generation_id AND b.beat_id = v.beat_id
              WHERE l.user_id = $1 AND l.object_id = $2`,
            [uid, e.objectId],
          )
        ).rows[0].live;
        if (!live) {
          // solo lo referencia papelera/purgado (o nada): el borrado post-backup fue una acción real del usuario
          await q("UPDATE catalog_media_objects SET status = 'DELETED' WHERE user_id = $1 AND object_id = $2", [uid, e.objectId]);
          await note(uid, e.objectId, 'DELETED_CONFIRMED', 'absence proven by the provider and journal entry present');
          continue;
        }
        // referencia viva a bytes eliminados: recuperar de una copia verificada o declararlo irrecuperable (no se marca presente por la fila)
        let restored = false;
        if (typeof recoverBytes === 'function') {
          const src = (
            await q(
              `SELECT l.file_id, l.part_index, coalesce(p.verified_sha256, p.declared_sha256) AS want
                FROM catalog_part_locations l
                JOIN catalog_file_parts p ON p.user_id = l.user_id AND p.generation_id = l.generation_id
                  AND p.file_id = l.file_id AND p.part_index = l.part_index
                WHERE l.user_id = $1 AND l.object_id = $2 LIMIT 1`,
              [uid, e.objectId],
            )
          ).rows[0];
          const copy = await recoverBytes({
            userId: uid,
            objectId: e.objectId,
            fileId: src.file_id,
            partIndex: src.part_index,
            sha256: src.want,
            journalEntry: e,
          }).catch((err) => {
            log('recoverBytes failed', err && err.code, err && err.message);
            return null;
          });
          if (copy && copy.chatId && copy.messageId) {
            const got = await hashPart(reader, { chat_id: String(copy.chatId), message_id: String(copy.messageId) }).catch((err) => {
              log('copy download failed', err && err.code, err && err.message);
              return null;
            });
            if (got && got.sha256 === src.want) {
              await q(
                `UPDATE catalog_media_objects
                  SET chat_id = $3, message_id = $4, status = 'PRESENT', verified_at = now()
                  WHERE user_id = $1 AND object_id = $2`,
                [uid, e.objectId, String(copy.chatId), String(copy.messageId)],
              );
              restored = true;
            }
          }
        }
        if (restored) await note(uid, e.objectId, 'BYTES_RESTORED', 're-created from a copy whose hash was verified');
        else
          await note(
            uid,
            e.objectId,
            'UNRECOVERABLE',
            'live beat references deleted bytes and no verified copy exists: reactivation is blocked',
          );
      }
    }
    return out;
  }
  // Keep row locks bounded. Only the full reconciliation path supplies byte evidence.
  const verified = Symbol('verified');
  async function verifyHistory(evidence) {
    let after = [null, null, null];
    for (;;) {
      const { rows } = await pool.query(
        `WITH files AS (
            SELECT DISTINCT user_id,generation_id,file_id,beat_id FROM catalog_history_files
            WHERE $1::text IS NULL OR (user_id,generation_id,file_id)>($1,$2,$3)
            ORDER BY user_id,generation_id,file_id LIMIT $4
          )
          SELECT f.*,k.key_id,k.wrapped_key,k.kek_version,
            catalog_history_intact(f.user_id,f.generation_id,f.beat_id,f.file_id) AS intact
          FROM files f LEFT JOIN catalog_file_keys k USING(user_id,generation_id,beat_id,file_id)
          ORDER BY f.user_id,f.generation_id,f.file_id`,
        [...after, HISTORY_BATCH],
      );
      if (!rows.length) return null;
      if (evidence !== verified || !fileKeys) return 'HISTORY_VERIFICATION_REQUIRED';
      for (const f of rows) {
        if (!f.intact) return 'HISTORY_FILE_UNAVAILABLE';
        try {
          fileKeys.unwrapFileKey({ ownerId: f.user_id, keyId: f.key_id, wrappedKey: f.wrapped_key, kekVersion: f.kek_version }).fill(0);
        } catch {
          return 'HISTORY_FILE_UNAVAILABLE';
        }
      }
      const last = rows.at(-1);
      after = [last.user_id, last.generation_id, last.file_id];
    }
  }

  async function finalizeRestore({ restoreId } = {}, evidence) {
    const blocking = (
      await pool.query(
        `SELECT user_id, object_id, kind FROM catalog_restore_findings
          WHERE restore_id = $1 AND kind = ANY($2::text[]) ORDER BY user_id, object_id`,
        [restoreId, BLOCKING],
      )
    ).rows;
    const historyProblem = await verifyHistory(evidence);
    if (historyProblem) blocking.push({ kind: historyProblem });
    const claims = await pool.query(`SELECT user_id,object_id FROM catalog_media_objects WHERE status='DELETING' LIMIT 1`);
    if (claims.rows.length) blocking.push({ ...claims.rows[0], kind: 'MESSAGE_DELETING' });
    if (blocking.length) {
      await pool.query("UPDATE catalog_restore_runs SET status = 'BLOCKED' WHERE restore_id = $1 AND status <> 'RECONCILED'", [restoreId]);
      return { restoreId, status: 'BLOCKED', blocking };
    }
    await pool.query("UPDATE catalog_restore_runs SET status = 'RECONCILED', reconciled_at = now() WHERE restore_id = $1", [restoreId]);
    return { restoreId, status: 'RECONCILED', blocking: [] };
  }
  // Reconcilia journal → verifica bytes → dictamina. Re-ejecutable: un BLOCKED vuelve a evaluarse (los hallazgos se reemplazan por objeto).
  // `gateway`: metadatos del proveedor (probar ausencia). `reader`: lector de bytes del operador (solo para verifyBytes y copias recuperadas).
  async function reconcileRestore({ restoreId, journal, gateway, reader = null, recoverBytes = null, checkBytes = true } = {}) {
    await pool.query(
      `DELETE FROM catalog_restore_findings
        WHERE restore_id = $1 AND kind IN ('PROVIDER_UNREACHABLE', 'BYTES_MISSING', 'BYTES_MISMATCH')`,
      [restoreId],
    );
    const j = await reconcileJournal({ restoreId, journal, gateway, reader, recoverBytes });
    const b = checkBytes ? await verifyBytes({ reader, restoreId }) : null;
    return { journal: j, bytes: b, ...(await finalizeRestore({ restoreId }, b && verified)) };
  }

  async function openRuns() {
    return (await pool.query("SELECT restore_id, status FROM catalog_restore_runs WHERE status <> 'RECONCILED' ORDER BY restored_at")).rows;
  }
  async function releaseRestoreHold({ purge, ...args } = {}) {
    const open = await openRuns();
    if (open.length)
      throw new RestoreError(
        'RESTORE_NOT_RECONCILED',
        'restore_hold stays: the restore run has not been reconciled without blocking findings',
        { runs: open },
      );
    return purge.releaseRestoreHold(args);
  }

  return Object.freeze({ adoptRestoredDatabase, verifyBytes, finalizeRestore, reconcileRestore, openRuns, releaseRestoreHold });
}

module.exports = { createCatalogRestore };
