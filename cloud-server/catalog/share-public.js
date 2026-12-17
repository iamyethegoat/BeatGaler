'use strict';
// Ola 3 · API pública de packs y enlaces para visitantes sin cuenta (DISENO-OLA3 §2.1–§2.3, §3.3; S3). Sin HTTP: share-routes.js la monta.
//  - El visitante no tiene cookie: su secreto (`visitor`, 32 bytes en base64url) llega en el cuerpo y aquí solo vive su hash
//    (visitorHash = sha256hex('bg-visitor:v1|' + visitor)). La IP se reduce a originHash = HMAC(K_origin(día UTC), ip), con K_origin derivado
//    del anillo del servidor por HKDF; ni la IP ni el token se guardan ni se registran.
//  - Un token de forma inválida, desconocido, de una puerta apagada, caducada o revocada, de un dueño en cuarentena o sin biblioteca: el mismo
//    404 NOT_FOUND. Más de notFound.max fallos 404 de un origen en la ventana → 429 RATE_LIMITED durante blockMs.
//  - El dueño se resuelve por el hash del token (door-store.resolveToken) y todo lo demás ocurre en su instantánea, con su cuarentena.
//  - Decisiones del propietario (§9): solo se descarga el MP3. `files` lleva solo MASTER y solo si la puerta permite descargar; en `access`
//    solo se piden MASTER y ARTWORK, y PROJECT o FILES:n son null siempre.
//  - Las respuestas no llevan id de usuario ni de puerta; la cacheKey del público no lleva el dueño (shared-media).

const crypto = require('crypto');
const { CatalogAuthorityError, sha256Hex } = require('./authority');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { SHARE_LIMITS, createShareLimits } = require('./share-limits');
const { TOKEN_RE, tokenHashOf } = require('./door-tokens');
const { shareOwnerRef } = require('./door-store');
const { heldSql } = require('./public-visibility');

const VISITOR_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes
const SLOT_RE = /^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$/;
const PUBLIC_SLOTS = new Set(['MASTER', 'ARTWORK']);
const SHARE_KINDS = new Set(['PACK', 'LINK']);
const ITEMS_MAX = 24;
const PREFETCH_ARTWORK = 12;
const BEATS_MAX = 500;
const SESSION_RETRY_MS = 5000;

const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const hidden = () => notFound('shared link');
const rateLimited = (retryAfterMs) => new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs });
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());

// La puerta viva del token (no PAUSED ni REVOKED, dentro de su ventana y de un tipo con token), con lo que necesita la página.
const DOOR_SQL = `SELECT d.kind, d.rights, d.expires_at, k.download_overrides_beat AS overrides, p.title
  FROM access_doors d JOIN access_door_kinds k ON k.kind = d.kind AND k.needs_token
  LEFT JOIN access_door_packs p ON p.owner_user_id = d.owner_user_id AND p.door_id = d.door_id
  WHERE d.owner_user_id = $1 AND d.door_id = $2 AND d.state = 'ACTIVE'
    AND (d.starts_at IS NULL OR d.starts_at <= $3::timestamptz) AND (d.expires_at IS NULL OR d.expires_at > $3::timestamptz)`;
// Beats ACTIVE y sin retirada (Ola 4) de la puerta en su orden, con su portada y el MASTER verificado (nombre, tipo y tamaño en claro, si todas las partes lo saben).
const BEATS_SQL = `SELECT b.beat_id, b.name_display AS name, b.bpm_display AS bpm, b.key_display AS key, b.color, b.color2,
    (b.has_artwork OR EXISTS (SELECT 1 FROM catalog_current_files a WHERE a.user_id = b.user_id AND a.generation_id = b.generation_id
      AND a.beat_id = b.beat_id AND a.slot_key = 'ARTWORK')) AS has_artwork,
    coalesce(s.downloadable, false) AS downloadable, m.filename, m.mime, m.plain_size
  FROM access_door_beats db
  JOIN catalog_beats b ON b.user_id = db.owner_user_id AND b.generation_id = $3 AND b.beat_id = db.beat_id AND b.state = 'ACTIVE'
  LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  LEFT JOIN LATERAL (SELECT fv.filename, fv.mime,
      (SELECT CASE WHEN count(*) > 0 AND count(*) = count(p.plain_size) THEN sum(p.plain_size) END FROM catalog_file_parts p
        WHERE p.user_id = fv.user_id AND p.generation_id = fv.generation_id AND p.file_id = fv.file_id)::text AS plain_size
    FROM catalog_current_files cf JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
    WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND cf.slot_key = 'MASTER' AND fv.status = 'VERIFIED') m ON true
  WHERE db.owner_user_id = $1 AND db.door_id = $2 AND NOT ${heldSql('BEAT', 'b.user_id', 'b.beat_id')}
  ORDER BY db.position, db.beat_id LIMIT ${BEATS_MAX}`;
