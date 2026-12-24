'use strict';
// Ola 4 · S2 perfiles (DISENO-OLA4 §2.2 con las decisiones del propietario del 16-dic, §8 D8 y D11).
//  - Toda cuenta tiene perfil (D11): nace la primera vez que hace falta (PUT /me/profile o el primer paso a PUBLIC, S3 → ensureProfileInTx),
//    con su puerta PROFILE (OPEN). Desde fuera se ve salvo retirada (public-visibility.visibleProfileSql).
//  - El @ (handle-rules.js): el @ de X tal cual para las cuentas de X; cualquier otro termina en las 4 cifras de la cuenta, que asigna
//    BeatGaler y no cambian nunca (propietario, 23-dic: como Discord). Se cambia solo el nombre de delante; el @ de X no se cambia
//    (400 HANDLE_LOCKED). Nunca reservado ni igual al
//    `username` de otra cuenta, ni al @ de otro perfil. Se toma con el cerrojo de nombres de la identidad (identity-keys.lockIdentityKeys
//    sobre nameKey), el mismo que usa el alta, así un alta y un perfil no se cruzan.
//  - Cambio de @: una vez cada 30 días (429 HANDLE_CHANGE_COOLDOWN {retryAt}); el anterior queda libre al momento, sin redirección ni reserva
//    (D8). Con una retirada PROFILE activa no se cambia (409 PROFILE_HELD).
//  - PUT /me/profile: If-Match `W/"p-<versión>"` o `If-None-Match: *` (crear), idempotente con catalog_requests (requests.js). No toca la
//    revisión del catálogo: el perfil no es parte de la galería del dueño.
// La puerta la crea door-store.insertDoorInTx (S3). Contrato que se usa aquí (dobles en las pruebas hasta que S3 llegue):
//   insertDoorInTx(client, uid, { kind: 'PROFILE', mode: 'OPEN' }) → { doorId, ... }
//   dentro de la transacción del llamador; sin idempotencia ni revisión propias; la fila de access_doors queda escrita antes de volver.
// Sin red ni Telegram.

const crypto = require('crypto');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { FORBIDDEN_TEXT } = require('./metadata-rules');
const { mutateOnce } = require('./requests');
const rules = require('./handle-rules');
const { publicBeatSql, publicFolderSql, visibleProfileSql, heldSql } = require('./public-visibility');
const { nameKey, lockIdentityKeys } = require('../identity-keys');

const LINE_MAX = 80;
const COLORS_MAX = 2;
const COLOR_RE = /^#[0-9a-f]{6}$/;
const HANDLE_TRIES = 20;
const COOLDOWN = "interval '30 days'";
const ETAG_RE = /^W\/"p-([1-9][0-9]{0,17})"$/;

const unavailable = () => new CatalogQueryError('HANDLE_UNAVAILABLE', 409, 'handle is not available', {});

// Perfil del dueño ($1) con lo que ve de él: recuentos de lo que sale en público (lo mismo que ve un visitante) y retirada.
const OWNER_SQL = `SELECT p.profile_id, p.handle, p.line, p.colors, p.version::text AS version,
    CASE WHEN p.handle_changed_at + ${COOLDOWN} > now() THEN p.handle_changed_at + ${COOLDOWN} END AS change_at,
    (u.username_source = 'x' AND lower(u.username) = p.handle) AS x_verified,
    ${heldSql('PROFILE', 'p.user_id', 'p.profile_id')} AS held,
    (SELECT count(*) FROM catalog_beat_sharing s JOIN catalog_beats b ON ${publicBeatSql('b', 's')} WHERE s.owner_user_id = p.user_id)::int AS public_beats,
    (SELECT count(*) FROM catalog_folders f WHERE f.user_id = p.user_id AND ${publicFolderSql('f')})::int AS public_folders
  FROM catalog_public_profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1`;

