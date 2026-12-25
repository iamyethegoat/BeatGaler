'use strict';
// Cajones compartidos y arriendos de sesión (ADR-0005). Solo SQL: sin anillo de claves ni Telegram; el worker usa las funciones
// de módulo. Un cajón es un canal que guarda los bytes cifrados de muchas bibliotecas; un arriendo ata una sesión del navegador a un bot.
//  - Cajón de escritura: el OPEN menos cargado de la única familia ACTIVE. Los contadores se suben al confirmar (recordStored).
//  - Arriendo: cada arriendo nuevo toma el bot elegible menos ocupado; la renovación conserva el bot mientras siga elegible y, si deja de
//    serlo, da un arriendo nuevo que sustituye al viejo (handover). Vivo = RESERVED|ACTIVE con expires_at futuro; no hay barrido.
//  - El dueño de un arriendo es (user_id, web_session_hash): cualquier otra sesión recibe 409 SESSION_LEASE_INVALID. Una reserva nueva
//    reutiliza la reserva (RESERVED, aún sin vincular) de ese par si su bot sigue elegible; un arriendo ya vinculado (ACTIVE) es de la pestaña
//    que lo vinculó y nunca se entrega a otra. Si no, nace otro, hasta USER_LEASES_MAX vivos por usuario (429).
//  - Con principal 'VISITOR' la instancia arrienda bots VISITOR (solo leen) a visitantes sin cuenta, con su propio cerrojo y los topes
//    de VISITOR_CAPS por visitante, origen, puerta y bot. Un visitante nunca recibe un bot TRANSPORT ni una cuenta un VISITOR (también en SQL).
const crypto = require('crypto');
const { requireUserId } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { HASH_RE, requireMatch } = require('./inputs');
const { sharedTx } = require('./library-tx');

const LEASE_LOCK_KEY = 0x42474458;
const VISITOR_LOCK_KEY = 0x42474459;
const RESERVE_TTL_MS = 120_000;
const PREWARM_MAX = 50;
// Arriendos vivos por usuario como mucho (todas sus sesiones web juntas): sin tope, una cuenta podría llenar el cupo de todos los bots.
const USER_LEASES_MAX = 8;
// Arriendos vivos de visitante como mucho (perBot, por mediciones con Telegram real de prueba). Con 4 bots VISITOR caben 600 a la vez:
//  - perOrigin 150: miles de teléfonos salen por la misma IP de su compañía; aun así, un origen no pasa de la cuarta parte.
//  - perDoor 400: un perfil o pack con éxito usa dos tercios; los otros 200 quedan siempre para el resto.
const VISITOR_CAPS = Object.freeze({ perVisitor: 2, perOrigin: 150, perDoor: 400, perBot: 150 });
// Una reserva de visitante no espera su turno más que esto: quien la pidió ya se habrá ido o lo repetirá.
const TURN_MAX_MS = 10_000;
// Y no esperan más de estas a la vez: las que caben en los cuatro bots.
const TURNS_MAX = 600;
const BUSY_RETRY_MS = 5000;
// Espera de flood de un bot VISITOR como mucho (el quórum de informes vive en visitor-direct.js).
const VISITOR_FLOOD_MAX_MS = 300_000;
const SESSION_RE = /^ds-[0-9a-f-]{36}$/;
const DOOR_RE = /^door-[0-9a-f-]{36}$/;
const BOT_ID_MAX = 128;

