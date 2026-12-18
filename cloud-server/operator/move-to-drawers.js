'use strict';
// Ola 2 · T1 — traslado de una sola vez a los cajones (DISENO-OLA2, contrato §2.11). Herramienta temporal: se borra en el PR de M5. Proceso
// aparte, nunca dentro del servicio Cloud.
//  - Pasa cada archivo vigente que sigue en claro en el grupo privado de su biblioteca a un cajón compartido, cifrado con BGE1 y clave nueva
//    (catalogFileCipher.ts, el mismo módulo que el navegador). Es la única vez que unos bytes pasan por el servidor (contrato §3): en memoria y
//    sin disco. MASTER descarga del grupo (es su admin) y publica en el cajón (es su dueño); como cuenta de usuario puede buscar en el historial
//    del cajón, así que un envío incierto se reconcilia y nunca se reenvía a ciegas (C7.8).
//  - Memoria: cada archivo se tiene entero, en claro y cifrado (cada parte se descarga en un búfer de su tamaño, sin copias intermedias): un
//    PROJECT de 1,9 GB pide unos 4 GB libres. Si el proceso cae por memoria, repetirlo retoma lo pendiente sin duplicar ni reenviar a ciegas.
//  - MASTER va con el cerrojo MASTER (master-storage.js): el monitor de cajones del Cloud salta sus pasadas mientras dura el traslado.
//  - Cada archivo es un REPLACE normal (operations.js): operación, partes (random_id, remitente MASTER, cajón) y clave preparada quedan en SQL
//    antes de cualquier envío, y el commit instala partes, objetos y clave. La versión vieja pasa a RETIRED; sus mensajes no se tocan.
//  - Al terminar una biblioteca, en una transacción corta y con la biblioteca bloqueada: chat CURRENT → RETIRED, época + 1 y los MAIN sin
//    clave → SUPERSEDED.
//  - Repetible: los archivos vigentes sin clave miden el avance; la operación abierta de un archivo se retoma, nunca se duplica.
//  - Simulación por defecto: cuenta, descarga y comprueba los bytes sin escribir nada. --apply pide escribir el objetivo. Nunca borra nada.
// Claves, sesión MASTER y bot_token nunca van a la salida, a los registros ni a los errores.
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogAuthorityError, createCatalogAuthority } = require('../catalog/authority');
const { createCatalogOperations } = require('../catalog/operations');
const { createFileKeys } = require('../catalog/file-keys');
const { getRuntimeEnv } = require('../runtime-env');
const { writeDrawerFor, recordStored } = require('../catalog/drawers');
const { sharedTx } = require('../catalog/library-tx');
const { loadAccessRow } = require('../catalog/media');
const { storedDocumentFor } = require('../catalog/transport-gateway');
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');

const HELP = `move-to-drawers — traslado de una sola vez de los archivos en claro a los cajones cifrados (Ola 2, T1)

Uso:
  node cloud-server/operator/move-to-drawers.js --database-url-env <NOMBRE> [--user <id>] [--rate <envíos/s>] [--apply [--confirm <objetivo>]]

--database-url-env lee la URL de PostgreSQL de la variable indicada. Sin --user recorre todas las bibliotecas. Sin --apply es un simulacro:
cuenta los archivos, descarga con MASTER los que hay que mover y comprueba su sha en claro contra PostgreSQL, sin escribir nada. Con --apply
hay que escribir el objetivo exacto (el id de usuario, o "all") en la terminal o indicarlo con --confirm.
Por archivo: descargar del grupo privado, comprobar el sha, clave nueva, REPLACE, enviar con MASTER al cajón, recibo, volver a descargar y
verificar, commit. Un envío incierto se busca en el cajón antes de cualquier reenvío. Al terminar una biblioteca, su chat CURRENT pasa a
RETIRED, sube su época y sus MAIN sin clave pasan a SUPERSEDED. Repetirla retoma lo pendiente sin duplicar. Nunca borra grupos ni mensajes.
  --rate   como mucho N envíos por segundo (por defecto 1).
Requisitos: subidas en pausa y worker del catálogo parado; sesión MASTER y anillo de claves del servidor en el entorno. No hace falta parar
el monitor de cajones del Cloud: la sesión MASTER lleva el cerrojo MASTER (master-storage.js), así que el monitor salta sus pasadas mientras
dura el traslado y, si el monitor u otra herramienta tiene MASTER, el traslado se para con MASTER_BUSY (repetirlo después);
src/features/library/catalog/catalogFileCipher.ts en su sitio respecto a cloud-server (Node ≥ 22.18).
Salida: JSON en stdout, por biblioteca: movidos, ya movidos, STOP-DATA, inciertos y bloqueados. Códigos: 0 todo movido, 2 uso,
3 queda algo pendiente o bloqueado (detalle en el informe o en stderr), 4 error inesperado.`;

