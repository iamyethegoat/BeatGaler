'use strict';
// Puertas en SQL. Dos cosas, ninguna decide el acceso (eso es doors.decideAccess):
//  - loadFacts: los hechos que necesita la regla, leídos en la instantánea del DUEÑO que abre el llamador (shared-media). Solo puertas del
//    dueño del beat: una puerta de otro dueño no se carga nunca, aunque su token coincida. El token llega ya como hash (sha256 hex); el
//    token en claro no entra en SQL ni en logs. memberMatch solo por member_user_id: las filas por e-mail quedan para más tarde.
//  - Órdenes del dueño sobre sus puertas (createDoor, addMember, revokeMember, revokeDoor): en su `mutate` (era/época, lock de la biblioteca,
//    cuarentena), idempotentes con access_door_requests (misma clave y mismo contenido → mismo resultado; distinto → 409 IDEMPOTENCY_MISMATCH),
//    con la versión de la puerta como If-Match (otra → 409 VERSION_CONFLICT). Las reglas de cada tipo (siempre RESTRICTED, token obligatorio)
//    las impone el trigger de 0054: su BGN04 llega como 409 CATALOG_NATIVE_RULE (library-tx). No tocan la revisión del catálogo.
//  - doorCommands (las piezas de una orden, que comparte share-store para packs y enlaces) y resolveToken (hash → puerta, para
//    la API pública). Los tokens de PACK y LINK se derivan (door-tokens); aquí solo se guardan su sha256 y la versión de la clave.
//  - Perfil público y retiradas:
//    · Un beat con retirada BEAT activa (moderation_holds) no existe para ninguna puerta (beat null → 404 por PROFILE, PACK y LINK); el
//      dueño no pasa por aquí y lo sigue oyendo. La puerta PROFILE solo alcanza si es la del perfil (catalog_public_profiles.profile_door_id),
//      y beat.profileVisible es el predicado único de la galería pública (public-visibility.publicBeatSql: PUBLIC, sin retirada de beat,
//      carpeta ni perfil): la puerta PROFILE y el perfil público deciden igual.
//    · loadFactsMany: los hechos de hasta 48 beats en dos consultas; loadFacts es loadFactsMany de uno (mismo resultado por construcción).
//    · insertDoorInTx: crea una puerta en la transacción del llamador (profiles.ensureProfileInTx crea así la PROFILE).
//    · Toda orden que cambia una puerta (crear, revocar, miembros; también packs y enlaces de share-store) publica SHARING_CHANGED
//      {all: true} en el feed: el punto amarillo (`shared`) puede haber cambiado en cualquier beat de la puerta. Sin subir la revisión: una
//      revisión nueva invalidaría la selección de la que sale un Quick Pack (la selección sigue viva tras crear el pack).
// Sin red ni Telegram. Se construye solo con BEATGALER_DOORS_ENABLED (shared-media.buildDoors).