// El beat está en la puerta, ACTIVE y sin retirada; `downloadable` dice si su MASTER se descarga por ella (como `files` de la página).
const MEMBER_SQL = `SELECT coalesce(s.downloadable, false) AS downloadable FROM access_door_beats db
  JOIN catalog_beats b ON b.user_id = db.owner_user_id AND b.generation_id = $4 AND b.beat_id = db.beat_id AND b.state = 'ACTIVE'
  LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  WHERE db.owner_user_id = $1 AND db.door_id = $2 AND db.beat_id = $3 AND NOT ${heldSql('BEAT', 'b.user_id', 'b.beat_id')}`;
// Contadores anónimos de la puerta (decisión del propietario, 16-dic): reproducciones y descargas. Los guardados llegan con la Ola 5.
const COUNT_SQL = Object.freeze({
  plays: `INSERT INTO access_door_stats(owner_user_id, door_id, plays, last_played_at) VALUES ($1, $2, 1, $3::timestamptz)
  ON CONFLICT (owner_user_id, door_id) DO UPDATE SET plays = access_door_stats.plays + 1,
    last_played_at = greatest(access_door_stats.last_played_at, EXCLUDED.last_played_at)`,
  downloads: `INSERT INTO access_door_stats(owner_user_id, door_id, downloads) VALUES ($1, $2, 1)
  ON CONFLICT (owner_user_id, door_id) DO UPDATE SET downloads = access_door_stats.downloads + 1`,
});