const CIPHER_MODULE = path.resolve(__dirname, '..', '..', 'src', 'features', 'library', 'catalog', 'catalogFileCipher.ts');
const KEY_PREFIX = 't1-move:';
const MAX_SENDS_PER_PART = 2; // por ejecución; antes de cada reenvío MASTER busca la parte en el cajón
const RECONCILE_DELAY_MS = 5_000; // margen para que un envío con la respuesta perdida aparezca en la búsqueda
const MAX_FLOOD_WAIT_MS = 120_000; // una espera de flood mayor detiene la ejecución: se repite más tarde
const DEFAULT_RATE = 1;
const MAX_RATE = 10;
const FLAGS = new Set(['user', 'rate', 'apply', 'confirm', 'help']);
const NATIVE = Object.freeze({ nativeEnabled: true, accountDeletionRequested: false });
const OPEN_STATUSES = new Set(['PREPARED', 'TRANSFERRING', 'VERIFYING', 'READY', 'RECONCILE']);
// Sin MASTER (o con MASTER en manos de otro proceso), sin permiso en el cajón o sin cajones no se puede seguir con ningún archivo: la ejecución se detiene.
const FATAL_CODES = new Set(['CREDENTIAL_REVOKED', 'SEND_REJECTED_PERMANENT', 'DRAWERS_NOT_READY', 'MASTER_BUSY']);
// Motivos de loadAccessRow que son datos que no cuadran (STOP-DATA); los demás (papelera, purga, ya no vigente) son un cambio de estado.
const DATA_PROBLEMS = new Set(['FILE_NOT_VERIFIED', 'NO_PARTS', 'PART_OPAQUE', 'OBJECT_NOT_PRESENT', 'PART_SIZE_UNKNOWN']);

// Archivos vigentes: el slot actual de un beat ACTIVE o TRASH sin purga pendiente. Sin fila en catalog_file_keys sigue en claro.
const LIVE_FILES_SQL = `FROM catalog_current_files cf
  JOIN catalog_beats b ON b.user_id = cf.user_id AND b.generation_id = cf.generation_id AND b.beat_id = cf.beat_id
  WHERE cf.user_id = $1 AND cf.generation_id = $2 AND b.state IN ('ACTIVE', 'TRASH')
    AND NOT EXISTS (SELECT 1 FROM catalog_tombstones t WHERE t.user_id = b.user_id AND t.generation_id = b.generation_id AND t.beat_id = b.beat_id)`;
const KEYED_SQL = 'EXISTS (SELECT 1 FROM catalog_file_keys k WHERE k.user_id = cf.user_id AND k.generation_id = cf.generation_id AND k.file_id = cf.file_id)';
const FILES_SQL = `SELECT cf.beat_id, cf.slot_key, cf.file_id, b.state AS beat_state, ${KEYED_SQL} AS keyed,
    (SELECT fv.role FROM catalog_file_versions fv WHERE fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id) AS role
  ${LIVE_FILES_SQL} ORDER BY cf.beat_id, cf.slot_key`;
const UNKEYED_SQL = `SELECT count(*)::int AS n ${LIVE_FILES_SQL} AND NOT ${KEYED_SQL}`;
const LIBRARIES_SQL = `SELECT l.user_id, l.authority_era::text AS era, l.authority_epoch::text AS epoch, l.active_generation_id AS generation_id,
    (SELECT count(*) FROM catalog_library_chats c WHERE c.user_id = l.user_id AND c.state = 'CURRENT')::int AS current_chats,
    (SELECT count(*) FROM catalog_prefix_packs p WHERE p.user_id = l.user_id AND p.status = 'PUBLISHED' AND p.key_id IS NULL)::int AS keyless_mains
  FROM catalog_libraries l WHERE l.authority = 'POSTGRES' AND ($1::text IS NULL OR l.user_id = $1) ORDER BY l.user_id`;
const MOVES_SQL = `SELECT operation_id, idempotency_key, status FROM catalog_transfer_operations WHERE user_id = $1 AND idempotency_key LIKE '${KEY_PREFIX}%' ORDER BY created_at`;
const OP_PARTS_SQL = `SELECT part_key, part_index, filename, mime, declared_size::text AS declared_size, plain_size::text AS plain_size, declared_sha256, sender_id, chat_id,
    dispatch_state, provider_message_id::text AS message_id, provider_document_id AS document_id
  FROM catalog_operation_parts WHERE user_id = $1 AND operation_id = $2 ORDER BY part_index`;
