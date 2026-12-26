'use strict';
// Órdenes del dueño sobre sus Quick Packs y enlaces de un beat.
//  - Un pack es una puerta PACK (OPEN, con título en access_door_packs y sus beats en access_door_beats, en orden); un enlace, una puerta
//    LINK de un solo beat (access_door_links: uno por beat, para siempre; se apaga, no se sustituye). Encendido = ACTIVE, apagado = PAUSED
//    (el mismo enlace), borrado = REVOKED (definitivo). Un pack caducado (expires_at ≤ now()) ni sirve, ni cuenta, ni se vuelve a encender.
//  - Límites del plan (access-runtime.catalogLimits: maxPacks, maxPackBeats) contados con la biblioteca bloqueada (mutate): dos órdenes a la
//    vez no se cuelan. Una bajada de plan no rompe lo creado: solo impide crear packs o añadir beats por encima del límite nuevo. El techo
//    absoluto de 500 beats por puerta está además en SQL (0060).
//  - Cada orden es idempotente (door-store.doorCommands): se guarda solo { packId } o { linkId, created }; nada derivable del token. El
//    pack o el enlace se leen en la misma transacción (también en una repetición) y la ruta (/p/<token>, /l/<token>) se calcula después,
//    derivando el token (door-tokens) con la versión de clave guardada en la puerta.
//  - If-Match (expectedVersion) en todo cambio de un pack o enlace que ya existe: sin él 428, con otra versión 409 VERSION_CONFLICT. Un pack
//    o enlace ajeno, de otro tipo o borrado → 404 sin distinguir.
// No toca la revisión del catálogo. Sin red ni Telegram.

const crypto = require('crypto');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { isText, iso, versionOf } = require('./inputs');
const { DOOR_BEATS_MAX, DOOR_ID_RE, assertActiveBeats } = require('./door-store');
const { sharePath } = require('./door-tokens');

const EXPIRES_DAYS = Object.freeze({ '7d': 7, '30d': 30, never: null });
// Un Quick Pack es para mandar varios beats (decisión del propietario, 19-dic-2026): se crea con 2 o más y nunca baja de 2 al quitar.
// Un beat solo se comparte con su enlace (/beats/:id/link). Los packs de 1 que ya existían siguen sirviendo tal cual.
const PACK_BEATS_MIN = 2;
const tooSmall = (count) =>
  new CatalogQueryError('PACK_TOO_SMALL', 409, 'a Quick Pack needs at least two beats', { min: PACK_BEATS_MIN, count });
const TITLE_MAX = 80;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex

// Beat visible en la galería: ACTIVE en la generación activa del dueño. `alias` es una fila con owner_user_id y beat_id.
const inGallery = (alias) => `EXISTS (SELECT 1 FROM catalog_libraries l
  JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id
  AND b.beat_id = ${alias}.beat_id WHERE l.user_id = ${alias}.owner_user_id AND b.state = 'ACTIVE')`;
const NOT_EXPIRED = '(d.expires_at IS NULL OR d.expires_at > now())';
const LIVE_PACK = `d.kind = 'PACK' AND d.state IN ('ACTIVE', 'PAUSED') AND ${NOT_EXPIRED}`;
// Contadores anónimos de la puerta (access_door_stats): reproducciones, descargas y copias guardadas.
const STATS_COLUMNS =
  'coalesce(st.plays, 0)::text AS plays, coalesce(st.downloads, 0)::text AS downloads, coalesce(st.saves, 0)::text AS saves';
const PACK_SQL = `SELECT d.door_id, d.state, d.version::text AS version, d.token_kek_version, d.expires_at, d.created_at, p.title,
    ${STATS_COLUMNS}, (d.expires_at IS NOT NULL AND d.expires_at <= now()) AS expired
  FROM access_doors d JOIN access_door_packs p ON p.owner_user_id = d.owner_user_id AND p.door_id = d.door_id
  LEFT JOIN access_door_stats st ON st.owner_user_id = d.owner_user_id AND st.door_id = d.door_id`;
// The current cover of beat `b` (its file and revision), as folders send it: the owner's page decrypts it with no read of the beat first.
const ARTWORK_REF = `(SELECT json_build_object('fileId', cf.file_id, 'revision', fv.revision::text) FROM catalog_current_files cf
  JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
  WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND cf.slot_key = 'ARTWORK')`;
