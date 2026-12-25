'use strict';
// Acceso compartido: un visitante lee un archivo del beat de OTRO usuario a través de una puerta.
//  - Una sola lectura en la instantánea del DUEÑO (libraryTx.read(ownerId)), con su cuarentena: los hechos de puertas (door-store) y la fila de
//    acceso del archivo (media.loadAccessRow, la misma del dueño) salen de esa misma lectura. Sobre esos hechos decide la regla única
//    doors.decideAccess para todos los archivos del beat. Qué archivo abre lo dice doors.slotGranted: cualquier puerta, MASTER y ARTWORK (el
//    MP3 con su portada); PROJECT y FILES:n solo una puerta cuyo tipo abre todos los archivos (PURCHASE, COWORK; propietario, 2026-12-18).
//  - Sin enumeración: cualquier ausencia o denegación (beat, archivo, puerta, biblioteca o cuarentena del dueño) responde 404 NOT_FOUND.
//  - La clave del archivo se desenvuelve después del COMMIT y solo si se concede; nunca va a logs ni a errores. El token de la puerta se
//    reduce a su sha256 antes de tocar SQL y no se registra.
//  - El dueño no pasa por aquí: su acceso es POST /files/:fileId/access (media.issueAccess), que no importa doors.js.
//  - Con BEATGALER_DOORS_ENABLED apagada no se construye nada (buildDoors → null) y las rutas de puertas responden 404.
// Respuesta: el DTO del dueño (media.toAccessDto) sin epoch ni revisionLibrary y con cacheKey `${ownerId}:${keyId}:${revision}`. Los
// visitantes no llaman a confirmBytes.
// issueSharedAccessMany sirve a la API pública /share/v1 varios archivos de una puerta con token en una sola
// lectura del dueño. Si la puerta del token no está viva (sin token, apagada, caducada o revocada) → 404 entero; cada ítem denegado → null.
// Para el público cacheKey = `${keyId}:${revision}`: sin el dueño.
// Sin token (doorToken null) es el acceso por el perfil público (public-gallery): no hay puerta que comprobar
// antes y cada ítem pasa por decideAccess con la puerta PROFILE (perfil vivo, beat PUBLIC y sin retirada). Hasta 48 ítems; los hechos de
// todos los beats salen de una sola llamada (door-store.loadFactsMany). El tope de MASTER por petición lo pone el llamador.

const crypto = require('crypto');
const { CatalogAuthorityError, sha256Hex } = require('./authority');
const { inputInvalid, notFound } = require('./cursor');
const { createLibraryTx } = require('./library-tx');
const { decideAccess, slotGranted } = require('./doors');
const { createDoorStore, doorCommands, resolveToken } = require('./door-store');
const { createDoorTokens } = require('./door-tokens');
const { createShareStore } = require('./share-store');
const { createSharePublic } = require('./share-public');
const { selectedBeatIdsInTx } = require('./selection');
const mediaModule = require('./media');
const { noKeyring, keyMissing } = require('./file-keys');

const DOOR_TOKEN_MIN = 16;
const DOOR_TOKEN_MAX = 512;
const MANY_MAX = 48;
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isToken = (v) => typeof v === 'string' && v.length >= DOOR_TOKEN_MIN && v.length <= DOOR_TOKEN_MAX;
const hidden = () => notFound('shared file');
// La puerta del token, viva en `now` (no PAUSED ni REVOKED y dentro de su ventana). El tipo exige token: así una puerta sin token no se alcanza.
const TOKEN_DOOR_SQL = `SELECT d.door_id FROM access_doors d JOIN access_door_kinds k ON k.kind = d.kind AND k.needs_token
  WHERE d.owner_user_id = $1 AND d.token_hash = $2 AND d.state = 'ACTIVE'
    AND (d.starts_at IS NULL OR d.starts_at <= $3::timestamptz) AND (d.expires_at IS NULL OR d.expires_at > $3::timestamptz)`;

function validSlot(slotKey) {
  try {
    return mediaModule.validateSlot(slotKey);
  } catch {
    return null;
  }
}