const STAGED_KEY_SQL = 'SELECT key_id::text AS key_id, wrapped_key, kek_version, plain_sha256 FROM catalog_operation_keys WHERE user_id = $1 AND operation_id = $2';
const QUARANTINE_SQL = 'SELECT count(DISTINCT user_id)::int AS n FROM control_plane_flush_quarantine WHERE resolved_at IS NULL';

// Fin de un archivo sin moverlo: stopData (los datos no cuadran), uncertain (pudo enviarse; se reconcilia en la siguiente ejecución) o
// blocked (estado que impide moverlo ahora).
class FileOutcome extends Error { constructor(kind, reason) { super(reason); this.kind = kind; this.reason = reason; } }
const stopData = (reason) => new FileOutcome('stopData', reason);
const uncertain = (reason) => new FileOutcome('uncertain', reason);
const blocked = (reason) => new FileOutcome('blocked', reason);
const codeOf = (error) => (error && typeof error.code === 'string' ? error.code : 'UNEXPECTED');
const isFatal = (error) => FATAL_CODES.has(codeOf(error)) || (codeOf(error) === 'SEND_REJECTED' && error.retryAfterMs > MAX_FLOOD_WAIT_MS);
const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const usage = (message) => new NativeCliError('USAGE', 'USAGE', message);
const stop = (kind, code, message, detail = {}) => new NativeCliError(code, kind, message, detail);
// La idempotencia de cada intento: el mismo archivo vigente da el mismo prefijo; un intento terminado sin éxito deja paso al siguiente.
const fileTag = (f) => `${KEY_PREFIX}${sha256Hex(`${f.beat_id}|${f.slot_key}|${f.file_id}`).slice(0, 32)}:`;
const fileEntry = (f) => ({ beatId: f.beat_id, slotKey: f.slot_key, fileId: f.file_id });
// Lo que admite un REPLACE (operations.js, validateParts): los slots fijos con su mismo papel; FILES:n con un papel de subida.
const UPLOAD_ROLES = new Set(['MASTER', 'WAV', 'ARTWORK', 'PROJECT', 'SAMPLES', 'STEMS', 'LOOP']);
const replaceable = (f) => (/^FILES:[0-9]{1,6}$/.test(f.slot_key) ? UPLOAD_ROLES.has(f.role) : ['MASTER', 'ARTWORK', 'PROJECT'].includes(f.slot_key) && f.role === f.slot_key);
// Archivo vigente sin clave que T1 no puede mover (REPLACE solo toca beats ACTIVE): mientras quede, la biblioteca no se cierra.
const skipReason = (f) => (f.beat_state !== 'ACTIVE' ? 'BEAT_IN_TRASH' : replaceable(f) ? null : 'SLOT_NOT_REPLACEABLE');

const loadCatalogCipher = () => import(pathToFileURL(CIPHER_MODULE).href);

function createPacer({ now, sleep, spacingMs }) {
  let last = -Infinity;
  return async () => {
    const wait = last + spacingMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
  };
}

/**
 * `getMaster()` → { senderId, telegram }: MASTER (id numérico de Telegram y createOperatorTelegram sobre su sesión), abierto al primer uso.
 * `operations` y `fileKeys` solo hacen falta para aplicar.
 */