const PACK_BEATS_SQL = `SELECT db.beat_id, db.position, b.name_display AS name, b.bpm_display AS bpm, b.key_display AS key,
  b.color, b.color2, b.has_artwork, ${ARTWORK_REF} AS artwork
  FROM access_door_beats db
  JOIN catalog_libraries l ON l.user_id = db.owner_user_id
  JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id
    AND b.beat_id = db.beat_id AND b.state = 'ACTIVE'
  WHERE db.owner_user_id = $1 AND db.door_id = $2 ORDER BY db.position NULLS LAST, db.beat_id`;
const LINK_SQL = `SELECT d.door_id, k.beat_id, d.state, d.version::text AS version, d.token_kek_version
  FROM access_door_links k JOIN access_doors d ON d.owner_user_id = k.owner_user_id AND d.door_id = k.door_id`;

function titleOf(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || [...title].length > TITLE_MAX || CONTROL_RE.test(title)) throw inputInvalid('TITLE', { max: TITLE_MAX });
  return title;
}
// Lista de beats de una orden: 1..500 ids; las repeticiones se ignoran (el primero manda el orden).
function beatListOf(value, reason = 'BEAT_IDS') {
  if (!Array.isArray(value) || !value.length || value.length > DOOR_BEATS_MAX || !value.every((v) => isText(v)))
    throw inputInvalid(reason, { max: DOOR_BEATS_MAX });
  return [...new Set(value)];
}
function flagOf(value, reason) {
  if (value !== undefined && typeof value !== 'boolean') throw inputInvalid(reason);
  return value;
}
function doorIdOf(value, what) {
  if (typeof value !== 'string' || !DOOR_ID_RE.test(value)) throw notFound(what);
  return value;
}
const packLimit = (max, live) => new CatalogQueryError('PACK_LIMIT', 409, 'the plan does not allow more Quick Packs', { max, live });
const beatsLimit = (max, count) =>
  new CatalogQueryError('PACK_BEATS_LIMIT', 409, 'the plan does not allow more beats in a Quick Pack', { max, count });