const ownerDto = (r) => ({
  profileId: r.profile_id, handle: r.handle, line: r.line, colors: r.colors ? r.colors.split(',') : [],
  xVerified: r.x_verified === true, version: r.version,
  handleChangeAvailableAt: r.change_at ? new Date(r.change_at).toISOString() : null,
  publicBeats: r.public_beats, publicFolders: r.public_folders, held: r.held === true,
});
const readOwner = async (client, uid) => (await client.query(OWNER_SQL, [uid])).rows[0] || null;

async function accountOf(client, uid) {
  const u = (await client.query('SELECT username, username_source FROM users WHERE id = $1', [uid])).rows[0];
  return { username: u?.username ?? null, usernameSource: u?.username_source ?? null };
}

// ¿Está libre h para uid? Forma permitida para su cuenta, sin otro perfil con ese @ y sin otra cuenta con ese username.
async function handleFree(client, uid, account, h) {
  if (!rules.handleShapeAllowed(h, account)) return false;
  const { rows } = await client.query(`SELECT EXISTS (SELECT 1 FROM catalog_public_profiles WHERE handle = $2 AND user_id <> $1)
    OR EXISTS (SELECT 1 FROM users WHERE lower(username) = $2 AND id <> $1) AS taken`, [uid, h]);
  return rows[0].taken !== true;
}

// Primer @ libre para la cuenta: su @ de X, o «nombre + sus 4 cifras» (las siguientes de la cuenta si está tomado, hasta 20 intentos).
// `lock`: tomar el cerrojo de cada candidato.
async function pickHandle(client, uid, account, { lock }) {
  const x = rules.xHandleOf(account);
  const base = rules.handleBase(account.username);
  const candidates = [...(x ? [x] : []), ...Array.from({ length: HANDLE_TRIES }, (_, attempt) => rules.withDigits(base, rules.assignedDigits(uid, account.username, attempt)))];
  for (const h of candidates) {
    if (lock) await lockIdentityKeys(client, [nameKey(h)]);
    if (await handleFree(client, uid, account, h)) return h;
  }
  throw unavailable();
}

// Un @ bien formado que la cuenta no puede pasar a llevar → 400: su @ es su usuario de X (HANDLE_LOCKED) o no es «nombre + sus 4 cifras»
// (HANDLE_DIGITS). `current`: el @ de su perfil, o null sin perfil; sus cifras son las de ese @ y, si no las tiene, las que se le asignan.
// Uno reservado se trata como tomado.
async function assertMayTake(client, uid, account, h, current) {
  if (rules.isReserved(h)) return;
  const own = current && (current === rules.xHandleOf(account) || rules.digitsOf(current)) ? current : await pickHandle(client, uid, account, { lock: false });
  const refusal = rules.handleRefusal(h, account, own);
  if (refusal === 'LOCKED') throw inputInvalid('HANDLE_LOCKED');
  if (refusal) throw inputInvalid('HANDLE_DIGITS', { digits: rules.DIGITS });
}

// El @ pedido, ya normalizado y permitido para la cuenta: libre bajo el cerrojo (si no, 409).
async function claimHandle(client, uid, account, h) {
  await lockIdentityKeys(client, [nameKey(h)]);
  if (!(await handleFree(client, uid, account, h))) throw unavailable();
  return h;
}

// Crea el perfil de uid si no existe, con su puerta PROFILE (OPEN), en la transacción del llamador (su `mutate`, que ya tiene el lock
// de la biblioteca). Para S3 (primer paso a PUBLIC) y para putMine. `handle`: el @ pedido (normalizado, y permitido: putMine lo comprueba
// con assertMayTake); sin él, el primero libre.
// → { profile: OwnerProfile, created }
async function ensureProfileInTx(client, { uid, insertDoorInTx, handle = null, randomUUID = crypto.randomUUID }) {
  if (typeof insertDoorInTx !== 'function') throw new TypeError('ensureProfileInTx requires insertDoorInTx');
  const exists = (await client.query('SELECT 1 FROM catalog_public_profiles WHERE user_id = $1 FOR UPDATE', [uid])).rows.length > 0;
  if (!exists) {
    const account = await accountOf(client, uid);
    const h = handle ? await claimHandle(client, uid, account, handle) : await pickHandle(client, uid, account, { lock: true });
    const door = await insertDoorInTx(client, uid, { kind: 'PROFILE', mode: 'OPEN' });
    await client.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, $3, $4)', [uid, `pf-${randomUUID()}`, h, door.doorId]);
  }
  return { profile: ownerDto(await readOwner(client, uid)), created: !exists };
}