// La única regla de elegibilidad de un bot (alias b): el papel pedido, familia ACTIVE, sin cuarentena, rotación ni espera de flood, permitido
// por la activación nativa (si existe) y miembro ACTIVE de todos los cajones OPEN o SEALED de su familia.
const ROLES = Object.freeze({ USER: 'TRANSPORT', VISITOR: 'VISITOR' });
function eligibleBotSql(role) {
  if (!Object.values(ROLES).includes(role)) throw new Error(`eligibleBotSql: unknown role ${role}`);
  return `(b.role = '${role}' AND NOT b.quarantined AND NOT b.rotation_pending
    AND coalesce(b.flood_until, '-infinity'::timestamptz) < now()
    AND EXISTS (SELECT 1 FROM transport_drawer_families ef WHERE ef.family_id = b.family_id AND ef.state = 'ACTIVE')
    AND (NOT EXISTS (SELECT 1 FROM catalog_native_activation)
      OR EXISTS (SELECT 1 FROM catalog_native_activation ea WHERE ea.transport_bot_ids::jsonb ? b.id))
    AND NOT EXISTS (SELECT 1 FROM transport_drawers ed
      WHERE ed.family_id = b.family_id AND ed.state IN ('OPEN', 'SEALED')
        AND NOT EXISTS (SELECT 1 FROM transport_drawer_members em
          WHERE em.drawer_id = ed.drawer_id AND em.bot_id = b.id AND em.state = 'ACTIVE')))`;
}
const ELIGIBLE_BOT_SQL = eligibleBotSql('TRANSPORT');
// Arriendos vivos de b en el instante `at` (un parámetro, o now() de SQL).
const LIVE_SQL = (l, at) => `${l}.status IN ('RESERVED', 'ACTIVE') AND ${l}.expires_at > ${at}`;
const liveLeasesSql = (at) => `(SELECT count(*) FROM direct_session_leases l WHERE l.bot_id = b.id AND ${LIVE_SQL('l', at)})::int`;
const ACTIVE_FAMILIES_SQL = "(SELECT count(*) FROM transport_drawer_families WHERE state = 'ACTIVE')::int";
const OPEN_DRAWERS_SQL = `transport_drawers d
  JOIN transport_drawer_families f ON f.family_id = d.family_id AND f.state = 'ACTIVE'
  WHERE d.state = 'OPEN'`;
const LEASE_COLS = 'session_id, user_id, bot_id, family_id, status, replaces, created_at, bound_at, expires_at, renewals';

const notReady = (reason, extra = {}) =>
  new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not ready', { reason, ...extra });
const leaseInvalid = (reason) => new CatalogQueryError('SESSION_LEASE_INVALID', 409, 'the session has no live lease', { reason });
const toLease = (r) =>
  Object.freeze({
    sessionId: r.session_id,
    userId: r.user_id,
    botId: r.bot_id,
    familyId: r.family_id,
    status: r.status,
    replaces: r.replaces,
    createdAt: r.created_at,
    boundAt: r.bound_at,
    expiresAt: r.expires_at,
    renewals: r.renewals,
  });

// ---------- funciones de módulo (también en el worker) ----------

// Cajón de las partes de una operación nueva: sin bloqueo; los contadores se mantienen al confirmar.
async function writeDrawerFor(client) {
  const r = (
    await client.query(`SELECT ${ACTIVE_FAMILIES_SQL} AS families, x.drawer_id, x.chat_id, x.family_id
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (SELECT d.drawer_id, d.chat_id, d.family_id FROM ${OPEN_DRAWERS_SQL}
        ORDER BY d.objects_count, d.drawer_id LIMIT 1) x ON true`)
  ).rows[0];
  if (r.families !== 1) throw notReady('NO_FAMILY', { families: r.families });
  if (!r.drawer_id) throw notReady('NO_OPEN_DRAWER');
  return { drawerId: r.drawer_id, chatId: r.chat_id, familyId: r.family_id };
}

// Objetos y bytes guardados (cifrados) por cajón, en la transacción del commit o de publishMain. Un chat que no es cajón no cuenta.
async function recordStored(client, items) {
  if (!Array.isArray(items)) throw inputInvalid('STORED');
  const byChat = new Map();
  for (const i of items) {
    if (
      !i ||
      typeof i.chatId !== 'string' ||
      !Number.isSafeInteger(i.objects) ||
      i.objects < 0 ||
      !Number.isSafeInteger(i.bytes) ||
      i.bytes < 0
    )
      throw inputInvalid('STORED');
    const s = byChat.get(i.chatId) || { chat_id: i.chatId, objects: 0, bytes: 0 };
    s.objects += i.objects;
    s.bytes += i.bytes;
    byChat.set(i.chatId, s);
  }
  if (!byChat.size) return;
  await client.query(
    `UPDATE transport_drawers d SET objects_count = d.objects_count + x.objects, bytes_count = d.bytes_count + x.bytes
      FROM jsonb_to_recordset($1::jsonb) AS x(chat_id text, objects bigint, bytes bigint) WHERE d.chat_id = x.chat_id`,
    [JSON.stringify([...byChat.values()])],
  );
}