function createShareStore({ libraryTx, doorCommands, tokens, resolveAccess, selections, randomUUID = () => crypto.randomUUID() } = {}) {
  if (!libraryTx || typeof libraryTx.read !== 'function' || typeof libraryTx.mutate !== 'function')
    throw new Error('createShareStore requires the library transaction');
  if (!doorCommands || ['command', 'lockDoor', 'bumpDoor', 'insertDoor'].some((k) => typeof doorCommands[k] !== 'function'))
    throw new Error('createShareStore requires door-store.doorCommands');
  if (!tokens || typeof tokens.tokenFor !== 'function') throw new Error('createShareStore requires door tokens');
  if (typeof resolveAccess !== 'function') throw new Error('createShareStore requires resolveAccess (catalogLimits)');
  if (typeof selections !== 'function') throw new Error('createShareStore requires commands.selectedBeatIdsInTx');
  const { command, lockDoor, bumpDoor, insertDoor } = doorCommands;

  async function limitsOf(userId) {
    const { maxPacks, maxPackBeats } = await resolveAccess(userId);
    return { maxPacks, maxPackBeats };
  }
  // La ruta del enlace: se deriva el token con la clave que lo creó. Una puerta sin versión de clave (anterior a 0060) no tiene ruta.
  const pathOf = (kind, ownerId, doorId, kekVersion) =>
    kekVersion ? sharePath(kind, tokens.tokenFor({ ownerId, doorId, kekVersion }).token) : null;
  const withPath = (kind, ownerId, { kek, ...dto }) => ({
    ...dto,
    path: pathOf(kind, ownerId, kind === 'PACK' ? dto.packId : dto.linkId, kek),
  });

  // ---------- lecturas (dentro de la transacción del llamador) ----------
  const summaryDto = (r) => ({
    packId: r.door_id,
    title: r.title,
    state: r.state === 'ACTIVE' ? 'ON' : 'OFF',
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    plays: Number(r.plays),
    downloads: Number(r.downloads),
    saves: Number(r.saves),
    beatCount: r.beat_count,
    coverBeatIds: r.covers.map((c) => c.beatId),
    covers: r.covers,
    version: r.version,
    kek: r.token_kek_version,
  });
  // Pack sin borrar del dueño (también caducado), con sus beats ACTIVE en orden; null si no lo hay.
  async function packIn(client, uid, packId) {
    const r = (
      await client.query(
        `${PACK_SQL}
          WHERE d.owner_user_id = $1 AND d.door_id = $2 AND d.kind = 'PACK' AND d.state <> 'REVOKED'`,
        [uid, packId],
      )
    ).rows[0];
    if (!r) return null;
    const beats = (await client.query(PACK_BEATS_SQL, [uid, packId])).rows.map((b) => ({
      beatId: b.beat_id,
      position: b.position,
      name: b.name,
      bpm: b.bpm,
      key: b.key,
      color: b.color || null,
      color2: b.color2 || null,
      hasArtwork: b.has_artwork === true,
      artwork: b.artwork ?? null,
    }));
    return {
      ...summaryDto({ ...r, beat_count: beats.length, covers: beats.slice(0, 12).map((b) => ({ beatId: b.beatId, artwork: b.artwork })) }),
      state: r.expired ? 'EXPIRED' : r.state === 'ACTIVE' ? 'ON' : 'OFF',
      beats,
    };
  }
  const linkDto = (r) => ({
    linkId: r.door_id,
    beatId: r.beat_id,
    state: r.state === 'ACTIVE' ? 'ON' : 'OFF',
    version: r.version,
    kek: r.token_kek_version,
  });
  const linkIn = async (client, uid, linkId) =>
    linkDto((await client.query(`${LINK_SQL} WHERE k.owner_user_id = $1 AND k.door_id = $2`, [uid, linkId])).rows[0]);
  const livePacks = async (client, uid) =>
    (await client.query(`SELECT count(*)::int AS n FROM access_doors d WHERE d.owner_user_id = $1 AND ${LIVE_PACK}`, [uid])).rows[0].n;

  async function packCommand(op, h, request, apply) {
    const out = await command(op, h, request, apply, async (client, uid, { packId }) => {
      const pack = await packIn(client, uid, packId);
      if (!pack) throw notFound('pack'); // repetición de una orden sobre un pack ya borrado
      return { pack };
    });
    return { pack: withPath('PACK', h.userId, out.pack), replay: out.replay };
  }
  async function linkCommand(op, h, request, apply) {
    const out = await command(op, h, request, apply, async (client, uid, { linkId }) => ({ link: await linkIn(client, uid, linkId) }));
    return {
      link: withPath('LINK', h.userId, out.link),
      ...(out.created === undefined ? {} : { created: out.created }),
      replay: out.replay,
    };
  }

  // ---------- GET /shares ----------
  async function summary({ userId } = {}) {
    const { maxPacks, maxPackBeats } = await limitsOf(userId);
    const read = await libraryTx.read(userId, async ({ client, uid }) => {
      const packs = (
        await client.query(
          `SELECT d.door_id, d.state, d.version::text AS version, d.token_kek_version, d.expires_at, d.created_at, p.title,
            ${STATS_COLUMNS},
            (SELECT count(*)::int FROM access_door_beats db
              WHERE db.owner_user_id = d.owner_user_id AND db.door_id = d.door_id AND ${inGallery('db')}) AS beat_count,
            (SELECT coalesce(json_agg(json_build_object('beatId', c.beat_id, 'artwork', c.artwork)
              ORDER BY c.position NULLS LAST, c.beat_id),
              '[]'::json)
              FROM (SELECT db.beat_id, db.position, ${ARTWORK_REF} AS artwork
                FROM access_door_beats db
                JOIN catalog_libraries l ON l.user_id = db.owner_user_id
                JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id
                  AND b.beat_id = db.beat_id AND b.state = 'ACTIVE'
                WHERE db.owner_user_id = d.owner_user_id AND db.door_id = d.door_id ORDER BY db.position NULLS LAST, db.beat_id
                LIMIT 12) c) AS covers
            FROM access_doors d
            JOIN access_door_packs p ON p.owner_user_id = d.owner_user_id AND p.door_id = d.door_id
            LEFT JOIN access_door_stats st ON st.owner_user_id = d.owner_user_id AND st.door_id = d.door_id
            WHERE d.owner_user_id = $1 AND ${LIVE_PACK} ORDER BY d.created_at DESC, d.door_id`,
          [uid],
        )
      ).rows.map(summaryDto);
      const links = (
        await client.query(
          `${LINK_SQL}
            WHERE k.owner_user_id = $1 AND d.state <> 'REVOKED' AND ${inGallery('k')} ORDER BY k.beat_id`,
          [uid],
        )
      ).rows.map(linkDto);
      const shared = (
        await client.query(
          `SELECT DISTINCT db.beat_id FROM access_doors d
            JOIN access_door_beats db ON db.owner_user_id = d.owner_user_id AND db.door_id = d.door_id
            WHERE d.owner_user_id = $1 AND d.kind IN ('PACK', 'LINK') AND d.state = 'ACTIVE'
              AND (d.starts_at IS NULL OR d.starts_at <= now()) AND ${NOT_EXPIRED} AND ${inGallery('db')}
            ORDER BY db.beat_id`,
          [uid],
        )
      ).rows.map((r) => r.beat_id);
      return { uid, packs, links, shared };
    });
    return {
      packs: read.packs.map((p) => withPath('PACK', read.uid, p)),
      links: read.links.map((l) => withPath('LINK', read.uid, l)),
      sharedBeatIds: read.shared,
      limits: { maxPacks, maxPackBeats, livePacks: read.packs.length },
    };
  }

  // ---------- POST /packs ----------
  // Beats: `beatIds` (en ese orden) o `selection` (los seleccionados ahora, en el orden del conjunto; la selección no cambia). Uno de los dos.
  async function createPack({ userId, era, epoch, idempotencyKey, title, beatIds, selection, expires } = {}) {
    const name = titleOf(title);
    const hasIds = beatIds !== undefined && beatIds !== null;
    const hasSelection = selection !== undefined && selection !== null;
    if (hasIds === hasSelection) throw inputInvalid('SOURCE');
    const ids = hasIds ? beatListOf(beatIds) : null;
    if (ids && ids.length !== beatIds.length) throw inputInvalid('BEAT_IDS');
    if (
      hasSelection &&
      (typeof selection !== 'object' ||
        typeof selection.selectionId !== 'string' ||
        !['string', 'number'].includes(typeof selection.selectionVersion))
    )
      throw inputInvalid('SOURCE');
    if (typeof expires !== 'string' || !Object.hasOwn(EXPIRES_DAYS, expires)) throw inputInvalid('EXPIRES');
    const from = hasSelection ? { selectionId: selection.selectionId, selectionVersion: String(selection.selectionVersion) } : null;
    const limits = await limitsOf(userId);
    const request = { title: name, beatIds: ids, selection: from, expires };
    return packCommand('createPack', { userId, era, epoch, idempotencyKey }, request, async (client, uid) => {
      const live = await livePacks(client, uid);
      if (live >= limits.maxPacks) throw packLimit(limits.maxPacks, live);
      const members = ids || (await selections(client, uid, { ...from, max: limits.maxPackBeats }));
      if (!members.length) throw inputInvalid('SOURCE');
      // Desde una selección llegan como mucho max + 1: el recuento de más es entonces una cota inferior.
      if (members.length > limits.maxPackBeats) throw beatsLimit(limits.maxPackBeats, members.length);
      const packId = `door-${randomUUID()}`;
      await insertDoor(client, uid, {
        doorId: packId,
        kind: 'PACK',
        mode: 'OPEN',
        token: tokens.tokenFor({ ownerId: uid, doorId: packId }),
        expiresInDays: EXPIRES_DAYS[expires],
        beatIds: members,
      });
      // Después de insertDoor, que rechaza antes lo que no puede ir en una puerta (copias guardadas, beats ajenos o fuera de ACTIVE): la
      // excepción deshace la transacción entera.
      if (members.length < PACK_BEATS_MIN) throw tooSmall(members.length);
      await client.query('INSERT INTO access_door_packs(owner_user_id, door_id, title) VALUES ($1, $2, $3)', [uid, packId, name]);
      return { packId };
    });
  }

  // ---------- GET /packs/:packId ----------
  async function getPack({ userId, packId } = {}) {
    const id = doorIdOf(packId, 'pack');
    const read = await libraryTx.read(userId, async ({ client, uid }) => ({ uid, pack: await packIn(client, uid, id) }));
    if (!read.pack) throw notFound('pack');
    return withPath('PACK', read.uid, read.pack);
  }

  // ---------- PATCH /packs/:packId {title?, linkOn?} ----------
  async function updatePack({ userId, era, epoch, idempotencyKey, packId, expectedVersion, title, linkOn } = {}) {
    const id = doorIdOf(packId, 'pack');
    const expected = versionOf(expectedVersion);
    if (title === undefined && linkOn === undefined) throw inputInvalid('PATCH_EMPTY');
    const name = title === undefined ? undefined : titleOf(title);
    flagOf(linkOn, 'LINK_ON');
    return packCommand(
      'updatePack',
      { userId, era, epoch, idempotencyKey },
      { packId: id, expectedVersion: expected, title: name ?? null, linkOn: linkOn ?? null },
      async (client, uid) => {
        const door = await lockDoor(client, uid, id, expected, 'PACK');
        let set = '';
        if (linkOn === true) {
          const { expired } = (
            await client.query(
              `SELECT (expires_at IS NOT NULL AND expires_at <= now()) AS expired FROM access_doors
                WHERE owner_user_id = $1 AND door_id = $2`,
              [uid, id],
            )
          ).rows[0];
          if (expired) throw new CatalogQueryError('PACK_EXPIRED', 409, 'an expired Quick Pack cannot be turned on', {});
          if (door.state === 'PAUSED') set = "state = 'ACTIVE', ";
        } else if (linkOn === false && door.state === 'ACTIVE') set = "state = 'PAUSED', ";
        let renamed = false;
        if (name !== undefined) {
          renamed =
            (
              await client.query(
                `UPDATE access_door_packs SET title = $3, updated_at = now()
                  WHERE owner_user_id = $1 AND door_id = $2 AND title <> $3`,
                [uid, id, name],
              )
            ).rowCount > 0;
        }
        if (set || renamed) await bumpDoor(client, uid, id, set);
        return { packId: id };
      },
    );
  }

  // ---------- POST /packs/:packId/beats {add} ----------
  // Al final, en el orden dado; un beat que ya está se ignora. Un beat ausente o fuera de ACTIVE → 404.
  async function addPackBeats({ userId, era, epoch, idempotencyKey, packId, expectedVersion, beatIds } = {}) {
    const id = doorIdOf(packId, 'pack');
    const expected = versionOf(expectedVersion);
    const add = beatListOf(beatIds);
    const { maxPackBeats } = await limitsOf(userId);
    return packCommand(
      'addPackBeats',
      { userId, era, epoch, idempotencyKey },
      { packId: id, expectedVersion: expected, beatIds: add },
      async (client, uid) => {
        await lockDoor(client, uid, id, expected, 'PACK');
        const rows = (
          await client.query('SELECT beat_id, position FROM access_door_beats WHERE owner_user_id = $1 AND door_id = $2', [uid, id])
        ).rows;
        const present = new Set(rows.map((r) => r.beat_id));
        const fresh = add.filter((b) => !present.has(b));
        if (!fresh.length) return { packId: id };
        if (rows.length + fresh.length > maxPackBeats) throw beatsLimit(maxPackBeats, rows.length + fresh.length);
        await assertActiveBeats(client, uid, fresh);
        const last = rows.reduce((m, r) => Math.max(m, r.position ?? -1), -1);
        await client.query(
          `INSERT INTO access_door_beats(owner_user_id, door_id, beat_id, position)
            SELECT $1, $2, a.beat_id, ($3::int + a.ord)::int FROM unnest($4::text[]) WITH ORDINALITY AS a(beat_id, ord)`,
          [uid, id, last, fresh],
        );
        await bumpDoor(client, uid, id);
        return { packId: id };
      },
    );
  }

  // ---------- POST /packs/:packId/beats/remove {remove} ----------
  // Un beat que no está se ignora. Dejarlo con menos de 2 beats visibles → 409 PACK_TOO_SMALL (se borra el pack, no sus últimos beats).
  async function removePackBeats({ userId, era, epoch, idempotencyKey, packId, expectedVersion, beatIds } = {}) {
    const id = doorIdOf(packId, 'pack');
    const expected = versionOf(expectedVersion);
    const remove = beatListOf(beatIds);
    return packCommand(
      'removePackBeats',
      { userId, era, epoch, idempotencyKey },
      { packId: id, expectedVersion: expected, beatIds: remove },
      async (client, uid) => {
        await lockDoor(client, uid, id, expected, 'PACK');
        const counts = (
          await client.query(
            `SELECT count(*) FILTER (WHERE db.beat_id = ANY($3::text[]))::int AS hit,
                count(*) FILTER (WHERE NOT (db.beat_id = ANY($3::text[])) AND ${inGallery('db')})::int AS kept
              FROM access_door_beats db WHERE db.owner_user_id = $1 AND db.door_id = $2`,
            [uid, id, remove],
          )
        ).rows[0];
        if (!counts.hit) return { packId: id };
        if (counts.kept < PACK_BEATS_MIN) throw tooSmall(counts.kept);
        await client.query(
          `DELETE FROM access_door_beats
            WHERE owner_user_id = $1 AND door_id = $2 AND beat_id = ANY($3::text[])`,
          [uid, id, remove],
        );
        await bumpDoor(client, uid, id);
        return { packId: id };
      },
    );
  }

  // ---------- POST /packs/:packId/delete ----------
  // Definitivo: REVOKED, fuera de todas las listas y su token da 404 para siempre.
  async function deletePack({ userId, era, epoch, idempotencyKey, packId, expectedVersion } = {}) {
    const id = doorIdOf(packId, 'pack');
    const expected = versionOf(expectedVersion);
    const out = await command(
      'deletePack',
      { userId, era, epoch, idempotencyKey },
      { packId: id, expectedVersion: expected },
      async (client, uid) => {
        await lockDoor(client, uid, id, expected, 'PACK');
        await bumpDoor(client, uid, id, "state = 'REVOKED', revoked_at = now(), ");
        return { packId: id, deleted: true };
      },
    );
    return { packId: out.packId, deleted: true, replay: out.replay };
  }

  async function linkForBeat({ userId, era, epoch, idempotencyKey, beatId } = {}) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    return linkCommand('linkForBeat', { userId, era, epoch, idempotencyKey }, { beatId }, async (client, uid) => {
      const door = (
        await client.query(
          `SELECT d.door_id, d.state FROM access_door_links k JOIN access_doors d ON d.owner_user_id = k.owner_user_id AND d.door_id = k.door_id
            WHERE k.owner_user_id = $1 AND k.beat_id = $2 FOR UPDATE OF d`,
          [uid, beatId],
        )
      ).rows[0];
      if (!door) {
        const linkId = `door-${randomUUID()}`;
        await insertDoor(client, uid, {
          doorId: linkId,
          kind: 'LINK',
          mode: 'OPEN',
          token: tokens.tokenFor({ ownerId: uid, doorId: linkId }),
          beatIds: [beatId],
        });
        await client.query('INSERT INTO access_door_links(owner_user_id, beat_id, door_id) VALUES ($1, $2, $3)', [uid, beatId, linkId]);
        return { linkId, created: true };
      }
      if (door.state === 'REVOKED') throw notFound('beat');
      await assertActiveBeats(client, uid, [beatId]);
      if (door.state === 'PAUSED') await bumpDoor(client, uid, door.door_id, "state = 'ACTIVE', ");
      return { linkId: door.door_id, created: false };
    });
  }

  // ---------- PATCH /links/:linkId {linkOn} ----------
  async function updateLink({ userId, era, epoch, idempotencyKey, linkId, expectedVersion, linkOn } = {}) {
    const id = doorIdOf(linkId, 'link');
    const expected = versionOf(expectedVersion);
    if (linkOn === undefined) throw inputInvalid('PATCH_EMPTY');
    flagOf(linkOn, 'LINK_ON');
    const request = { linkId: id, expectedVersion: expected, linkOn };
    return linkCommand('updateLink', { userId, era, epoch, idempotencyKey }, request, async (client, uid) => {
      const door = await lockDoor(client, uid, id, expected, 'LINK');
      const state = linkOn ? 'ACTIVE' : 'PAUSED';
      if (state !== door.state) await bumpDoor(client, uid, id, `state = '${state}', `);
      return { linkId: id };
    });
  }

  return Object.freeze({ summary, createPack, getPack, updatePack, addPackBeats, removePackBeats, deletePack, linkForBeat, updateLink });
}

module.exports = { EXPIRES_DAYS, createShareStore };