// doorStore: { resolveToken(queryable, tokenHash) → { ownerId, doorId, kind } | null } (door-store, S2), consultado sobre `pool`.
// sharedMedia: shared-media (issueSharedAccessMany). libraryTx: la de las puertas. visitorDirect: visitor-direct (S4).
// ownerNameOf(userId) → nombre público | null (identity-authority.publicName; hoy users.username). keyring: el anillo del servidor (deriva K_origin). limits: createShareLimits() o null.
function createSharePublic({ doorStore, pool, sharedMedia, libraryTx, visitorDirect, ownerNameOf = () => null, limits = null, keyring, now = () => new Date(), log = () => {} } = {}) {
  if (!doorStore || typeof doorStore.resolveToken !== 'function') throw new Error('createSharePublic requires doorStore.resolveToken');
  if (!pool || typeof pool.query !== 'function') throw new Error('createSharePublic requires the pool');
  if (!sharedMedia || typeof sharedMedia.issueSharedAccessMany !== 'function') throw new Error('createSharePublic requires sharedMedia.issueSharedAccessMany');
  if (!libraryTx || typeof libraryTx.read !== 'function' || typeof libraryTx.deriveWrite !== 'function') throw new Error('createSharePublic requires the library transaction');
  if (!visitorDirect || typeof visitorDirect.session !== 'function') throw new Error('createSharePublic requires the visitor Direct B');
  if (!keyring || typeof keyring.resolveKey !== 'function' || !Number.isInteger(keyring.activeKeyVersion)) throw new Error('createSharePublic requires the server keyring');
  const lim = limits || createShareLimits({ now: () => new Date(now()).getTime() });
  const originKeys = new Map(); // día UTC → K_origin (solo el día en curso)

  function originHashOf(ip) {
    const day = new Date(now()).toISOString().slice(0, 10);
    let key = originKeys.get(day);
    if (!key) {
      key = Buffer.from(crypto.hkdfSync('sha256', keyring.resolveKey(keyring.activeKeyVersion), Buffer.alloc(0), `bg-share-origin:v1|${day}`, 32));
      originKeys.clear();
      originKeys.set(day, key);
    }
    return crypto.createHmac('sha256', key).update(String(ip ?? '')).digest('hex');
  }

  // Envoltura de cada operación: el bloqueo por fallos 404 del origen va primero y cada 404 cuenta para él.
  function op(fn) {
    return async (input = {}) => {
      const originHash = originHashOf(input.ip);
      const blocked = lim.blockedFor(originHash);
      if (blocked) throw rateLimited(blocked);
      try {
        return await fn(input, originHash);
      } catch (error) {
        if (error instanceof CatalogAuthorityError && error.status === 404) { lim.failed(originHash); throw hidden(); }
        throw error;
      }
    };
  }
  const limit = (name, key, n = 1) => { const ms = lim.take(name, key, n); if (ms) throw rateLimited(ms); };

  function visitorHashOf(visitor) {
    if (typeof visitor !== 'string' || !VISITOR_RE.test(visitor)) throw hidden();
    return sha256Hex(`bg-visitor:v1|${visitor}`);
  }
  // El token → su puerta (PACK o LINK) y su dueño, en cualquier estado; la vida de la puerta la mira la lectura del dueño.
  async function resolve(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw hidden();
    const r = await doorStore.resolveToken(pool, tokenHashOf(token));
    if (!r || !SHARE_KINDS.has(r.kind)) throw hidden();
    return r;
  }
  // En la instantánea (o la escritura) del dueño: su cuarentena o la falta de biblioteca también son 404.
  async function asOwner(intent, ownerId, fn) {
    try {
      return await libraryTx[intent](ownerId, fn);
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409) && error.code !== 'CATALOG_NATIVE_RULE') throw hidden();
      throw error;
    }
  }
  async function liveDoor(client, { ownerId, doorId }) {
    const door = (await client.query(DOOR_SQL, [ownerId, doorId, new Date(now())])).rows[0];
    if (!door) throw hidden();
    return door;
  }

  // ---------- POST /share/v1/open {token, visitor} ----------
  const open = op(async ({ token, visitor }, originHash) => {
    limit('open', originHash);
    const visitorHash = visitorHashOf(visitor);
    const ref = await resolve(token);
    // Ola 4: el nombre que se muestra del dueño es el @ de su perfil; sin perfil todavía, el de ownerNameOf.
    const { page, handle } = await asOwner('read', ref.ownerId, async ({ client, uid, ctx }) => {
      const door = await liveDoor(client, { ownerId: uid, doorId: ref.doorId });
      const rows = (await client.query(BEATS_SQL, [uid, ref.doorId, ctx.active_generation_id])).rows;
      if (!rows.length) throw hidden();
      const profile = (await client.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [uid])).rows[0];
      return { page: pageOf(door, rows), handle: profile ? profile.handle : null };
    });
    const firstArt = page.beats.filter((b) => b.hasArtwork).slice(0, PREFETCH_ARTWORK);
    const wanted = [{ beatId: page.beats[0].beatId, slotKey: 'MASTER' }, ...firstArt.map((b) => ({ beatId: b.beatId, slotKey: 'ARTWORK' }))];
    const [session, ownerName, prefetch] = await Promise.all([
      visitorDirect.reserve({ visitorHash, doorId: ref.doorId, originHash }).then((body) => ({ body }), (error) => ({ error })),
      Promise.resolve().then(() => handle || ownerNameOf(ref.ownerId)).catch(() => null),
      sharedMedia.issueSharedAccessMany({ ownerId: ref.ownerId, doorToken: token, items: wanted }),
    ]);
    const out = { page: { ...page, ...(page.downloads && { ownerId: shareOwnerRef(tokenHashOf(token), ref.ownerId) }), ownerName: typeof ownerName === 'string' && ownerName ? ownerName : null }, session: session.body ?? null,
      prefetch: prefetch.filter((i) => i.access).map((i) => ({ beatId: i.beatId, slot: i.slotKey, access: i.access })) };
    if (session.error) {
      // Sin arriendo la página se ve igual; el cliente vuelve a pedir la sesión pasado sessionRetryAfterMs.
      const e = session.error;
      const known = e instanceof CatalogAuthorityError && (e.status === 429 || e.status === 503);
      if (!known) log(`[share] open without session code=${String((e && (e.code || e.name)) || 'ERROR').slice(0, 40)}`);
      const ra = known && Number(e.detail && (e.detail.retryAfterMs ?? e.detail.retry_after_ms));
      out.sessionRetryAfterMs = Number.isFinite(ra) && ra > 0 ? ra : SESSION_RETRY_MS;
    }
    return out;
  });

  function pageOf(door, rows) {
    const downloadsOn = door.rights === 'LISTEN_DOWNLOAD';
    const beats = rows.map((r) => {
      const download = downloadsOn && (door.overrides === true || r.downloadable === true) && r.filename && r.plain_size !== null;
      return {
        beatId: r.beat_id, name: r.name, bpm: r.bpm, key: r.key, color: r.color, color2: r.color2, hasArtwork: r.has_artwork === true,
        files: download ? [{ slot: 'MASTER', filename: r.filename, mime: r.mime, plainSize: Number(r.plain_size) }] : [],
      };
    });
    return {
      kind: door.kind, title: door.kind === 'PACK' ? door.title : beats[0].name, expiresAt: iso(door.expires_at),
      downloads: beats.some((b) => b.files.length > 0), beats,
    };
  }


  // Ambos puntos de entrada comparten origen, cupos y secreto. Solo cambia cómo se valida la puerta.
  function sessionsFor(resolveDoor) {
    const session = op(async (input, originHash) => {
      limit('session', originHash);
      const visitorHash = visitorHashOf(input.visitor);
      const doorId = await resolveDoor(input);
      const { sessionId = null, tempAuthMetadata = null, rebind } = input;
      return visitorDirect.session({ visitorHash, sessionId, tempAuthMetadata, rebind: rebind === true, doorId, originHash });
    });
    // El secreto basta para soltar incluso un arriendo cuya puerta ya se cerró.
    const stop = op(async ({ visitor, sessionId }) => visitorDirect.stop({ visitorHash: visitorHashOf(visitor), sessionId }));
    const report = op(async (input, originHash) => {
      const visitorHash = visitorHashOf(input.visitor);
      const { sessionId, code, retryAfterMs } = input;
      if (code !== 'FLOOD_WAIT') throw inputInvalid('CODE');
      if (!Number.isFinite(retryAfterMs)) throw inputInvalid('RETRY_AFTER');
      limit('report', visitorHash);
      await resolveDoor(input);
      return visitorDirect.reportFlood({ visitorHash, sessionId, retryAfterMs, originHash });
    });
    return { session, stop, report };
  }

  const { session, stop, report } = sessionsFor(async ({ token }) => {
    const ref = await resolve(token);
    await asOwner('read', ref.ownerId, ({ client, uid }) => liveDoor(client, { ownerId: uid, doorId: ref.doorId }));
    return ref.doorId;
  });

  // ---------- POST /share/v1/access {token, visitor, items: [{beatId, slot}] (1..24)} ----------
  const access = op(async ({ token, visitor, items }) => {
    const visitorHash = visitorHashOf(visitor);
    if (!Array.isArray(items) || items.length < 1 || items.length > ITEMS_MAX
      || !items.every((i) => i && typeof i === 'object' && isText(i.beatId) && typeof i.slot === 'string' && SLOT_RE.test(i.slot))) {
      throw inputInvalid('ITEMS', { max: ITEMS_MAX });
    }
    limit('accessVisitor', visitorHash, items.length);
    const ref = await resolve(token);
    limit('accessDoor', ref.doorId, items.length);
    const asked = items.filter((i) => PUBLIC_SLOTS.has(i.slot));
    const got = await sharedMedia.issueSharedAccessMany({ ownerId: ref.ownerId, doorToken: token, items: asked.map((i) => ({ beatId: i.beatId, slotKey: i.slot })) });
    let n = 0;
    return { items: items.map((i) => ({ beatId: i.beatId, slot: i.slot, access: PUBLIC_SLOTS.has(i.slot) ? got[n++].access : null })) };
  });

  // ---------- POST /share/v1/played y /share/v1/downloaded {token, visitor, beatId} ----------
  // Cuenta una reproducción (o una descarga) del beat en la puerta: una por visitante, beat y playedMs. La precarga de open no cuenta; una
  // descarga solo cuenta si la puerta deja descargar ese beat.
  const counter = (column) => op(async ({ token, visitor, beatId }) => {
    const visitorHash = visitorHashOf(visitor);
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    const ref = await resolve(token);
    const seenKey = `${column}|${visitorHash}|${ref.doorId}|${beatId}`;
    let first = false;
    try {
      return await asOwner('deriveWrite', ref.ownerId, async ({ client, uid, ctx }) => {
        const door = await liveDoor(client, { ownerId: uid, doorId: ref.doorId });
        const member = (await client.query(MEMBER_SQL, [uid, ref.doorId, beatId, ctx.active_generation_id])).rows[0];
        if (!member) throw hidden();
        if (column === 'downloads' && !(door.rights === 'LISTEN_DOWNLOAD' && (door.overrides === true || member.downloadable === true))) return { counted: false };
        first = lim.once(seenKey);
        if (first) await client.query(COUNT_SQL[column], column === 'plays' ? [uid, ref.doorId, new Date(now())] : [uid, ref.doorId]);
        return { counted: first };
      });
    } catch (error) {
      if (first) lim.forget(seenKey); // no se contó: el siguiente intento sí cuenta
      throw error;
    }
  });
  const played = counter('plays');
  const downloaded = counter('downloads');

  return Object.freeze({ open, sessionsFor, session, stop, report, access, played, downloaded });
}

module.exports = { VISITOR_RE, ITEMS_MAX, SHARE_LIMITS, createSharePublic };