const crypto = require('crypto');
const { sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { once, requestHash } = require('./requests');
const { publicBeatSql, heldSql } = require('./public-visibility');
const cowork = require('./cowork-access');

const DOOR_ID_RE = /^door-[0-9a-f-]{36}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const KIND_RE = /^[A-Z][A-Z_]{0,31}$/;
const VERSION_RE = /^[1-9][0-9]{0,17}$/;
const MODES = new Set(['OPEN', 'RESTRICTED']);
const DOOR_BEATS_MAX = 500;
const FACTS_MANY_MAX = 48;
// PURCHASE: una compra no es una puerta que el dueño abra a mano; la entrega la tienda (store/delivery.js) con archivos congelados.
const MANAGED_KINDS = new Set(['PACK', 'LINK', 'COWORK', 'PURCHASE']);
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;

const KINDS_SQL = `SELECT kind, priority, scope, restricted_only, needs_token, requires_friend, grants_all_files
  FROM access_door_kinds`;
// Estado de los beats ($2) en la generación activa, su fila de compartir (sin fila: PRIVATE) y si sale en público.
// Un beat retirado no sale: para las puertas no existe.
const BEATS_SQL = `SELECT b.beat_id, b.state,
    coalesce(s.beat_id IS NOT NULL AND ${publicBeatSql('b', 's')}, false) AS profile_visible
  FROM catalog_libraries l
  JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id AND b.beat_id = ANY($2::text[])
  LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  WHERE l.user_id = $1 AND NOT ${heldSql('BEAT', 'b.user_id', 'b.beat_id')}`;
// Puertas del dueño que pueden alcanzar cada beat ($2): las que lo nombran, la PROFILE del perfil y la del token.
// Una fila por beat y puerta.
const DOORS_SQL = `WITH ids AS (SELECT DISTINCT unnest($2::text[]) AS beat_id),
  reach AS (
    SELECT db.beat_id, db.door_id FROM access_door_beats db WHERE db.owner_user_id = $1 AND db.beat_id = ANY($2::text[])
    UNION SELECT ids.beat_id, p.profile_door_id FROM ids CROSS JOIN catalog_public_profiles p
      JOIN access_doors d ON d.owner_user_id = p.user_id AND d.door_id = p.profile_door_id
      JOIN access_door_kinds k ON k.kind = d.kind AND k.scope = 'PROFILE_PUBLIC'
      WHERE p.user_id = $1
    UNION SELECT ids.beat_id, d.door_id FROM ids CROSS JOIN access_doors d WHERE d.owner_user_id = $1 AND d.token_hash = $4)
  SELECT reach.beat_id, d.door_id, d.kind, d.mode, d.state, d.starts_at, d.expires_at,
    EXISTS (SELECT 1 FROM access_door_beats db
      WHERE db.owner_user_id = d.owner_user_id AND db.door_id = d.door_id AND db.beat_id = reach.beat_id) AS covers_beat,
    ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM social_friendships f
      WHERE f.user_a = least($1, $3) AND f.user_b = greatest($1, $3))) AS friend_match,
    coalesce(d.token_hash = $4, false) AS token_match,
    ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM access_door_members m WHERE m.owner_user_id = d.owner_user_id AND m.door_id = d.door_id
      AND m.member_user_id = $3 AND m.state = 'ACTIVE')) AS member_match
  FROM reach JOIN access_doors d ON d.owner_user_id = $1 AND d.door_id = reach.door_id
  WHERE d.kind <> 'COWORK'
  ORDER BY reach.beat_id, d.door_id`;
const COWORK_SQL = `SELECT b.beat_id, d.door_id, d.kind, d.mode, d.state, d.starts_at, d.expires_at,
  c.grant_id, c.version::text AS grant_version, c.generation_id,
  true AS covers_beat, true AS friend_match, true AS member_match, false AS token_match
  ${cowork.scopeSql} AND b.beat_id=ANY($4::text[])`;
const DOOR_COLUMNS = `door_id, kind, mode, state, version::text AS version, token_kek_version, starts_at, expires_at, created_at, revoked_at`;

// access_door_kinds → Map(kind → fila con la forma de doors.DOOR_KINDS). Sin caché aquí: el almacén la guarda para todo el proceso.
async function loadDoorKinds(queryable) {
  const rows = (await queryable.query(KINDS_SQL)).rows;
  return new Map(
    rows.map((r) => [
      r.kind,
      Object.freeze({
        priority: r.priority,
        scope: r.scope,
        restrictedOnly: r.restricted_only,
        needsToken: r.needs_token,
        requiresFriend: r.requires_friend,
        grantsAllFiles: r.grants_all_files,
      }),
    ]),
  );
}

const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const doorDto = (r) => ({
  doorId: r.door_id,
  kind: r.kind,
  mode: r.mode,
  state: r.state,
  version: r.version,
  startsAt: iso(r.starts_at),
  expiresAt: iso(r.expires_at),
  createdAt: iso(r.created_at),
  revokedAt: iso(r.revoked_at),
});

// Fecha de entrada (ISO o milisegundos) → ISO; null si no viene.
function instantOf(value, reason) {
  if (value === null || value === undefined) return null;
  const d = typeof value === 'number' || (typeof value === 'string' && value.length <= 64) ? new Date(value) : null;
  if (!d || !Number.isFinite(d.getTime())) throw inputInvalid(reason);
  return d.toISOString();
}
function versionOf(expectedVersion) {
  if (expectedVersion === null || expectedVersion === undefined)
    throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
  const v = String(expectedVersion);
  if (!VERSION_RE.test(v)) throw inputInvalid('EXPECTED_VERSION');
  return v;
}

// Los beats (distintos) están ACTIVE en la generación activa del dueño; si falta alguno, 404 sin decir cuál.
async function assertActiveBeats(client, uid, beatIds) {
  const found = (
    await client.query(
      `SELECT count(*)::int AS n,
        bool_or(EXISTS (SELECT 1 FROM catalog_beat_copies c
          WHERE c.user_id=b.user_id AND c.generation_id=b.generation_id AND c.beat_id=b.beat_id)) AS copied
        FROM catalog_libraries l
        JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id
        WHERE l.user_id = $1 AND b.beat_id = ANY($2::text[]) AND b.state = 'ACTIVE'`,
      [uid, beatIds],
    )
  ).rows[0];
  if (found.copied) throw new CatalogQueryError('COPY_NOT_SHAREABLE', 409, 'copies cannot be shared', {});
  if (found.n !== beatIds.length) throw notFound('beat');
}

// Crea una puerta (y sus beats, en orden) en la transacción del llamador, sin idempotencia ni revisión propias: la fila queda escrita antes
// de volver. Un beat ausente o fuera de ACTIVE → 404. Las reglas de cada tipo las impone el trigger de 0054 (BGN04 → 409). → doorDto
// expiresAt (ISO) o expiresInDays (la fecha la pone SQL: now() + días). tokenHash y kekVersion solo para los tipos con token.
async function insertDoorInTx(
  client,
  uid,
  {
    doorId = `door-${crypto.randomUUID()}`,
    kind,
    mode,
    beatIds = [],
    startsAt = null,
    expiresAt = null,
    expiresInDays = null,
    tokenHash = null,
    kekVersion = null,
  } = {},
) {
  if (beatIds.length) await assertActiveBeats(client, uid, beatIds);
  const door = (
    await client.query(
      `INSERT INTO access_doors(owner_user_id, door_id, kind, mode, token_hash, token_kek_version, starts_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, coalesce($8::timestamptz, now() + make_interval(days => $9::int))) RETURNING ${DOOR_COLUMNS}`,
      [uid, doorId, kind, mode, tokenHash, kekVersion, startsAt, expiresAt, expiresInDays],
    )
  ).rows[0];
  if (beatIds.length) {
    await client.query(
      `INSERT INTO access_door_beats(owner_user_id, door_id, beat_id, position)
        SELECT $1, $2, b.beat_id, (b.ord - 1)::int FROM unnest($3::text[]) WITH ORDINALITY AS b(beat_id, ord)`,
      [uid, doorId, beatIds],
    );
  }
  return doorDto(door);
}

// Las piezas de una orden del dueño sobre sus puertas, compartidas por este almacén y por share-store (packs y enlaces).
//  command(op, h, request, apply, finish?)  idempotente con access_door_requests: misma clave y mismo contenido → el resultado guardado
//      con replay:true; distinto → 409 IDEMPOTENCY_MISMATCH. `apply` corre solo la primera vez y su resultado se guarda (≤ 16 KiB y nada
//      derivable de un token); `finish(client, uid, result)` corre en la misma transacción las dos veces y su salida no se guarda.
//  lockDoor(client, uid, doorId, expected, kind?)  la puerta bloqueada con la versión que leyó el cliente (If-Match). Ajena o inexistente →
//      404 sin distinguir; con `kind`, también si es de otro tipo o está REVOKED.
//  bumpDoor(client, uid, doorId, set?)  versión + 1 (y lo que diga `set`).
//  insertDoor(client, uid, door)  insertDoorInTx con token { tokenHash, kekVersion } | null.
// Si la orden escribió alguna puerta (insertDoor o bumpDoor), publica SHARING_CHANGED {all: true} en la misma transacción (con la revisión vigente).
function doorCommands(libraryTx) {
  if (!libraryTx || typeof libraryTx.mutate !== 'function') throw new Error('doorCommands requires the library transaction');
  const changed = new WeakSet(); // conexiones cuya orden en curso escribió una puerta (una transacción por conexión)

  function command(op, { userId, era, epoch, idempotencyKey }, request, apply, finish = null) {
    const hash = requestHash(op, idempotencyKey, request);
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid, ctx, publish }) => {
      changed.delete(client);
      const door = { table: 'access_door_requests', key: { owner_user_id: uid, idempotency_key: idempotencyKey }, hash };
      const { replay, ...result } = await once(client, door, () => apply(client, uid, ctx));
      if (changed.delete(client)) await publish({ events: [{ kind: 'SHARING_CHANGED', payload: { all: true } }] });
      return { ...result, ...(finish ? await finish(client, uid, result) : {}), replay };
    });
  }

  async function lockDoor(client, uid, doorId, expected, kind = null) {
    const door = (
      await client.query(`SELECT ${DOOR_COLUMNS} FROM access_doors WHERE owner_user_id = $1 AND door_id = $2 FOR UPDATE`, [uid, doorId])
    ).rows[0];
    if (!door || door.kind === 'COWORK' || (kind !== null && (door.kind !== kind || door.state === 'REVOKED'))) throw notFound('door');
    if (door.version !== expected)
      throw new CatalogQueryError('VERSION_CONFLICT', 409, 'door version does not match', {
        current_version: door.version,
        expected_version: expected,
      });
    return door;
  }
  async function bumpDoor(client, uid, doorId, set = '') {
    changed.add(client);
    return (
      await client.query(
        `UPDATE access_doors SET ${set}version = version + 1
          WHERE owner_user_id = $1 AND door_id = $2 RETURNING ${DOOR_COLUMNS}`,
        [uid, doorId],
      )
    ).rows[0];
  }
  function insertDoor(client, uid, { token = null, ...door }) {
    changed.add(client);
    return insertDoorInTx(client, uid, { ...door, tokenHash: token ? token.tokenHash : null, kekVersion: token ? token.kekVersion : null });
  }

  return Object.freeze({ command, lockDoor, bumpDoor, insertDoor });
}