function createSharedMedia({ libraryTx, doorStore, fileKeys = null, media = mediaModule, now = () => new Date() } = {}) {
  if (!libraryTx || typeof libraryTx.read !== 'function') throw new Error('createSharedMedia requires the library transaction');
  if (!doorStore || typeof doorStore.loadFacts !== 'function' || typeof doorStore.loadFactsMany !== 'function')
    throw new Error('createSharedMedia requires the door store');
  if (!media || typeof media.loadAccessRow !== 'function' || typeof media.toAccessDto !== 'function')
    throw new Error('createSharedMedia requires media.loadAccessRow and media.toAccessDto');
  const metrics = { accesses: 0, denied: 0, deniedBy: {} };
  const deny = (reason) => {
    metrics.denied++;
    metrics.deniedBy[reason] = (metrics.deniedBy[reason] || 0) + 1;
    return hidden();
  };

  // ---------- POST /shared/:ownerId/beats/:beatId/files/:slotKey/access {doorToken?} ----------
  async function issueSharedAccess({ viewerId = null, ownerId, beatId, slotKey, doorToken = null, grantId = null } = {}) {
    if (viewerId !== null && !isText(viewerId)) throw inputInvalid('VIEWER_ID');
    if (!isText(ownerId)) throw inputInvalid('OWNER_ID');
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    if (!validSlot(slotKey)) throw inputInvalid('SLOT_KEY');
    if (doorToken !== null && !(typeof doorToken === 'string' && doorToken.length >= DOOR_TOKEN_MIN && doorToken.length <= DOOR_TOKEN_MAX))
      throw inputInvalid('DOOR_TOKEN');
    if (viewerId === ownerId) throw deny('OWNER_PATH'); // el dueño tiene su propio acceso
    if (!fileKeys) throw noKeyring();
    const doorTokenHash = doorToken === null ? null : sha256Hex(doorToken);

    const read = await ownerRead(ownerId, async (client, uid) => {
      const facts = await doorStore.loadFacts(client, {
        ownerId: uid,
        beatId,
        viewerId,
        doorTokenHash,
        ...(grantId !== null && { grantId }),
      });
      if (!facts.beat) return null;
      return { facts, row: await media.loadAccessRow(client, { ownerId: uid, beatId, slotKey }) };
    });
    if (!read) throw deny('NO_BEAT');
    if (!read.row) throw deny('NO_FILE');
    const { facts, row } = read;
    const reason = refusal(viewerId, facts, row);
    if (reason) throw deny(reason);
    if (row.problem) throw keyMissing({ reason: row.problem.reason }); // integridad: el visitante ya tenía acceso, no revela nada nuevo
    const prefix = grantId === null ? row.ownerId : JSON.stringify([viewerId, ownerId, grantId, beatId, row.fileId]);
    return grant(row, `${prefix}:${row.key.keyId}:${row.revision}`);
  }

  // ---------- /share/v1 y perfil público: varios archivos, una sola lectura ----------
  // items: [{ beatId, slotKey }] (0..48) → [{ beatId, slotKey, access: Dto | null }] en el mismo orden. Un archivo sin clave usable también es
  // null aquí: un lote no falla entero por un archivo roto (lo cuenta deniedBy.FILE_KEY_MISSING). Con doorToken, la puerta del token tiene que
  // estar viva (si no, 404 entero); sin él (null) es el perfil público.
  async function issueSharedAccessMany({ viewerId = null, ownerId, doorToken = null, items } = {}) {
    if (viewerId !== null && !isText(viewerId)) throw inputInvalid('VIEWER_ID');
    if (!isText(ownerId)) throw inputInvalid('OWNER_ID');
    if (doorToken !== null && !isToken(doorToken)) throw inputInvalid('DOOR_TOKEN');
    if (!Array.isArray(items) || items.length > MANY_MAX || !items.every((i) => i && isText(i.beatId) && validSlot(i.slotKey)))
      throw inputInvalid('ITEMS', { max: MANY_MAX });
    if (viewerId === ownerId) throw deny('OWNER_PATH');
    if (!fileKeys) throw noKeyring();
    const doorTokenHash = doorToken === null ? null : sha256Hex(doorToken);
    const at = now();

    const read = await ownerRead(ownerId, async (client, uid) => {
      if (doorTokenHash !== null && !(await client.query(TOKEN_DOOR_SQL, [uid, doorTokenHash, new Date(at)])).rows.length) return null;
      const facts = items.length
        ? await doorStore.loadFactsMany(client, { ownerId: uid, beatIds: items.map((i) => i.beatId), viewerId, doorTokenHash })
        : new Map();
      const rows = [];
      for (const { beatId, slotKey } of items)
        rows.push(facts.get(beatId).beat ? await media.loadAccessRow(client, { ownerId: uid, beatId, slotKey }) : null);
      return { facts, rows };
    });
    if (!read) throw deny('DOOR_CLOSED');
    return items.map(({ beatId, slotKey }, i) => {
      const row = read.rows[i];
      const reason = row ? refusal(viewerId, read.facts.get(beatId), row, at) || (row.problem && row.problem.code) : 'NO_FILE';
      if (reason) {
        deny(reason);
        return { beatId, slotKey, access: null };
      }
      return { beatId, slotKey, access: grant(row, `${row.key.keyId}:${row.revision}`) };
    });
  }

  // La lectura del dueño. Lo que diga de su biblioteca (sin aprovisionar, a reiniciar, en cuarentena) tampoco se distingue de «no existe».
  async function ownerRead(ownerId, fn) {
    try {
      return await libraryTx.read(ownerId, ({ client, uid }) => fn(client, uid));
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw deny('OWNER_UNAVAILABLE');
      throw error;
    }
  }
  // Por qué no se concede (o null). La regla es pura: corre sobre los hechos de la instantánea ya cerrada, así un hecho mal formado llega al
  // router como 500 y no como SQL. Un archivo que no se puede servir (ACCESS_DENIED) se niega como cualquier otra cosa.
  function refusal(viewerId, facts, row, at = now()) {
    const verdict = decideAccess({ viewerId, beat: facts.beat, doors: facts.doors, kinds: facts.kinds, now: at });
    if (!verdict.allowed) return verdict.reason;
    if (!slotGranted(verdict, row.slotKey)) return 'SLOT_NOT_GRANTED';
    return row.problem && row.problem.code === 'ACCESS_DENIED' ? row.problem.reason : null;
  }
  // Desenvuelve la clave después del COMMIT; el buffer en claro se borra al salir.
  function grant(row, cacheKey) {
    const rawKey = fileKeys.unwrapFileKey({
      keyId: row.key.keyId,
      ownerId: row.ownerId,
      wrappedKey: row.key.wrappedKey,
      kekVersion: row.key.kekVersion,
    });
    try {
      metrics.accesses++;
      return media.toAccessDto(row, { rawKey, cacheKey });
    } finally {
      rawKey.fill(0);
    }
  }

  return Object.freeze({ issueSharedAccess, issueSharedAccessMany, metrics });
}

