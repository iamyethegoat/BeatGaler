'use strict';
// Ola 2 · puertas en SQL (DISENO-OLA2 §5; contrato §2.4, S6b). Dos cosas, ninguna decide el acceso (eso es doors.decideAccess):
//  - loadFacts: los hechos que necesita la regla, leídos en la instantánea del DUEÑO que abre el llamador (shared-media). Solo puertas del
//    dueño del beat: una puerta de otro dueño no se carga nunca, aunque su token coincida. El token llega ya como hash (sha256 hex); el
//    token en claro no entra en SQL ni en logs. memberMatch solo por member_user_id (D8): las filas por e-mail quedan para más tarde.
//  - Órdenes del dueño sobre sus puertas (createDoor, addMember, revokeMember, revokeDoor): en su `mutate` (era/época, lock de la biblioteca,
//    cuarentena), idempotentes con access_door_requests (misma clave y mismo contenido → mismo resultado; distinto → 409 IDEMPOTENCY_MISMATCH),
//    con la versión de la puerta como If-Match (otra → 409 VERSION_CONFLICT). Las reglas de cada tipo (siempre RESTRICTED, token obligatorio)
//    las impone el trigger de 0054: su BGN04 llega como 409 CATALOG_NATIVE_RULE (library-tx). No tocan la revisión del catálogo.
// Sin red ni Telegram. Se construye solo con BEATGALER_DOORS_ENABLED (shared-media.buildDoors).