// Puerta de un token, en cualquier estado (la API pública decide qué hacer con ella). El token llega ya como sha256 hex.
async function resolveToken(queryable, tokenHash) {
  if (typeof tokenHash !== 'string' || !HASH_RE.test(tokenHash)) throw new TypeError('resolveToken requires a sha256 hex token hash');
  const row = (await queryable.query('SELECT owner_user_id, door_id, kind FROM access_doors WHERE token_hash = $1', [tokenHash])).rows[0];
  return row ? { ownerId: row.owner_user_id, doorId: row.door_id, kind: row.kind } : null;
}

// tokens: door-tokens.createDoorTokens; solo hace falta si un tipo no gestionado pide token (hoy ninguno: PACK y LINK son de share-store).
function createDoorStore({ libraryTx, catalogConfig, tokens = null, now = () => new Date(), randomUUID = () => crypto.randomUUID() } = {}) {
  if (!libraryTx || typeof libraryTx.mutate !== 'function') throw new Error('createDoorStore requires the library transaction');
  const { command, lockDoor, bumpDoor, insertDoor } = doorCommands(libraryTx);
  let kindsCache = null; // caché de proceso: un tipo nuevo llega con una migración y un despliegue

  async function kindsOf(client) {
    if (!kindsCache) kindsCache = await loadDoorKinds(client);
    return kindsCache;
  }

  // ---------- hechos para decideAccess (en la lectura del dueño) ----------
  // beatIds (1..48, distintos o no) → Map(beatId → { beat: { ownerId, state, profileVisible } | null, doors, kinds }), en dos
  // consultas. beat null: no existe en la generación activa o tiene retirada BEAT. profileVisible: sale en el perfil público (publicBeatSql).
  async function loadFactsMany(client, { ownerId, beatIds, viewerId = null, doorTokenHash = null, grantId = null } = {}) {
    if (
      !isText(ownerId) ||
      !Array.isArray(beatIds) ||
      beatIds.length < 1 ||
      beatIds.length > FACTS_MANY_MAX ||
      !beatIds.every((b) => isText(b)) ||
      (viewerId !== null && !isText(viewerId)) ||
      (doorTokenHash !== null && !HASH_RE.test(String(doorTokenHash)))
    ) {
      throw new TypeError(
        `loadFacts requires ownerId, beatIds (1..${FACTS_MANY_MAX}), viewerId (string|null) and doorTokenHash (sha256 hex|null)`,
      );
    }
    const kinds = await kindsOf(client);
    const ids = [...new Set(beatIds)];
    const beats = new Map((await client.query(BEATS_SQL, [ownerId, ids])).rows.map((b) => [b.beat_id, b]));
    const doors = new Map([...beats.keys()].map((id) => [id, []]));
    if (beats.size && (grantId === null || (cowork.enabled(catalogConfig) && cowork.validGrant(grantId) && viewerId && !doorTokenHash))) {
      const query =
        grantId === null
          ? [DOORS_SQL, [ownerId, [...beats.keys()], viewerId, doorTokenHash]]
          : [COWORK_SQL, [ownerId, viewerId, grantId, [...beats.keys()]]];
      for (const r of (await client.query(...query)).rows) {
        doors.get(r.beat_id).push({
          ...(r.grant_id && { grantId: r.grant_id, grantVersion: r.grant_version, generationId: r.generation_id }),
          doorId: r.door_id,
          ownerId,
          kind: r.kind,
          mode: r.mode,
          state: r.state,
          startsAt: r.starts_at,
          expiresAt: r.expires_at,
          friendMatch: r.friend_match,
          coversBeat: r.covers_beat,
          memberMatch: r.member_match,
          tokenMatch: r.token_match,
        });
      }
    }
    return new Map(
      ids.map((id) => {
        const b = beats.get(id);
        return [
          id,
          b
            ? { beat: { ownerId, state: b.state, profileVisible: b.profile_visible === true }, doors: doors.get(id), kinds }
            : { beat: null, doors: [], kinds },
        ];
      }),
    );
  }
  // Un beat: → { beat | null, doors, kinds }.
  async function loadFacts(client, { ownerId, beatId, viewerId = null, doorTokenHash = null, grantId = null } = {}) {
    if (!isText(beatId))
      throw new TypeError('loadFacts requires ownerId, beatId, viewerId (string|null) and doorTokenHash (sha256 hex|null)');
    return (await loadFactsMany(client, { ownerId, beatIds: [beatId], viewerId, doorTokenHash, grantId })).get(beatId);
  }

  // ---------- POST /doors ----------
  // beatIds: los beats ACTIVE que abre una puerta de alcance ITEMS, en orden (vacío para PROFILE_PUBLIC). PACK y LINK no se crean aquí
  // (400 KIND_MANAGED): son de share-store, con su título, sus límites de plan y su enlace. Si otro tipo pidiera token, el servidor lo deriva
  // (door-tokens), guarda su sha256 y la versión de la clave, y lo devuelve solo en la respuesta que crea la puerta.
  async function createDoor({
    userId,
    era,
    epoch,
    idempotencyKey,
    kind,
    mode,
    beatIds = [],
    memberUserIds = [],
    inTx = null,
    startsAt = null,
    expiresAt = null,
  } = {}) {
    if (typeof kind !== 'string' || !KIND_RE.test(kind)) throw inputInvalid('KIND');
    if (MANAGED_KINDS.has(kind)) throw inputInvalid('KIND_MANAGED');
    if (!MODES.has(mode)) throw inputInvalid('MODE');
    if (
      !Array.isArray(beatIds) ||
      beatIds.length > DOOR_BEATS_MAX ||
      !beatIds.every((b) => isText(b)) ||
      new Set(beatIds).size !== beatIds.length
    )
      throw inputInvalid('BEAT_IDS', { max: DOOR_BEATS_MAX });
    if (
      !Array.isArray(memberUserIds) ||
      memberUserIds.length > 50 ||
      !memberUserIds.every((id) => isText(id) && id !== userId) ||
      new Set(memberUserIds).size !== memberUserIds.length
    )
      throw inputInvalid('MEMBER_USER_IDS');
    const starts = instantOf(startsAt, 'STARTS_AT');
    const expires = instantOf(expiresAt, 'EXPIRES_AT');
    if (
      expires !== null &&
      (Date.parse(expires) <= new Date(now()).getTime() || (starts !== null && Date.parse(expires) <= Date.parse(starts)))
    )
      throw inputInvalid('EXPIRES_AT');
    const request = { kind, mode, beatIds, startsAt: starts, expiresAt: expires };
    if (memberUserIds.length) request.memberUserIds = memberUserIds;
    let issued = null;
    const out = await command('createDoor', { userId, era, epoch, idempotencyKey }, request, async (client, uid) => {
      const k = (await kindsOf(client)).get(kind);
      if (!k) throw inputInvalid('KIND');
      if ((k.scope === 'ITEMS') !== beatIds.length > 0) throw inputInvalid('BEAT_IDS', { scope: k.scope });
      const doorId = `door-${randomUUID()}`;
      if (k.needsToken) {
        if (!tokens) throw new Error('createDoorStore requires door tokens for a kind that needs a token');
        issued = tokens.tokenFor({ ownerId: uid, doorId });
      }
      const door = await insertDoor(client, uid, { doorId, kind, mode, token: issued, startsAt: starts, expiresAt: expires, beatIds });
      if (memberUserIds.length)
        await client.query(
          `INSERT INTO access_door_members(owner_user_id, door_id, member_user_id)
            SELECT $1, $2, unnest($3::text[])`,
          [uid, doorId, memberUserIds],
        );
      if (inTx) await inTx(client, uid, door);
      return { door, beatCount: beatIds.length };
    });
    return issued && !out.replay ? { ...out, doorToken: issued.token } : out;
  }

  // ---------- POST /doors/:doorId/members ----------
  // Da acceso a una cuenta (solo por id de usuario). Repetir sobre un miembro activo no cambia nada; uno revocado vuelve a estar activo.
  // Una puerta revocada no admite miembros nuevos (404): revocar es definitivo.
  async function addMember({ userId, era, epoch, idempotencyKey, doorId, memberUserId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    if (!isText(memberUserId)) throw inputInvalid('MEMBER_USER_ID');
    if (memberUserId === userId) throw inputInvalid('MEMBER_IS_OWNER');
    const expected = versionOf(expectedVersion);
    return command(
      'addMember',
      { userId, era, epoch, idempotencyKey },
      { doorId, memberUserId, expectedVersion: expected },
      async (client, uid) => {
        let door = await lockDoor(client, uid, doorId, expected);
        if (door.state !== 'ACTIVE') throw notFound('door');
        const m = (
          await client.query(
            `SELECT state FROM access_door_members WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3 FOR UPDATE`,
            [uid, doorId, memberUserId],
          )
        ).rows[0];
        const changed = !m || m.state !== 'ACTIVE';
        if (!m)
          await client.query(
            `INSERT INTO access_door_members(owner_user_id, door_id, member_user_id)
              VALUES ($1, $2, $3)`,
            [uid, doorId, memberUserId],
          );
        else if (changed) {
          await client.query(
            `UPDATE access_door_members SET state = 'ACTIVE', revoked_at = NULL, granted_at = now()
              WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3`,
            [uid, doorId, memberUserId],
          );
        }
        if (changed) door = await bumpDoor(client, uid, doorId);
        return { door: doorDto(door), member: { memberUserId, state: 'ACTIVE' }, changed };
      },
    );
  }

  // ---------- POST /doors/:doorId/members/:memberUserId/revoke ----------
  // Quita el acceso de una cuenta. Ya revocado: sin cambios. Nunca fue miembro: 404.
  async function revokeMember({ userId, era, epoch, idempotencyKey, doorId, memberUserId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    if (!isText(memberUserId)) throw inputInvalid('MEMBER_USER_ID');
    const expected = versionOf(expectedVersion);
    return command(
      'revokeMember',
      { userId, era, epoch, idempotencyKey },
      { doorId, memberUserId, expectedVersion: expected },
      async (client, uid) => {
        let door = await lockDoor(client, uid, doorId, expected);
        const m = (
          await client.query(
            `SELECT state FROM access_door_members WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3 FOR UPDATE`,
            [uid, doorId, memberUserId],
          )
        ).rows[0];
        if (!m) throw notFound('member');
        const changed = m.state === 'ACTIVE';
        if (changed) {
          await client.query(
            `UPDATE access_door_members SET state = 'REVOKED', revoked_at = now()
              WHERE owner_user_id = $1 AND door_id = $2 AND member_user_id = $3`,
            [uid, doorId, memberUserId],
          );
          door = await bumpDoor(client, uid, doorId);
        }
        return { door: doorDto(door), member: { memberUserId, state: 'REVOKED' }, changed };
      },
    );
  }

  // ---------- POST /doors/:doorId/revoke ----------
  // Cierra la puerta para todos, de forma definitiva. Ya revocada: sin cambios.
  async function revokeDoor({ userId, era, epoch, idempotencyKey, doorId, expectedVersion } = {}) {
    if (typeof doorId !== 'string' || !DOOR_ID_RE.test(doorId)) throw inputInvalid('DOOR_ID');
    const expected = versionOf(expectedVersion);
    return command('revokeDoor', { userId, era, epoch, idempotencyKey }, { doorId, expectedVersion: expected }, async (client, uid) => {
      const door = await lockDoor(client, uid, doorId, expected);
      if (door.state === 'REVOKED') return { door: doorDto(door), changed: false };
      return { door: doorDto(await bumpDoor(client, uid, doorId, "state = 'REVOKED', revoked_at = now(), ")), changed: true };
    });
  }

  return Object.freeze({ loadFacts, loadFactsMany, insertDoorInTx, createDoor, addMember, revokeMember, revokeDoor });
}

// Link-scoped owner reference. No account id in the public response.
const shareOwnerRef = (tokenHash, ownerId) => 'share:' + sha256Hex(JSON.stringify([tokenHash, ownerId]));

module.exports = {
  shareOwnerRef,
  DOOR_BEATS_MAX,
  FACTS_MANY_MAX,
  MANAGED_KINDS,
  DOOR_ID_RE,
  versionOf,
  assertActiveBeats,
  loadDoorKinds,
  insertDoorInTx,
  doorCommands,
  resolveToken,
  createDoorStore,
};