// Bots que pueden leer o comprobar un cajón vivo (miembros ACTIVE, elegibles y fuera de flood), mejor primero: el que tiene un arriendo vivo
// (sesión en uso, autorización ya caliente), y entre ellos el menos ocupado; [] si el chat no es un cajón vivo o no tiene miembro listo.
async function memberBotsForChat(queryable, chatId) {
  const r = await queryable.query(
    `SELECT b.id FROM transport_drawers d
      JOIN transport_drawer_members m ON m.drawer_id = d.drawer_id AND m.state = 'ACTIVE' JOIN transport_bots b ON b.id = m.bot_id
      CROSS JOIN LATERAL (SELECT ${liveLeasesSql('now()')} AS live) k
      WHERE d.chat_id = $1 AND d.state IN ('OPEN', 'SEALED') AND ${ELIGIBLE_BOT_SQL}
      ORDER BY (k.live > 0) DESC, k.live, b.id`,
    [String(chatId)],
  );
  return r.rows.map((x) => x.id);
}

// ---------- arriendos de sesión ----------

// principal: 'USER' (cuentas, bots TRANSPORT) o 'VISITOR' (visitantes de una puerta, bots VISITOR, cerrojo y topes propios).
function createDrawers({
  pool = null,
  principal = 'USER',
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
  perBotCap = principal === 'VISITOR' ? VISITOR_CAPS.perBot : null,
  reserveTtlMs = RESERVE_TTL_MS,
  log = () => {},
} = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') throw new Error('createDrawers requires a pool');
  if (!Object.hasOwn(ROLES, principal)) throw new Error('createDrawers principal must be USER or VISITOR');
  if (perBotCap !== null && (!Number.isSafeInteger(perBotCap) || perBotCap < 1))
    throw new Error('createDrawers perBotCap must be a positive integer or null');
  if (!Number.isSafeInteger(reserveTtlMs) || reserveTtlMs < 1000) throw new Error('createDrawers reserveTtlMs must be at least 1000');
  // Cada llamada es una transacción corta; ninguna toca Telegram.
  const tx = (fn) => sharedTx(pool, 'drawers', fn);
  const visitor = principal === 'VISITOR';
  const lockKey = visitor ? VISITOR_LOCK_KEY : LEASE_LOCK_KEY;
  const ELIGIBLE = eligibleBotSql(ROLES[principal]);
  // Las reservas de visitante ya van de una en una por el cerrojo; aquí esperan su turno sin ocupar una conexión cada una: una avalancha de
  // visitas no deja sin conexiones al resto de la aplicación.
  let turn = Promise.resolve();
  let waiting = 0;
  const tooMany = () => busy('QUEUE', 'too many people are arriving at once');
  const inTurn = async (fn) => {
    if (waiting >= TURNS_MAX) throw tooMany();
    waiting += 1;
    const askedAt = performance.now();
    const mine = turn
      .then(() => {
        if (performance.now() - askedAt > TURN_MAX_MS) throw tooMany();
        return fn();
      })
      .finally(() => {
        waiting -= 1;
      });
    turn = mine.catch(() => {});
    return mine;
  };
  const busy = (reason, message) =>
    new CatalogQueryError(visitor ? 'SHARE_BUSY' : 'TRANSFER_BUSY', 503, message, { reason, retryAfterMs: BUSY_RETRY_MS });

  function checkOwner({ userId, webSessionHash }) {
    const uid = requireUserId(userId);
    requireMatch(webSessionHash, HASH_RE, 'WEB_SESSION');
    return uid;
  }
  function checkSession(sessionId) {
    if (sessionId === null || sessionId === undefined) throw leaseInvalid('NO_SESSION');
    requireMatch(sessionId, SESSION_RE, 'SESSION_ID');
    return sessionId;
  }
  // El arriendo de esta sesión, bloqueado, con su vida y la elegibilidad de su bot en `at`. Ajeno o desconocido → el mismo 409.
  async function ownedLease(client, { uid, webSessionHash, sessionId }, at, lock) {
    const r = (
      await client.query(
        `SELECT ${LEASE_COLS}, web_session_hash, door_id, origin_hash, (status IN ('RESERVED', 'ACTIVE') AND expires_at > $2) AS live,
            EXISTS (SELECT 1 FROM transport_bots b WHERE b.id = l.bot_id AND ${ELIGIBLE}) AS eligible
          FROM direct_session_leases l WHERE session_id = $1 AND principal = '${principal}' ${lock}`,
        [sessionId, at],
      )
    ).rows[0];
    if (!r || r.user_id !== uid || r.web_session_hash !== webSessionHash) throw leaseInvalid('UNKNOWN');
    if (!r.live) throw leaseInvalid('NOT_LIVE');
    return r;
  }

  // Bot para un arriendo nuevo, bajo el cerrojo de arriendos (lockKey). Orden: el preferido, el de menos arriendos vivos, uno ya precalentado, el id.
  async function pickBot(client, at, { preferBotId = null, warmBotIds = [] } = {}) {
    const r = (
      await client.query(
        `WITH cand AS (SELECT b.id, b.family_id, ${liveLeasesSql('$1')} AS live FROM transport_bots b
            WHERE ${ELIGIBLE})
          SELECT ${ACTIVE_FAMILIES_SQL} AS families, (SELECT count(*) FROM ${OPEN_DRAWERS_SQL})::int AS open_drawers,
            (SELECT count(*) FROM cand)::int AS eligible, c.id, c.family_id
          FROM (SELECT 1) AS one
          LEFT JOIN LATERAL (SELECT id, family_id, live FROM cand
            WHERE $2::int IS NULL OR live < $2::int ORDER BY (id = $3::text) IS TRUE DESC, live, (id = ANY($4::text[])) DESC, id
            LIMIT 1) c ON true`,
        [at, perBotCap, preferBotId, warmBotIds],
      )
    ).rows[0];
    if (r.families !== 1) throw notReady('NO_FAMILY', { families: r.families });
    if (!r.open_drawers) throw notReady('NO_OPEN_DRAWER');
    if (!r.eligible) throw notReady('NO_ELIGIBLE_BOT');
    if (!r.id) {
      log(`[drawers] ${principal} lease refused: every eligible bot holds ${perBotCap} live leases`);
      throw busy('BOT_CAP', 'every transport bot is busy');
    }
    return r;
  }
  async function insertReserved(client, at, { uid, webSessionHash, bot, replaces = null, doorId = null, originHash = null }) {
    const sessionId = `ds-${String(randomUUID()).toLowerCase()}`;
    if (!SESSION_RE.test(sessionId)) throw new Error('randomUUID returned an invalid id');
    return toLease(
      (
        await client.query(
          `INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, replaces,
            created_at, expires_at, principal, door_id, origin_hash)
            VALUES ($1, $2, $3, $4, $5, 'RESERVED', $6, $7, $8, '${principal}', $9, $10) RETURNING ${LEASE_COLS}`,
          [sessionId, uid, webSessionHash, bot.id, bot.family_id, replaces, at, new Date(at.getTime() + reserveTtlMs), doorId, originHash],
        )
      ).rows[0],
    );
  }

  // 503 DRAWERS_NOT_READY si falta la familia, un cajón OPEN o un bot elegible. Solo en la provisión.
  async function assertReady() {
    const r = (
      await tx((client) =>
        client.query(`SELECT ${ACTIVE_FAMILIES_SQL} AS families, (SELECT count(*) FROM ${OPEN_DRAWERS_SQL})::int AS open_drawers,
          (SELECT count(*) FROM transport_bots b WHERE ${ELIGIBLE})::int AS eligible`),
      )
    ).rows[0];
    if (r.families !== 1) throw notReady('NO_FAMILY', { families: r.families });
    if (!r.open_drawers) throw notReady('NO_OPEN_DRAWER');
    if (!r.eligible) throw notReady('NO_ELIGIBLE_BOT');
  }

  // Cajones de la familia ACTIVE que una sesión puede leer; los OPEN también admiten escritura (nunca para un visitante). El primero escribible
  // es el de writeDrawerFor.
  async function liveDrawers() {
    const r = await tx((client) =>
      client.query(`SELECT d.chat_id, d.state FROM transport_drawers d
        JOIN transport_drawer_families f ON f.family_id = d.family_id AND f.state = 'ACTIVE'
        WHERE d.state IN ('OPEN', 'SEALED') ORDER BY (d.state = 'OPEN') DESC, d.objects_count, d.drawer_id`),
    );
    return r.rows.map((x) => ({ chatId: x.chat_id, writable: !visitor && x.state === 'OPEN' }));
  }

  // RESERVED durante reserveTtlMs: si nadie lo vincula, caduca solo (sin nonce). Si el par (usuario, sesión web) ya tiene una reserva
  // viva sin vincular con bot elegible (y es el preferido, si lo hay), se devuelve esa: aperturas repetidas no acumulan reservas. Si dos
  // pestañas reciben la misma, la primera que la vincula se la queda (bindLease) y la otra pide otra.
  // Visitante: lleva la puerta y el origen; reutiliza solo una reserva de la misma puerta y, si no, respeta VISITOR_CAPS: visitante u origen
  // al tope → 429 SESSION_LEASE_LIMIT; puerta o bot al tope → 503 SHARE_BUSY.
  async function reserveLease({ userId, webSessionHash, preferBotId = null, warmBotIds = [], doorId = null, originHash = null } = {}) {
    const uid = checkOwner({ userId, webSessionHash });
    if (visitor ? typeof doorId !== 'string' || !DOOR_RE.test(doorId) : doorId !== null) throw inputInvalid('DOOR_ID');
    if (visitor ? typeof originHash !== 'string' || !HASH_RE.test(originHash) : originHash !== null) throw inputInvalid('ORIGIN');
    if (preferBotId !== null && (typeof preferBotId !== 'string' || !preferBotId || preferBotId.length > BOT_ID_MAX))
      throw inputInvalid('PREFER_BOT');
    if (
      !Array.isArray(warmBotIds) ||
      warmBotIds.length > PREWARM_MAX ||
      warmBotIds.some((x) => typeof x !== 'string' || x.length > BOT_ID_MAX)
    )
      throw inputInvalid('WARM_BOTS');
    const reserve = () =>
      tx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);
        const at = now();
        const live = (where) =>
          `(SELECT count(*) FROM direct_session_leases u
            WHERE u.principal = '${principal}' AND ${where} AND ${LIVE_SQL('u', '$3')})::int`;
        const r = (
          await client.query(
            `SELECT ${LEASE_COLS},
              ${live('u.user_id = $1')} AS user_live ${visitor ? `, ${live('u.origin_hash = $6')} AS origin_live, ${live('u.door_id = $5')} AS door_live` : ''}
              FROM (SELECT 1) AS one
              LEFT JOIN LATERAL (SELECT ${LEASE_COLS} FROM direct_session_leases l
                WHERE l.principal = '${principal}' AND l.user_id = $1 AND l.web_session_hash = $2 AND l.status = 'RESERVED'
                  AND l.expires_at > $3 AND ($4::text IS NULL OR l.bot_id = $4) ${visitor ? 'AND l.door_id = $5' : ''}
                  AND EXISTS (SELECT 1 FROM transport_bots b WHERE b.id = l.bot_id AND ${ELIGIBLE})
                ORDER BY l.created_at DESC LIMIT 1) x ON true`,
            visitor ? [uid, webSessionHash, at, preferBotId, doorId, originHash] : [uid, webSessionHash, at, preferBotId],
          )
        ).rows[0];
        if (r.session_id) return toLease(r);
        const limit = (reason, max, message) =>
          new CatalogQueryError('SESSION_LEASE_LIMIT', 429, message, { reason, max, retryAfterMs: 30_000 });
        if (!visitor && r.user_live >= USER_LEASES_MAX)
          throw limit('USER_CAP', USER_LEASES_MAX, 'too many live transfer sessions for this account');
        if (visitor) {
          if (r.user_live >= VISITOR_CAPS.perVisitor)
            throw limit('VISITOR_CAP', VISITOR_CAPS.perVisitor, 'too many live sessions for this visitor');
          if (r.origin_live >= VISITOR_CAPS.perOrigin)
            throw limit('ORIGIN_CAP', VISITOR_CAPS.perOrigin, 'too many live sessions from this origin');
          if (r.door_live >= VISITOR_CAPS.perDoor) {
            log('[drawers] VISITOR lease refused: the door holds its live leases cap');
            throw busy('DOOR_CAP', 'too many people are listening to this link');
          }
        }
        return insertReserved(client, at, {
          uid,
          webSessionHash,
          bot: await pickBot(client, at, { preferBotId, warmBotIds }),
          doorId,
          originHash,
        });
      });
    return visitor ? inTurn(reserve) : reserve();
  }

  // RESERVED|ACTIVE → ACTIVE al vincular una clave temporal. Nunca acorta la vida: la clave anterior sigue valiendo hasta su caducidad. El
  // primer vínculo (`rebind` false) solo vale sobre una reserva: si otra pestaña ya la vinculó, 409 ALREADY_BOUND y esta pide otra reserva.
  // `rebind` true: la pestaña que lo vinculó renueva su clave (o vincula el arriendo de un relevo).
  async function bindLease({ userId, webSessionHash, sessionId, expiresAt, rebind = false } = {}) {
    const uid = checkOwner({ userId, webSessionHash });
    checkSession(sessionId);
    if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) throw inputInvalid('EXPIRES_AT');
    return tx(async (client) => {
      const at = now();
      const l = await ownedLease(client, { uid, webSessionHash, sessionId }, at, 'FOR UPDATE');
      if (!l.eligible) throw leaseInvalid('BOT_INELIGIBLE');
      if (!rebind && l.status === 'ACTIVE') throw leaseInvalid('ALREADY_BOUND');
      if (expiresAt <= at) throw inputInvalid('EXPIRES_AT');
      return toLease(
        (
          await client.query(
            `UPDATE direct_session_leases SET status = 'ACTIVE', bound_at = $2, expires_at = greatest(expires_at, $3),
              renewals = renewals + CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END WHERE session_id = $1 RETURNING ${LEASE_COLS}`,
            [sessionId, at, expiresAt],
          )
        ).rows[0],
      );
    });
  }

  // Comprobación de la renovación: el mismo arriendo si su bot sigue elegible; si no, el viejo pasa a REPLACED y nace otro RESERVED que lo sustituye.
  async function renewLease({ userId, webSessionHash, sessionId } = {}) {
    const uid = checkOwner({ userId, webSessionHash });
    checkSession(sessionId);
    return tx(async (client) => {
      const at = now();
      const l = await ownedLease(client, { uid, webSessionHash, sessionId }, at, 'FOR UPDATE');
      if (l.eligible) return { lease: toLease(l) };
      await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);
      const bot = await pickBot(client, at);
      await client.query("UPDATE direct_session_leases SET status = 'REPLACED', released_at = $2 WHERE session_id = $1", [sessionId, at]);
      const handover = await insertReserved(client, at, {
        uid,
        webSessionHash,
        bot,
        replaces: sessionId,
        doorId: l.door_id,
        originHash: l.origin_hash,
      });
      log(`[drawers] handover ${l.bot_id} -> ${handover.botId}`);
      return { handover };
    });
  }

  // Cierre de la sesión: idempotente; un arriendo ajeno, desconocido o ya vencido no cambia.
  async function releaseLease({ userId, webSessionHash, sessionId } = {}) {
    const uid = checkOwner({ userId, webSessionHash });
    checkSession(sessionId);
    const r = await tx(async (client) =>
      client.query(
        `UPDATE direct_session_leases SET status = 'RELEASED', released_at = $4
          WHERE session_id = $1 AND user_id = $2 AND web_session_hash = $3 AND principal = '${principal}'
            AND status IN ('RESERVED', 'ACTIVE') AND expires_at > $4`,
        [sessionId, uid, webSessionHash, now()],
      ),
    );
    return { released: r.rowCount === 1 };
  }

  // Dentro de la transacción del ticket: el arriendo ACTIVE, vigente y con bot elegible de esta sesión; FOR SHARE hasta el commit del ticket.
  // Un visitante nunca envía.
  async function leaseForTicket(client, { userId, webSessionHash, sessionId } = {}) {
    if (visitor) throw leaseInvalid('VISITOR');
    const uid = checkOwner({ userId, webSessionHash });
    checkSession(sessionId);
    const l = await ownedLease(client, { uid, webSessionHash, sessionId }, now(), 'FOR SHARE');
    if (l.status !== 'ACTIVE') throw leaseInvalid('NOT_BOUND');
    if (!l.eligible) throw leaseInvalid('BOT_INELIGIBLE');
    return toLease(l);
  }

  // Los n bots elegibles menos ocupados (precalentamiento de la autorización permanente).
  async function prewarmCandidates(n) {
    const limit = Math.max(0, Math.min(PREWARM_MAX, Math.floor(Number(n) || 0)));
    if (!limit) return [];
    const r = await tx((client) =>
      client.query(`SELECT b.id FROM transport_bots b WHERE ${ELIGIBLE} ORDER BY ${liveLeasesSql('$1')}, b.id LIMIT $2`, [now(), limit]),
    );
    return r.rows.map((x) => x.id);
  }

  // El arriendo vivo y propio de esta sesión (cualquier otro → el mismo 409): quien informa de un flood tiene que tener uno.
  async function liveLease({ userId, webSessionHash, sessionId } = {}) {
    const uid = checkOwner({ userId, webSessionHash });
    checkSession(sessionId);
    return toLease(await tx((client) => ownedLease(client, { uid, webSessionHash, sessionId }, now(), '')));
  }

  // Un bot de este papel en flood (el quórum de informes lo decide quien llama): deja de ser elegible hasta now() + la espera (tope
  // VISITOR_FLOOD_MAX_MS) y sus arriendos reciben relevo al renovar. Nunca acorta una espera ya puesta.
  async function markFlood({ botId, retryAfterMs } = {}) {
    if (typeof botId !== 'string' || !botId || botId.length > BOT_ID_MAX) throw inputInvalid('BOT_ID');
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) throw inputInvalid('RETRY_AFTER');
    const ms = Math.min(Math.ceil(retryAfterMs), VISITOR_FLOOD_MAX_MS);
    const r = await tx((client) =>
      client.query(
        `UPDATE transport_bots
          SET flood_until = greatest(coalesce(flood_until, '-infinity'::timestamptz),
            now() + make_interval(secs => $2::double precision / 1000))
          WHERE id = $1 AND role = '${ROLES[principal]}'`,
        [botId, ms],
      ),
    );
    if (r.rowCount === 1) log(`[drawers] flood ${botId} for ${ms} ms`);
    return { marked: r.rowCount === 1, retryAfterMs: ms };
  }

  return Object.freeze({
    principal,
    assertReady,
    liveDrawers,
    reserveLease,
    bindLease,
    renewLease,
    releaseLease,
    leaseForTicket,
    prewarmCandidates,
    liveLease,
    markFlood,
  });
}

module.exports = {
  LEASE_LOCK_KEY,
  VISITOR_LOCK_KEY,
  RESERVE_TTL_MS,
  USER_LEASES_MAX,
  VISITOR_CAPS,
  TURNS_MAX,
  ELIGIBLE_BOT_SQL,
  eligibleBotSql,
  writeDrawerFor,
  recordStored,
  memberBotsForChat,
  createDrawers,
};
