'use strict';
// Ola 2 · acceso compartido (DISENO-OLA2 §5; contrato §2.4, S6b): un visitante lee un archivo del beat de OTRO usuario a través de una puerta.
//  - Una sola lectura en la instantánea del DUEÑO (libraryTx.read(ownerId)), con su cuarentena: los hechos de puertas (door-store) y la fila de
//    acceso del archivo (media.loadAccessRow, la misma del dueño) salen de esa misma lectura. Sobre esos hechos decide la regla única
//    (doors.decideAccess) con el propósito que fija el slot (D5): MASTER y ARTWORK escuchan; PROJECT y FILES:n descargan. La descarga respeta
//    downloadOverridesBeat de cada tipo de puerta (tabla access_door_kinds).
//  - Sin enumeración: cualquier ausencia o denegación (beat, archivo, puerta, biblioteca o cuarentena del dueño) responde 404 NOT_FOUND.
//  - La clave del archivo se desenvuelve después del COMMIT y solo si se concede; nunca va a logs ni a errores. El token de la puerta se
//    reduce a su sha256 antes de tocar SQL y no se registra.
//  - El dueño no pasa por aquí (D4): su acceso es POST /files/:fileId/access (media.issueAccess), que no importa doors.js.
//  - Con BEATGALER_DOORS_ENABLED apagada no se construye nada (buildDoors → null) y las rutas de puertas responden 404 (S8).
// Respuesta: el DTO del dueño (media.toAccessDto) sin epoch ni revisionLibrary y con cacheKey `${ownerId}:${keyId}:${revision}`. Los
// visitantes no llaman a confirmBytes.

const crypto = require('crypto');
const { CatalogAuthorityError, sha256Hex } = require('./authority');
const { inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { decideAccess } = require('./doors');
const { createDoorStore } = require('./door-store');
const mediaModule = require('./media');
const { noKeyring, keyMissing } = require('./file-keys');

const DOOR_TOKEN_MIN = 16;
const DOOR_TOKEN_MAX = 512;
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const hidden = () => notFound('shared file');

function slotPurpose(slotKey) {
  try { return mediaModule.purposeOf(slotKey); } catch { return null; }
}

function createSharedMedia({ libraryTx, doorStore, fileKeys = null, media = mediaModule, now = () => new Date() } = {}) {
  if (!libraryTx || typeof libraryTx.read !== 'function') throw new Error('createSharedMedia requires the library transaction');
  if (!doorStore || typeof doorStore.loadFacts !== 'function') throw new Error('createSharedMedia requires the door store');
  if (!media || typeof media.loadAccessRow !== 'function' || typeof media.toAccessDto !== 'function') throw new Error('createSharedMedia requires media.loadAccessRow and media.toAccessDto');
  const metrics = { accesses: 0, denied: 0, deniedBy: {} };
  const deny = (reason) => { metrics.denied++; metrics.deniedBy[reason] = (metrics.deniedBy[reason] || 0) + 1; return hidden(); };

  // ---------- POST /shared/:ownerId/beats/:beatId/files/:slotKey/access {doorToken?} ----------
  async function issueSharedAccess({ viewerId = null, ownerId, beatId, slotKey, doorToken = null } = {}) {
    if (viewerId !== null && !isText(viewerId)) throw inputInvalid('VIEWER_ID');
    if (!isText(ownerId)) throw inputInvalid('OWNER_ID');
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    if (!slotPurpose(slotKey)) throw inputInvalid('SLOT_KEY');
    if (doorToken !== null && !(typeof doorToken === 'string' && doorToken.length >= DOOR_TOKEN_MIN && doorToken.length <= DOOR_TOKEN_MAX)) throw inputInvalid('DOOR_TOKEN');
    if (viewerId === ownerId) throw deny('OWNER_PATH'); // D4
    if (!fileKeys) throw noKeyring();
    const doorTokenHash = doorToken === null ? null : sha256Hex(doorToken);

    let read;
    try {
      read = await libraryTx.read(ownerId, async ({ client, uid }) => {
        const facts = await doorStore.loadFacts(client, { ownerId: uid, beatId, viewerId, doorTokenHash });
        if (!facts.beat) return null;
        return { facts, row: await media.loadAccessRow(client, { ownerId: uid, beatId, slotKey }) };
      });
    } catch (error) {
      // Lo que diga de la biblioteca del dueño (sin aprovisionar, a reiniciar, en cuarentena) tampoco se distingue de «no existe».
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw deny('OWNER_UNAVAILABLE');
      throw error;
    }
    if (!read) throw deny('NO_BEAT');
    if (!read.row) throw deny('NO_FILE');
    const { facts, row } = read;
    // La regla es pura: corre sobre los hechos de la instantánea ya cerrada, así un hecho mal formado llega al router como 500 y no como SQL.
    const verdict = decideAccess({ viewerId, beat: facts.beat, doors: facts.doors, kinds: facts.kinds, purpose: row.purpose, now: now() });
    if (!verdict.allowed) throw deny(verdict.reason);
    if (row.problem) {
      if (row.problem.code === 'ACCESS_DENIED') throw deny(row.problem.reason);
      throw keyMissing({ reason: row.problem.reason }); // integridad: el visitante ya tenía acceso, no revela nada nuevo
    }

    const rawKey = fileKeys.unwrapFileKey({ keyId: row.key.keyId, ownerId: row.ownerId, wrappedKey: row.key.wrappedKey, kekVersion: row.key.kekVersion });
    try {
      metrics.accesses++;
      return media.toAccessDto(row, { rawKey, cacheKey: `${row.ownerId}:${row.key.keyId}:${row.revision}` });
    } finally { rawKey.fill(0); }
  }

  return Object.freeze({ issueSharedAccess, metrics });
}

// Ensamblado (S8): solo con BEATGALER_DOORS_ENABLED (exactamente `true`) existen el almacén de puertas y el acceso compartido; si no, null y
// las rutas de puertas responden 404 NOT_FOUND. Comparten una transacción de biblioteca. `fileKeys` es el del servidor (createFileKeys).
function buildDoors({ enabled = false, pool = null, authority = null, fileKeys = null, now, randomUUID = () => crypto.randomUUID() } = {}) {
  if (enabled !== true) return null;
  if (!pool || !authority) throw new Error('buildDoors requires pool and authority when doors are enabled');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'doors' });
  const doorStore = createDoorStore({ libraryTx, now, randomUUID });
  return Object.freeze({ doorStore, sharedMedia: createSharedMedia({ libraryTx, doorStore, fileKeys, now }) });
}

module.exports = { createSharedMedia, buildDoors };