const crypto = require('crypto');
const { canonicalJson, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DOOR_ID_RE = /^door-[0-9a-f-]{36}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const KIND_RE = /^[A-Z][A-Z_]{0,31}$/;
const VERSION_RE = /^[1-9][0-9]{0,17}$/;
const MODES = new Set(['OPEN', 'RESTRICTED']);
const RIGHTS = new Set(['LISTEN', 'LISTEN_DOWNLOAD']);
const DOOR_BEATS_MAX = 500;
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;

const KINDS_SQL = 'SELECT kind, priority, download_overrides_beat, scope, restricted_only, needs_token FROM access_door_kinds';
// Estado del beat en la generación activa y su fila de compartir (sin fila: PRIVATE y no descargable).
const BEAT_SQL = `SELECT b.state, s.privacy, s.downloadable FROM catalog_libraries l
  JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id AND b.beat_id = $2
  LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  WHERE l.user_id = $1`;
// Puertas del dueño que pueden alcanzar el beat: las que lo nombran, las de alcance PROFILE_PUBLIC y la del token. Una fila por puerta.
const DOORS_SQL = `WITH reach AS (
    SELECT door_id FROM access_door_beats WHERE owner_user_id = $1 AND beat_id = $2
    UNION SELECT d.door_id FROM access_doors d JOIN access_door_kinds k ON k.kind = d.kind WHERE d.owner_user_id = $1 AND k.scope = 'PROFILE_PUBLIC'
    UNION SELECT door_id FROM access_doors WHERE owner_user_id = $1 AND token_hash = $4)
  SELECT d.door_id, d.kind, d.mode, d.rights, d.state, d.starts_at, d.expires_at,
    EXISTS (SELECT 1 FROM access_door_beats db WHERE db.owner_user_id = d.owner_user_id AND db.door_id = d.door_id AND db.beat_id = $2) AS covers_beat,
    coalesce(d.token_hash = $4, false) AS token_match,
    ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM access_door_members m WHERE m.owner_user_id = d.owner_user_id AND m.door_id = d.door_id
      AND m.member_user_id = $3 AND m.state = 'ACTIVE')) AS member_match
  FROM reach JOIN access_doors d ON d.owner_user_id = $1 AND d.door_id = reach.door_id
  ORDER BY d.door_id`;
const DOOR_COLUMNS = `door_id, kind, mode, rights, state, version::text AS version, starts_at, expires_at, created_at, revoked_at`;

// access_door_kinds → Map(kind → fila con la forma de doors.DOOR_KINDS). Sin caché aquí: el almacén la guarda para todo el proceso.
async function loadDoorKinds(queryable) {
  const rows = (await queryable.query(KINDS_SQL)).rows;
  return new Map(rows.map((r) => [r.kind, Object.freeze({
    priority: r.priority, downloadOverridesBeat: r.download_overrides_beat, scope: r.scope, restrictedOnly: r.restricted_only, needsToken: r.needs_token,
  })]));
}

const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const doorDto = (r) => ({
  doorId: r.door_id, kind: r.kind, mode: r.mode, rights: r.rights, state: r.state, version: r.version,
  startsAt: iso(r.starts_at), expiresAt: iso(r.expires_at), createdAt: iso(r.created_at), revokedAt: iso(r.revoked_at),
});

// Fecha de entrada (ISO o milisegundos) → ISO; null si no viene.
function instantOf(value, reason) {
  if (value === null || value === undefined) return null;
  const d = typeof value === 'number' || (typeof value === 'string' && value.length <= 64) ? new Date(value) : null;
  if (!d || !Number.isFinite(d.getTime())) throw inputInvalid(reason);
  return d.toISOString();
}
function versionOf(expectedVersion) {
  if (expectedVersion === null || expectedVersion === undefined) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
  const v = String(expectedVersion);
  if (!VERSION_RE.test(v)) throw inputInvalid('EXPECTED_VERSION');
  return v;
}

function createDoorStore({ libraryTx, now = () => new Date(), randomUUID = () => crypto.randomUUID() } = {}) {
  if (!libraryTx || typeof libraryTx.mutate !== 'function') throw new Error('createDoorStore requires the library transaction');
  let kindsCache = null; // caché de proceso: un tipo nuevo llega con una migración y un despliegue

  async function kindsOf(client) {
    if (!kindsCache) kindsCache = await loadDoorKinds(client);
    return kindsCache;
  }

  // ---------- hechos para decideAccess (en la lectura del dueño) ----------
  // → { beat: { ownerId, state, profileVisible, downloadable } | null, doors: [hechos de doors.decideAccess], kinds }
  async function loadFacts(client, { ownerId, beatId, viewerId = null, doorTokenHash = null } = {}) {
    if (!isText(ownerId) || !isText(beatId) || (viewerId !== null && !isText(viewerId)) || (doorTokenHash !== null && !HASH_RE.test(String(doorTokenHash)))) {
      throw new TypeError('loadFacts requires ownerId, beatId, viewerId (string|null) and doorTokenHash (sha256 hex|null)');
    }
    const kinds = await kindsOf(client);
    const b = (await client.query(BEAT_SQL, [ownerId, beatId])).rows[0];
    if (!b) return { beat: null, doors: [], kinds };
    const rows = (await client.query(DOORS_SQL, [ownerId, beatId, viewerId, doorTokenHash])).rows;
    return {
      beat: { ownerId, state: b.state, profileVisible: b.privacy === 'PUBLIC', downloadable: b.downloadable === true },
      doors: rows.map((r) => ({
        doorId: r.door_id, ownerId, kind: r.kind, mode: r.mode, rights: r.rights, state: r.state, startsAt: r.starts_at, expiresAt: r.expires_at,
        coversBeat: r.covers_beat, memberMatch: r.member_match, tokenMatch: r.token_match,
      })),
      kinds,
    };
  }

  // ---------- órdenes del dueño ----------
  // Una orden: validada antes de abrir la transacción; dentro, la repetición idempotente y después el cambio con su resultado persistido.
  function command(op, { userId, era, epoch, idempotencyKey }, request, apply) {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) throw inputInvalid('IDEMPOTENCY_KEY');
    const hash = sha256Hex(canonicalJson({ op, ...request }));
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid, ctx }) => {
      const prior = (await client.query('SELECT request_hash, result_json FROM access_door_requests WHERE owner_user_id = $1 AND idempotency_key = $2', [uid, idempotencyKey])).rows[0];
      if (prior) {
        if (prior.request_hash !== hash) throw new CatalogQueryError('IDEMPOTENCY_MISMATCH', 409, 'idempotency key was used with a different request', {});
        return { ...JSON.parse(prior.result_json), replay: true };
      }
      const result = await apply(client, uid, ctx);
      await client.query('INSERT INTO access_door_requests(owner_user_id, idempotency_key, request_hash, result_json) VALUES ($1, $2, $3, $4)', [uid, idempotencyKey, hash, canonicalJson(result)]);
      return { ...result, replay: false };
    });
  }

  // Puerta del dueño bloqueada y con la versión que el cliente leyó; si no es suya o no existe, 404 (sin distinguir).
  async function lockDoor(client, uid, doorId, expected) {
    const door = (await client.query(`SELECT ${DOOR_COLUMNS} FROM access_doors WHERE owner_user_id = $1 AND door_id = $2 FOR UPDATE`, [uid, doorId])).rows[0];
    if (!door) throw notFound('door');
    if (door.version !== expected) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'door version does not match', { current_version: door.version, expected_version: expected });
    return door;
  }
  const bumpDoor = async (client, uid, doorId, set = '') => (await client.query(`UPDATE access_doors SET ${set}version = version + 1
    WHERE owner_user_id = $1 AND door_id = $2 RETURNING ${DOOR_COLUMNS}`, [uid, doorId])).rows[0];

  // ---------- POST /doors ----------
  // beatIds: los beats ACTIVE que abre una puerta de alcance ITEMS, en orden (vacío para PROFILE_PUBLIC). tokenHash: sha256 hex del token
  // que genera el cliente (LINK/PACK); el servidor no ve el token al crear ni lo guarda, así que una repetición no puede devolverlo.
  async function createDoor({ userId, era, epoch, idempotencyKey, kind, mode, rights, beatIds = [], startsAt = null, expiresAt = null, tokenHash = null } = {}) {
    if (typeof kind !== 'string' || !KIND_RE.test(kind)) throw inputInvalid('KIND');
    if (!MODES.has(mode)) throw inputInvalid('MODE');
    if (!RIGHTS.has(rights)) throw inputInvalid('RIGHTS');
    if (!Array.isArray(beatIds) || beatIds.length > DOOR_BEATS_MAX || !beatIds.every((b) => isText(b)) || new Set(beatIds).size !== beatIds.length) throw inputInvalid('BEAT_IDS', { max: DOOR_BEATS_MAX });
    const starts = instantOf(startsAt, 'STARTS_AT');
    const expires = instantOf(expiresAt, 'EXPIRES_AT');
    if (expires !== null && (Date.parse(expires) <= new Date(now()).getTime() || (starts !== null && Date.parse(expires) <= Date.parse(starts)))) throw inputInvalid('EXPIRES_AT');
    if (tokenHash !== null && !(typeof tokenHash === 'string' && HASH_RE.test(tokenHash))) throw inputInvalid('TOKEN_HASH');
    const request = { kind, mode, rights, beatIds, startsAt: starts, expiresAt: expires, tokenHash };
    return command('createDoor', { userId, era, epoch, idempotencyKey }, request, async (client, uid, ctx) => {
      const k = (await kindsOf(client)).get(kind);
      if (!k) throw inputInvalid('KIND');
      if ((k.scope === 'ITEMS') !== (beatIds.length > 0)) throw inputInvalid('BEAT_IDS', { scope: k.scope });
      if (beatIds.length) {
        const found = (await client.query(`SELECT count(*)::int AS n FROM catalog_beats WHERE user_id = $1 AND generation_id = $2 AND beat_id = ANY($3::text[]) AND state = 'ACTIVE'`,
          [uid, ctx.generation_id, beatIds])).rows[0].n;
        if (found !== beatIds.length) throw notFound('beat');
      }
      const doorId = `door-${randomUUID()}`;
      let door;
      try {
        door = (await client.query(`INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, starts_at, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz) RETURNING ${DOOR_COLUMNS}`, [uid, doorId, kind, mode, rights, tokenHash, starts, expires])).rows[0];
      } catch (error) {
        // El hash de token es único entre todos los dueños: uno repetido es un token que no es nuevo.
        if (error && error.code === '23505' && error.constraint === 'access_doors_token_hash_key') throw inputInvalid('TOKEN_HASH');
        throw error;
      }
      if (beatIds.length) {
        await client.query(`INSERT INTO access_door_beats(owner_user_id, door_id, beat_id, position)
          SELECT $1, $2, b.beat_id, (b.ord - 1)::int FROM unnest($3::text[]) WITH ORDINALITY AS b(beat_id, ord)`, [uid, doorId, beatIds]);
      }
      return { door: doorDto(door), beatCount: beatIds.length };
    });
  }

  // ---------- POST /doors/:doorId/members ----------
  // Da acceso a una cuenta (D8: solo por id de usuario). Repetir sobre un miembro activo no cambia nada; uno revocado vuelve a estar activo.
  // Una puerta revocada no admite miembros nuevos (404): revocar es definitivo.
  async function addMember({ userId, era, epoch, idempotencyKey, doorId, memberUserId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    if (!isText(memberUserId)) throw inputInvalid('MEMBER_USER_ID');
    if (memberUserId === userId) throw inputInvalid('MEMBER_IS_OWNER');
    const expected = versionOf(expectedVersion);
    return command('addMember', { userId, era, epoch, idempotencyKey }, { doorId, memberUserId, expectedVersion: expected }, async (client, uid) => {
      let door = await lockDoor(client, uid, doorId, expected);
      if (door.state !== 'ACTIVE') throw notFound('door');
      const m = (await client.query(`SELECT state FROM access_door_members WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3 FOR UPDATE`, [uid, doorId, memberUserId])).rows[0];
      const changed = !m || m.state !== 'ACTIVE';
      if (!m) await client.query('INSERT INTO access_door_members(owner_user_id, door_id, member_user_id) VALUES ($1, $2, $3)', [uid, doorId, memberUserId]);
      else if (changed) {
        await client.query(`UPDATE access_door_members SET state = 'ACTIVE', revoked_at = NULL, granted_at = now() WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3`, [uid, doorId, memberUserId]);
      }
      if (changed) door = await bumpDoor(client, uid, doorId);
      return { door: doorDto(door), member: { memberUserId, state: 'ACTIVE' }, changed };
    });
  }

  // ---------- POST /doors/:doorId/members/:memberUserId/revoke ----------
  // Quita el acceso de una cuenta. Ya revocado: sin cambios. Nunca fue miembro: 404.
  async function revokeMember({ userId, era, epoch, idempotencyKey, doorId, memberUserId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    if (!isText(memberUserId)) throw inputInvalid('MEMBER_USER_ID');
    const expected = versionOf(expectedVersion);
    return command('revokeMember', { userId, era, epoch, idempotencyKey }, { doorId, memberUserId, expectedVersion: expected }, async (client, uid) => {
      let door = await lockDoor(client, uid, doorId, expected);
      const m = (await client.query(`SELECT state FROM access_door_members WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3 FOR UPDATE`, [uid, doorId, memberUserId])).rows[0];
      if (!m) throw notFound('member');
      const changed = m.state === 'ACTIVE';
      if (changed) {
        await client.query(`UPDATE access_door_members SET state = 'REVOKED', revoked_at = now() WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3`, [uid, doorId, memberUserId]);
        door = await bumpDoor(client, uid, doorId);
      }
      return { door: doorDto(door), member: { memberUserId, state: 'REVOKED' }, changed };
    });
  }

  // ---------- POST /doors/:doorId/revoke ----------
  // Cierra la puerta para todos, de forma definitiva. Ya revocada: sin cambios.
  async function revokeDoor({ userId, era, epoch, idempotencyKey, doorId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    const expected = versionOf(expectedVersion);
    return command('revokeDoor', { userId, era, epoch, idempotencyKey }, { doorId, expectedVersion: expected }, async (client, uid) => {
      const door = await lockDoor(client, uid, doorId, expected);
      if (door.state !== 'ACTIVE') return { door: doorDto(door), changed: false };
      return { door: doorDto(await bumpDoor(client, uid, doorId, "state = 'REVOKED', revoked_at = now(), ")), changed: true };
    });
  }

  return Object.freeze({ loadFacts, createDoor, addMember, revokeMember, revokeDoor });
}

module.exports = { DOOR_BEATS_MAX, loadDoorKinds, createDoorStore };