// Ensamblado: solo con BEATGALER_DOORS_ENABLED (exactamente `true`) existen las puertas; si no, null y sus rutas (las del
// dueño y /share/v1) responden 404 NOT_FOUND. Todo comparte una transacción de biblioteca y unos tokens de puerta (door-tokens, derivados
// del anillo del servidor): el almacén de puertas, el acceso compartido, los packs y enlaces del dueño (share-store) y, con los arriendos
// de visitante (visitorDirect; sin Direct B, null), la API pública (share-public). `fileKeys` es el del servidor (createFileKeys) y
// `resolveAccess` la cuota del plan (access-runtime.catalogAccess: maxPacks, maxPackBeats). `ownerNameOf`: el nombre público del dueño
// (share-public).
function buildDoors({
  catalogConfig,
  enabled = false,
  pool = null,
  authority = null,
  fileKeys = null,
  keyring = null,
  resolveAccess = null,
  visitorDirect = null,
  ownerNameOf,
  now,
  randomUUID = () => crypto.randomUUID(),
  log = () => {},
} = {}) {
  if (enabled !== true) return null;
  if (!pool || !authority) throw new Error('buildDoors requires pool and authority when doors are enabled');
  if (!keyring) throw new Error('buildDoors requires the server keyring when doors are enabled');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'doors' });
  const tokens = createDoorTokens({ keyring });
  const doorStore = createDoorStore({ libraryTx, catalogConfig, tokens, now, randomUUID });
  const sharedMedia = createSharedMedia({ libraryTx, doorStore, fileKeys, now });
  const shares = createShareStore({
    libraryTx,
    doorCommands: doorCommands(libraryTx),
    tokens,
    resolveAccess,
    selections: selectedBeatIdsInTx,
    randomUUID,
  });
  const sharePublic = visitorDirect
    ? createSharePublic({ doorStore: { resolveToken }, pool, sharedMedia, libraryTx, visitorDirect, ownerNameOf, keyring, now, log })
    : null;
  return Object.freeze({ doorStore, sharedMedia, shares, sharePublic });
}

module.exports = { createSharedMedia, buildDoors };