// Perfil visible desde fuera con ese @ (ya normalizado o en bruto), o null: no existe, está reservado o retirado.
// `ownerId` es interno: nunca sale en una respuesta pública. Sin historial de @ (D8): un @ viejo ya no resuelve.
// → { ownerId, profileId, handle } | null
async function resolveHandle(queryable, handle) {
  const h = rules.normalizeHandle(handle);
  if (!h || rules.isReserved(h)) return null;
  const r = (await queryable.query(`SELECT p.user_id, p.profile_id, p.handle FROM catalog_public_profiles p WHERE p.handle = $1 AND ${visibleProfileSql('p')}`, [h])).rows[0];
  return r ? { ownerId: r.user_id, profileId: r.profile_id, handle: r.handle } : null;
}

function handleOf(raw) {
  const h = rules.normalizeHandle(raw);
  if (!h) throw inputInvalid('HANDLE_FORMAT');
  return h;
}
function lineOf(raw) {
  if (typeof raw !== 'string') throw inputInvalid('LINE', { max: LINE_MAX });
  const line = raw.normalize('NFC').trim();
  if ([...line].length > LINE_MAX || FORBIDDEN_TEXT.test(line)) throw inputInvalid('LINE', { max: LINE_MAX });
  return line;
}
function colorsOf(raw) {
  if (!Array.isArray(raw) || raw.length > COLORS_MAX) throw inputInvalid('COLORS', { max: COLORS_MAX });
  const colors = raw.map((c) => (typeof c === 'string' ? c.toLowerCase() : ''));
  if (!colors.every((c) => COLOR_RE.test(c))) throw inputInvalid('COLORS', { max: COLORS_MAX });
  return colors.join(',');
}
// Exactamente una precondición: If-Match `W/"p-<v>"` (cambiar) o If-None-Match `*` (crear). Sin ninguna → 428.
function preconditionOf(ifMatch, ifNoneMatch) {
  if (ifMatch != null && ifNoneMatch != null) throw inputInvalid('PRECONDITION');
  if (ifNoneMatch != null) {
    if (ifNoneMatch !== '*') throw inputInvalid('PRECONDITION');
    return { create: true, expected: null };
  }
  if (ifMatch == null) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'If-Match or If-None-Match is required', {});
  const m = ETAG_RE.exec(String(ifMatch));
  if (!m) throw inputInvalid('PRECONDITION');
  return { create: false, expected: m[1] };
}
const versionConflict = (current) => new CatalogQueryError('VERSION_CONFLICT', 409, 'profile version does not match', { current_version: current });