function createMover({ pool, authority, cipher, getMaster, operations = null, fileKeys = null, log, now, sleep, rate, reconcileDelayMs }) {
  const tx = (fn) => sharedTx(pool, 'move-to-drawers', fn);
  const pace = createPacer({ now, sleep, spacingMs: 1000 / rate });

  async function blockers() {
    const found = [];
    try { await authority.availability(); } catch (error) { found.push({ code: codeOf(error), reason: error.detail?.reason ?? null }); }
    const quarantined = (await tx((client) => client.query(QUARANTINE_SQL))).rows[0].n;
    // Una cuarentena de flush abierta bloquea activate, y rebind-chat ya no existe para resolverla (S7).
    if (quarantined) found.push({ code: 'FLUSH_QUARANTINE_OPEN', users: quarantined });
    try { await tx((client) => writeDrawerFor(client)); } catch (error) {
      if (codeOf(error) !== 'DRAWERS_NOT_READY') throw error;
      found.push({ code: 'DRAWERS_NOT_READY', reason: error.detail?.reason ?? null });
    }
    return found;
  }

  async function libraries(userId) {
    const libs = await tx(async (client) => {
      const rows = (await client.query(LIBRARIES_SQL, [userId])).rows;
      for (const lib of rows) {
        lib.files = (await client.query(FILES_SQL, [lib.user_id, lib.generation_id])).rows;
        lib.moves = (await client.query(MOVES_SQL, [lib.user_id])).rows;
      }
      return rows;
    });
    if (userId !== null && !libs.length) throw stop('STOP-DATA', 'LIBRARY_NOT_FOUND', 'the user has no PostgreSQL library', { user: userId });
    return libs;
  }
  const movesOf = (lib, f) => lib.moves.filter((m) => m.idempotency_key.startsWith(fileTag(f)));
  const opParts = async (lib, operationId) => (await tx((client) => client.query(OP_PARTS_SQL, [lib.user_id, operationId]))).rows;

  // Los bytes de un mensaje, escritos según llegan en un búfer del tamaño que guarda PostgreSQL (sin juntar trozos: un PROJECT grande no
  // ocupa el doble). Otro tamaño → null; el llamador lo trata como su discrepancia (STOP-DATA).
  async function download(telegram, chatId, messageId, size) {
    const out = Buffer.allocUnsafe(size);
    let at = 0;
    try {
      for await (const chunk of await telegram.downloadPart({ chatId, messageId: Number(messageId) })) {
        if (at + chunk.length > size) return null;
        out.set(chunk, at);
        at += chunk.length;
      }
    } catch (error) {
      if (isFatal(error)) throw error;
      throw codeOf(error) === 'PROVIDER_MESSAGE_NOT_FOUND' ? stopData('MESSAGE_NOT_FOUND') : blocked(codeOf(error));
    }
    return at === size ? out : null;
  }

  // Paso 1–2: las partes en claro del grupo privado, comprobadas contra el tamaño y el sha que guarda PostgreSQL (si no cuadran: STOP-DATA).
  async function readLegacy(lib, f) {
    const { row, version } = await tx(async (client) => ({
      row: await loadAccessRow(client, { ownerId: lib.user_id, beatId: f.beat_id, slotKey: f.slot_key }),
      version: (await client.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3', [lib.user_id, lib.generation_id, f.beat_id])).rows[0]?.v,
    }));
    if (!row || row.fileId !== f.file_id || row.key) throw blocked('FILE_CHANGED');
    if (row.problem.code === 'ACCESS_DENIED') throw (DATA_PROBLEMS.has(row.problem.reason) ? stopData : blocked)(row.problem.reason);
    const { telegram } = await getMaster();
    const parts = [];
    for (const p of row.parts) {
      if (!p.sha256) throw stopData('NO_PLAIN_SHA');
      const bytes = await download(telegram, p.chat_id, p.message_id, Number(p.size_bytes));
      if (!bytes) throw stopData('SIZE_MISMATCH');
      if (sha256Hex(bytes) !== p.sha256) throw stopData('SHA_MISMATCH');
      parts.push({ partIndex: p.part_index, bytes });
    }
    return { row, version, parts };
  }

  // BGE1 (contrato §2.3): cada parte con su índice y la clave del archivo. El sha en claro es el del contenido entero del slot.
  async function seal(key, keyId, parts) {
    const plain = crypto.createHash('sha256');
    const out = [];
    for (const p of parts) {
      plain.update(p.bytes);
      const bytes = await cipher.encryptPart(key, keyId, p.partIndex, p.bytes, p.bytes.length, 0);
      out.push({ partIndex: p.partIndex, plainSize: p.bytes.length, bytes, sha256: sha256Hex(bytes) });
    }
    return { plainSha256: plain.digest('hex'), parts: out };
  }
  const bytesIn = (sealed, partIndex) => sealed.parts.find((p) => p.partIndex === partIndex).bytes;

  // Pasos 3–4: clave nueva y REPLACE con la clave. La clave en crudo viaja solo a createOperation, que la envuelve; después se pone a cero.
  async function startMove(lib, f, attempt) {
    const legacy = await readLegacy(lib, f);
    const { keyId, raw } = cipher.generateFileKey();
    try {
      const key = await cipher.importFileKey(raw);
      const sealed = await seal(key, keyId, legacy.parts);
      const { row } = legacy;
      const op = await operations.createOperation({ userId: lib.user_id, era: lib.era, epoch: lib.epoch, idempotencyKey: `${fileTag(f)}${attempt}`, intent: {
        kind: 'REPLACE', beatId: f.beat_id, expectedVersion: legacy.version,
        parts: sealed.parts.map((p) => ({ partKey: `${f.slot_key}:${p.partIndex}`, slotKey: f.slot_key, role: row.role, partIndex: p.partIndex, plainSize: p.plainSize,
          size: p.bytes.length, sha256: p.sha256, filename: row.filename, mime: row.mime })),
        keys: [{ slotKey: f.slot_key, keyId, key: cipher.fileKeyToText(raw), plainSha256: sealed.plainSha256 }],
      } });
      return { operationId: op.operationId, key, keyId, plainSha256: sealed.plainSha256, bytesOf: async (i) => bytesIn(sealed, i) };
    } finally { raw.fill(0); }
  }

  // Una operación abierta de un intento anterior: la clave preparada se desenvuelve (fuera de toda transacción) y los bytes, solo si hay que
  // enviar, se vuelven a descargar, comprobar y cifrar con la misma clave (BGE1 es determinista: deliver compara el sha cifrado declarado).
  async function resumeMove(lib, f, move) {
    const staged = (await tx((client) => client.query(STAGED_KEY_SQL, [lib.user_id, move.operation_id]))).rows[0];
    if (!staged) throw stopData('NO_STAGED_KEY');
    const raw = fileKeys.unwrapFileKey({ keyId: staged.key_id, ownerId: lib.user_id, wrappedKey: staged.wrapped_key, kekVersion: staged.kek_version });
    let key;
    try { key = await cipher.importFileKey(raw); } finally { raw.fill(0); }
    let sealed = null;
    const bytesOf = async (i) => bytesIn(sealed ??= await seal(key, staged.key_id, (await readLegacy(lib, f)).parts), i);
    return { operationId: move.operation_id, key, keyId: staged.key_id, plainSha256: staged.plain_sha256, bytesOf };
  }

  // Pasos 5–7 para una parte, desde su estado en SQL hasta RECEIPT. Una parte que pudo enviarse (DISPATCHED) se busca en el cajón antes de
  // cualquier reenvío (C7.8); al cajón se busca sin remitente (una publicación de canal no trae from_id). Se reenvía con el mismo random_id:
  // si el primer envío llegó, Telegram lo rechaza como duplicado.
  async function deliver(lib, move, p) {
    if (p.dispatch_state === 'RECEIPT' || p.dispatch_state === 'VERIFIED') return;
    const { senderId, telegram } = await getMaster();
    const hdr = { userId: lib.user_id, era: lib.era, epoch: lib.epoch, operationId: move.operationId, partKey: p.part_key };
    const receipt = async (r) => {
      try {
        await operations.putReceipt({ ...hdr, receipt: { messageId: r.messageId, documentId: r.documentId, size: r.size ?? Number(p.declared_size), senderId, chatId: p.chat_id } });
      } catch (error) { if (isFatal(error)) throw error; throw uncertain(codeOf(error)); }
    };
    let state = p.dispatch_state; let sends = 0; let last = 'NOT_FOUND';
    for (;;) {
      if (state === 'DISPATCHED') {
        let found;
        try { found = await telegram.searchByRandomId({ chatId: p.chat_id, senderId, declaredSize: Number(p.declared_size), operationId: move.operationId, partKey: p.part_key }); } catch (error) {
          if (isFatal(error)) throw error;
          throw uncertain(codeOf(error));
        }
        if (found.length === 1) return receipt(found[0]);
        if (found.length > 1) throw uncertain('AMBIGUOUS');
        if (sends >= MAX_SENDS_PER_PART) throw uncertain(last);
      }
      const bytes = await move.bytesOf(p.part_index);
      if (bytes.length !== Number(p.declared_size) || sha256Hex(bytes) !== p.declared_sha256) throw stopData('CIPHER_MISMATCH');
      let randomId;
      try {
        if (p.sender_id !== senderId) p.sender_id = (await operations.bindSender({ ...hdr, senderId })).senderId;
        ({ randomId } = await operations.markDispatched(hdr));
      } catch (error) { if (isFatal(error)) throw error; throw (state === 'DISPATCHED' ? uncertain : blocked)(codeOf(error)); }
      state = 'DISPATCHED'; sends++;
      await pace();
      const { filename: fileName, mime } = storedDocumentFor({ operationId: move.operationId, partKey: p.part_key });
      try {
        return await receipt(await telegram.sendPart({ operationId: move.operationId, partKey: p.part_key, chatId: p.chat_id, randomId, file: new File([bytes], fileName), mimeType: mime, fileName }));
      } catch (error) {
        if (error instanceof FileOutcome || isFatal(error)) throw error;
        last = codeOf(error);
        log('part.send-failed', { userId: lib.user_id, operationId: move.operationId, partKey: p.part_key, code: last });
        await sleep(last === 'SEND_REJECTED' && error.retryAfterMs > 0 ? error.retryAfterMs : reconcileDelayMs);
      }
    }
  }

  // Pasos 8–10: cada parte se vuelve a descargar del cajón y se comprueba (marca, tamaño y sha cifrado) y, descifrada con la clave preparada, el
  // sha en claro del archivo entero; solo entonces se registran las verificaciones y se confirma.
  async function verifyAndCommit(lib, move) {
    const { senderId, telegram } = await getMaster();
    const parts = await opParts(lib, move.operationId);
    const plain = crypto.createHash('sha256');
    const seen = [];
    for (const p of parts) {
      let provider;
      try {
        provider = await telegram.verifyMessage({ chatId: p.chat_id, messageId: Number(p.message_id), senderId, documentId: p.document_id, operationId: move.operationId, partKey: p.part_key });
      } catch (error) {
        if (isFatal(error)) throw error;
        // El recibo apunta a un mensaje que no está o no es esa parte: no se arregla repitiendo.
        throw (codeOf(error).startsWith('PROVIDER_') ? stopData : uncertain)(codeOf(error));
      }
      const bytes = await download(telegram, p.chat_id, p.message_id, Number(p.declared_size));
      const sha = bytes && sha256Hex(bytes);
      if (!bytes || sha !== p.declared_sha256) throw stopData('DRAWER_BYTES_MISMATCH');
      const decryptor = new cipher.CipherStreamDecryptor(move.key, move.keyId, p.part_index, Number(p.plain_size));
      try {
        for (const piece of await decryptor.push(bytes)) plain.update(piece);
        decryptor.finish();
      } catch { throw stopData('DRAWER_DECRYPT_FAILED'); }
      seen.push({ p, size: bytes.length, sha, documentId: provider.documentId });
    }
    if (plain.digest('hex') !== move.plainSha256) throw stopData('PLAIN_MISMATCH');
    for (const { p, size, sha, documentId } of seen) {
      if (p.dispatch_state !== 'RECEIPT') continue;
      await operations.recordVerification({ userId: lib.user_id, operationId: move.operationId, partKey: p.part_key, evidence: { size, sha256: sha, documentId, provider: 'telegram', messageId: Number(p.message_id) } });
    }
    const done = await operations.commitOperation({ userId: lib.user_id, era: lib.era, epoch: lib.epoch, operationId: move.operationId });
    if (done.status !== 200) throw uncertain('NOT_READY');
  }

  async function moveFile(lib, f, rep) {
    const entry = fileEntry(f);
    const attempts = movesOf(lib, f);
    const open = attempts.find((m) => OPEN_STATUSES.has(m.status));
    try {
      const move = open ? await resumeMove(lib, f, open) : await startMove(lib, f, attempts.length + 1);
      entry.operationId = move.operationId;
      for (const p of await opParts(lib, move.operationId)) await deliver(lib, move, p);
      await verifyAndCommit(lib, move);
      rep.moved.push(entry);
      log('file.moved', { userId: lib.user_id, ...entry });
    } catch (error) {
      const outcome = error instanceof FileOutcome ? error : (isFatal(error) && entry.operationId ? uncertain : blocked)(codeOf(error));
      rep[outcome.kind].push({ ...entry, reason: outcome.reason });
      const unexpected = !(error instanceof FileOutcome) && !(error instanceof CatalogAuthorityError) && codeOf(error) === 'UNEXPECTED';
      log(`file.${outcome.kind}`, { userId: lib.user_id, ...entry, reason: outcome.reason, ...(unexpected ? { message: String(error && error.message).slice(0, 200) } : {}) });
      if (!(error instanceof FileOutcome) && isFatal(error)) throw error;
    }
  }

  // Cierre de la biblioteca, con su fila bloqueada como en cualquier mutación: si ya no queda ningún archivo vigente sin clave, su chat deja de
  // ser CURRENT (lo nuevo solo entra en cajones, BGN04), la época sube para cortar operaciones viejas en vuelo y los MAIN sin clave se retiran.
  async function closeLibrary(lib) {
    return tx(async (client) => {
      const l = (await client.query('SELECT authority, migration_state, active_generation_id FROM catalog_libraries WHERE user_id = $1 FOR UPDATE', [lib.user_id])).rows[0];
      if (!l || l.authority !== 'POSTGRES' || l.migration_state !== 'IDLE') return { state: 'OPEN', reason: 'LIBRARY_FROZEN' };
      const left = (await client.query(UNKEYED_SQL, [lib.user_id, l.active_generation_id])).rows[0].n;
      if (left) return { state: 'OPEN', reason: 'FILES_LEFT', left };
      const chats = await client.query("UPDATE catalog_library_chats SET state = 'RETIRED', retired_at = now() WHERE user_id = $1 AND state = 'CURRENT'", [lib.user_id]);
      const mains = await client.query("UPDATE catalog_prefix_packs SET status = 'SUPERSEDED', superseded_at = now() WHERE user_id = $1 AND status = 'PUBLISHED' AND key_id IS NULL", [lib.user_id]);
      const epoch = chats.rowCount
        ? (await client.query('UPDATE catalog_libraries SET authority_epoch = authority_epoch + 1, revision = revision + 1, updated_at = now() WHERE user_id = $1 RETURNING authority_epoch::text AS e', [lib.user_id])).rows[0].e
        : lib.epoch;
      return { state: chats.rowCount || mains.rowCount ? 'CLOSED' : 'ALREADY', retiredChats: chats.rowCount, supersededMains: mains.rowCount, epoch };
    });
  }

  const baseReport = (lib) => ({ userId: lib.user_id, alreadyMoved: lib.files.filter((f) => f.keyed).length, stopData: [], blocked: [] });

  // Simulacro (verifyBytes) o plan previo a la confirmación (solo SQL). No escribe nada.
  async function plan({ userId, verifyBytes }) {
    const found = await blockers();
    const out = [];
    for (const lib of await libraries(userId)) {
      const rep = { ...baseReport(lib), toMove: 0, resume: 0, close: { currentChats: lib.current_chats, keylessMains: lib.keyless_mains } };
      for (const f of lib.files) {
        if (f.keyed) continue;
        if (skipReason(f)) { rep.blocked.push({ ...fileEntry(f), reason: skipReason(f) }); continue; }
        if (movesOf(lib, f).some((m) => OPEN_STATUSES.has(m.status))) { rep.resume++; continue; }
        if (verifyBytes) {
          try { await readLegacy(lib, f); } catch (error) {
            if (!(error instanceof FileOutcome)) throw error;
            rep[error.kind].push({ ...fileEntry(f), reason: error.reason });
            continue;
          }
        }
        rep.toMove++;
      }
      out.push(rep);
    }
    return { blockers: found, libraries: out };
  }

  async function apply({ userId }) {
    const report = { libraries: [] };
    for (const lib of await libraries(userId)) {
      const rep = { ...baseReport(lib), moved: [], uncertain: [], close: null };
      report.libraries.push(rep);
      try {
        for (const f of lib.files) {
          if (f.keyed) continue;
          if (skipReason(f)) rep.blocked.push({ ...fileEntry(f), reason: skipReason(f) });
          else await moveFile(lib, f, rep);
        }
      } catch (error) {
        report.aborted = { code: codeOf(error), userId: lib.user_id };
        break;
      }
      rep.close = await closeLibrary(lib);
      log('library.close', { userId: lib.user_id, ...rep.close });
    }
    return report;
  }

  return Object.freeze({ plan, apply });
}

const planOk = (p) => !p.blockers.length && p.libraries.every((l) => !l.stopData.length && !l.blocked.length);
const applyOk = (r) => !r.aborted && r.libraries.every((l) => !l.stopData.length && !l.uncertain.length && !l.blocked.length && l.close && l.close.state !== 'OPEN');

/**
 * `openMaster()` → { senderId, telegram, close() }, al primer archivo que necesita bytes. `loadKeyring()` → el anillo de claves del servidor
 * (solo al aplicar). `confirm({ target, plan })` → boolean.
 */
function createMoveToDrawersCli({ pool, openMaster, loadKeyring, confirm, loadCipher = loadCatalogCipher, log = () => {}, now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), reconcileDelayMs = RECONCILE_DELAY_MS }) {
  async function run(argv) {
    const { _: positional, flags } = parseArgs(argv);
    if (flags.help) return { exitCode: 0, result: { help: HELP } };
    if (positional.length) throw usage(`unexpected positional arguments: ${positional.join(' ')}`);
    const unknown = Object.keys(flags).find((k) => !FLAGS.has(k));
    if (unknown) throw usage(`unknown option --${unknown}`);
    const userId = flags.user === undefined ? null : flags.user.trim();
    if (userId === '' || (userId && userId.length > 256)) throw usage('--user must be a user id');
    const rate = flags.rate === undefined ? DEFAULT_RATE : Number(flags.rate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_RATE) throw usage(`--rate must be the sends per second, more than 0 and at most ${MAX_RATE}`);
    const target = userId ?? 'all';
    const authority = createCatalogAuthority({ pool, catalogConfig: NATIVE, controlPlaneAuthority: 'postgres' });
    let master = null;
    const getMaster = () => (master ??= openMaster());
    try {
      const base = { pool, authority, cipher: await loadCipher(), getMaster, log, now, sleep, rate, reconcileDelayMs };
      if (flags.apply !== true) {
        const plan = await createMover(base).plan({ userId, verifyBytes: true });
        return { exitCode: planOk(plan) ? 0 : 3, result: { mode: 'dry-run', target, ...plan, apply_hint: 'repeat with --apply to move these files' } };
      }
      const plan = await createMover(base).plan({ userId, verifyBytes: false });
      if (plan.blockers.length) throw stop('STOP-DATA', 'MOVE_BLOCKED', 'nothing was moved: resolve the blockers first', { blockers: plan.blockers });
      const fileKeys = createFileKeys({ keyring: await loadKeyring() }); // antes de preguntar: sin anillo no se pide confirmación
      const given = flags.confirm;
      if (!(given === undefined ? await confirm({ target, plan }) : given === target)) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was moved: the operator did not confirm "${target}"`);
      // REPLACE no consulta la cuota: resolveAccess solo existe por el constructor.
      const operations = createCatalogOperations({ pool, authority, resolveAccess: async () => ({ maxBeats: null }), drawers: { writeDrawerFor, recordStored }, fileKeys });
      const report = await createMover({ ...base, operations, fileKeys }).apply({ userId });
      return { exitCode: applyOk(report) ? 0 : 3, result: { mode: 'apply', target, ...report } };
    } finally {
      if (master) await master.then((m) => m.close(), () => {});
    }
  }
  function describeError(error) {
    if (error instanceof NativeCliError || codeOf(error) === 'MASTER_BUSY') return { stop: error.stop, code: error.code, message: error.message, detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogAuthorityError) return { stop: 'STOP-DATA', code: error.code, message: error.message, detail: error.detail || {}, exit_code: 3 };
    return { stop: 'ERROR', code: codeOf(error), message: String(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
  }
  return Object.freeze({ run, describeError });
}

// Confirmación en la terminal: hay que escribir el objetivo exacto. Sin terminal no se aplica nada.
async function confirmOnTerminal({ target, plan }) {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = require('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
    return (await rl.question(`Escribe "${target}" para mover sus archivos a los cajones: `)).trim() === target;
  } finally { rl.close(); }
}

// MASTER sin acotar: subir y descargar archivos abre conexiones aparte (una por DC, getSender), que el transporte acotado de drawers-cli no admite.
// Con el cerrojo MASTER tomado antes de conectar y soltado al cerrar (close() idempotente).
async function openMasterSession({ pool }) {
  const { Api } = require('telegram');
  const bigInt = require('big-integer');
  const { makeMasterClient, connectBoundedMasterClient, acquireMasterLock } = require('../master-storage');
  const { createMasterPort } = require('../drawer-operator');
  const { createOperatorTelegram } = require('./telegram-file-io');
  const unlock = await acquireMasterLock(pool);
  let master = null;
  try {
    master = makeMasterClient(false);
    await connectBoundedMasterClient(master);
    const senderId = String((await master.client.getMe()).id);
    const port = createMasterPort({ client: master.client });
    const telegram = createOperatorTelegram({ client: master.client, sdk: { Api, bigInt }, senderId, resolvePeer: async (chatId) => ({ peer: await port.resolveChannel(chatId), channel: true }) });
    let closed = null;
    return { senderId, telegram, close: () => (closed ??= master.client.destroy().finally(unlock)) };
  } catch (error) {
    if (master) await master.client.destroy().catch(() => {});
    await unlock();
    throw error;
  }
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${HELP}\n`);
    return argv.length ? 0 : 2;
  }
  const db = argv.includes('--database-url') ? null : databaseUrlArg(argv);
  if (!db) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url-env <NAME> explicitly; DATABASE_URL is never taken by default', exit_code: 2 })}\n`);
    return 2;
  }
  const { Pool } = require('pg');
  const { resolveSecretEnvelopeKeyring } = require('../secret-envelope-provider');
  // Una conexión la ocupa el cerrojo MASTER mientras dura la sesión; las otras dos, el traslado.
  const pool = new Pool({ connectionString: db.url, ssl: operatorSsl(), max: 3, application_name: 'beatgaler-move-to-drawers' });
  pool.on('error', () => {});
  const encodedUrl = JSON.stringify(db.url).slice(1, -1);
  const serialize = (value, indent) => JSON.stringify(value, null, indent).replaceAll(encodedUrl, '<redacted>');
  const log = (event, fields) => process.stderr.write(`${serialize({ event, ...fields })}\n`);
  const cli = createMoveToDrawersCli({ pool, openMaster: () => openMasterSession({ pool }), loadKeyring: () => resolveSecretEnvelopeKeyring(getRuntimeEnv()), confirm: confirmOnTerminal, log });
  try {
    const out = await cli.run(db.rest);
    process.stdout.write(`${typeof out.result.help === 'string' ? out.result.help : serialize(out.result, 2)}\n`);
    return out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${serialize(described)}\n`); // nunca incluye la URL, claves ni credenciales
    return described.exit_code;
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), () => {
    process.stderr.write(`${JSON.stringify({ stop: 'ERROR', code: 'UNEXPECTED', message: 'unexpected CLI failure', exit_code: 4 })}\n`);
    process.exit(4);
  });
}

module.exports = { createMoveToDrawersCli, openMasterSession, confirmOnTerminal };