function createProfiles({ libraryTx, doorStore, randomUUID = () => crypto.randomUUID() } = {}) {
  if (!libraryTx || typeof libraryTx.mutate !== 'function') throw new Error('createProfiles requires the library transaction');
  if (!doorStore || typeof doorStore.insertDoorInTx !== 'function') throw new Error('createProfiles requires doorStore.insertDoorInTx');

  // ---------- GET /me/profile ----------
  // suggestion: el @ que tomaría ahora (su @ de X si está libre; si no, «nombre + sus 4 cifras»); no se reserva.
  async function getMine({ userId } = {}) {
    return libraryTx.read(userId, async ({ client, uid }) => {
      const row = await readOwner(client, uid);
      const suggestion = await pickHandle(client, uid, await accountOf(client, uid), { lock: false });
      return { profile: row ? ownerDto(row) : null, suggestion };
    });
  }

  // ---------- GET /me/profile/handle-check?handle= ----------
  // Sin cerrojo: es una pista para el formulario; putMine vuelve a comprobarlo bajo el cerrojo. Su propio @ cuenta como libre.
  async function checkHandle({ userId, handle } = {}) {
    const h = handleOf(handle);
    return libraryTx.read(userId, async ({ client, uid }) => {
      const account = await accountOf(client, uid);
      const current = (await client.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [uid])).rows[0]?.handle ?? null;
      if (h !== current) await assertMayTake(client, uid, account, h, current);
      return { handle: h, available: await handleFree(client, uid, account, h) };
    });
  }

  // ---------- PUT /me/profile ----------
  async function putMine({ userId, era, epoch, idempotencyKey, ifMatch = null, ifNoneMatch = null, handle, line, colors } = {}) {
    const pre = preconditionOf(ifMatch, ifNoneMatch);
    const patch = {
      handle: handle === undefined ? null : handleOf(handle),
      line: line === undefined ? null : lineOf(line),
      colors: colors === undefined ? null : colorsOf(colors),
    };
    return mutateOnce(libraryTx, 'profiles.put', { userId, era, epoch, idempotencyKey }, { ...pre, ...patch }, async ({ client, uid }) => {
      const before = (await client.query(`SELECT p.handle, p.line, p.colors, p.version::text AS version, coalesce(p.handle_changed_at + ${COOLDOWN} > now(), false) AS cooling,
          p.handle_changed_at + ${COOLDOWN} AS retry_at, ${heldSql('PROFILE', 'p.user_id', 'p.profile_id')} AS held
        FROM catalog_public_profiles p WHERE p.user_id = $1 FOR UPDATE`, [uid])).rows[0] || null;
      if (pre.create ? before !== null : before === null || before.version !== pre.expected) throw versionConflict(before ? before.version : null);
      if (pre.create) {
        // El perfil nace con versión 1 y ya con la línea y los colores pedidos.
        if (patch.handle !== null) await assertMayTake(client, uid, await accountOf(client, uid), patch.handle, null);
        await ensureProfileInTx(client, { uid, insertDoorInTx: doorStore.insertDoorInTx, handle: patch.handle, randomUUID });
        if (patch.line !== null || patch.colors !== null) {
          await client.query('UPDATE catalog_public_profiles SET line = coalesce($2, line), colors = coalesce($3, colors) WHERE user_id = $1', [uid, patch.line, patch.colors]);
        }
      } else {
        const handleChanges = patch.handle !== null && patch.handle !== before.handle;
        if (handleChanges) {
          if (before.held) throw new CatalogQueryError('PROFILE_HELD', 409, 'profile is held by moderation', {});
          if (before.cooling) throw new CatalogQueryError('HANDLE_CHANGE_COOLDOWN', 429, 'handle was changed less than 30 days ago', { retryAt: new Date(before.retry_at).toISOString() });
          const account = await accountOf(client, uid);
          await assertMayTake(client, uid, account, patch.handle, before.handle);
          await claimHandle(client, uid, account, patch.handle);
        }
        const next = { handle: handleChanges ? patch.handle : before.handle, line: patch.line ?? before.line, colors: patch.colors ?? before.colors };
        // Sin cambios: ni versión ni fecha de cambio del @.
        if (handleChanges || next.line !== before.line || next.colors !== before.colors) {
          await client.query(`UPDATE catalog_public_profiles SET handle = $2, line = $3, colors = $4, version = version + 1, updated_at = now(),
              handle_changed_at = CASE WHEN $5 THEN now() ELSE handle_changed_at END WHERE user_id = $1`, [uid, next.handle, next.line, next.colors, handleChanges]);
        }
      }
      return { profile: ownerDto(await readOwner(client, uid)), created: pre.create };
    });
  }

  return Object.freeze({ getMine, putMine, checkHandle });
}

module.exports = { createProfiles, ensureProfileInTx, resolveHandle, LINE_MAX };
