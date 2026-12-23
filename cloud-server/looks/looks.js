'use strict';
// Ola 8 · fase 1 · la foto de perfil por capas (DISENO-OLA8; migración 0110). Servicios sobre SQL; el HTTP está en looks/routes.js y
// la carga del catálogo, el relleno, los regalos y los códigos del dueño en operator/looks-cli.js.
//  - La foto de inicio se crea cuando la persona crea su perfil (start → look_start de 0110: fondo y silueta al azar entre los 48 tonos y
//    el Beta Hat). Antes no hay foto (created: false), pero la colección ya puede tener piezas (metas, códigos, regalos).
//  - Una pieza puesta es tuya y de su lugar (FKs de 0110); el fondo y la silueta no se quitan; a lo sumo 2 accesorios (trigger 0110).
//  - version es el ETag de /me: sube con cada cambio de lo puesto o de la colección (look_grant).
//  - El Inbox se inyecta (regalos y desbloqueos); este módulo no importa social/.
//  - Desbloqueos (0113): /me da al leerse lo que ya toca (las metas cumplidas con la medida única look_metric y la pieza del mes) y avisa
//    en el Inbox una vez por pieza (LOOK_UNLOCK). La Web enseña la pantalla de desbloqueo con las piezas nuevas (isNew) hasta que se ven.
//  - Invitaciones (dueño, 19-dic; 0111): cuentan al reclamar el link; el conteo es del mes (UTC) y los premios de 1, 3 y 10 rotan cada mes.

const crypto = require('crypto');
const { sharedTx } = require('../catalog/library-tx');
const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const { SLOTS, DRAW_ORDER, REQUIRED_SLOTS } = require('./catalog');

const USERS_MAX = 60;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I
const CODE_RE = /^[A-Z2-9]{6,24}$/;
const { normalizeHandle } = require('../catalog/handle-rules');
const INVITE_WINDOW_DAYS = 14; // solo una cuenta creada hace menos de esto puede reclamar una invitación
const isUserId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256;
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const conflict = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);

// El código como lo escribe una persona: sin espacios ni guiones, en mayúsculas. → null si no puede ser un código.
function normalizeCode(raw) {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  return CODE_RE.test(code) ? code : null;
}
const codeHash = (code) => crypto.createHash('sha256').update(`bg-look-code:${code}`).digest('hex');
function newCode(length = 10) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

const piece = (r) => ({ id: r.id, slot: r.slot, layer: SLOTS[r.slot], name: r.name, asset: JSON.parse(r.asset_json) });
const layersOf = (rows) => rows
  .sort((a, b) => DRAW_ORDER.indexOf(a.slot) - DRAW_ORDER.indexOf(b.slot))
  .map((r) => ({ slot: r.slot, itemId: r.id, asset: JSON.parse(r.asset_json) }));

const EQUIPPED_SQL = `SELECT p.user_id, p.slot, i.id, i.asset_json FROM look_profile_slots p JOIN look_items i ON i.id = p.item_id
  WHERE p.user_id = ANY($1::text[])`;
// Las fotos de esas cuentas con el cliente que se pase (pool o la transacción del llamador, p. ej. la página pública del perfil).
// → { [userId]: {layers} }; una cuenta sin foto no aparece.
async function looksInTx(queryable, userIds) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return {};
  const rows = (await queryable.query(EQUIPPED_SQL, [ids])).rows;
  const out = {};
  for (const id of ids) {
    const mine = rows.filter((r) => r.user_id === id);
    if (mine.length) out[id] = { layers: layersOf(mine) };
  }
  return out;
}
// unlocked_metric/target: la meta que la dio (source MILESTONE con source_ref = la meta, o INVITE_<meta>_<AAAA-MM> para los premios del mes).
const OWNED_SQL = `SELECT i.id, i.slot, i.name, i.asset_json, u.source, u.source_ref, u.granted_at, u.seen_at, m.metric AS unlocked_metric, m.target AS unlocked_target
  FROM look_user_items u JOIN look_items i ON i.id = u.item_id LEFT JOIN look_milestones m ON u.source = 'MILESTONE' AND m.id = u.source_ref
  WHERE u.user_id = $1 ORDER BY i.slot, i.sort, i.id`;
const INVITE_REF_RE = /^INVITE_([0-9]{1,3})_[0-9]{4}-[0-9]{2}$/;
// Por qué tienes una pieza que se gana haciendo algo (la Web lo dice al desbloquearla). → {metric, target} | null.
function unlockedBy(r) {
  if (r.unlocked_metric) return { metric: r.unlocked_metric, target: r.unlocked_target };
  const invite = r.source === 'MILESTONE' && typeof r.source_ref === 'string' ? INVITE_REF_RE.exec(r.source_ref) : null;
  if (invite) return { metric: 'INVITES_MONTH', target: Number(invite[1]) };
  if (r.source === 'SEASON') return { metric: 'SEASON', target: 1 };
  return null;
}
// Lo que ya te tocaba se da al leer /me (0113): las metas que ya cumples y la pieza del mes. Así ninguna cuenta depende de un relleno a mano.
const GRANT_DUE_SQL = 'SELECT look_reach_due($1) AS due, look_season_grant($1) AS season';
// Las piezas que aún no se avisaron. Se marcan avisadas todas; el Inbox avisa las de metas y temporadas (los regalos ya avisaron con
// LOOK_GIFT; lo de inicio, los códigos y la bienvenida no necesitan aviso).
const ANNOUNCE_SQL = `UPDATE look_user_items u SET announced_at = now() FROM look_items i
  WHERE i.id = u.item_id AND u.user_id = $1 AND u.announced_at IS NULL RETURNING u.item_id, u.source, i.name, i.slot, i.asset_json`;
const ANNOUNCED_SOURCES = new Set(['MILESTONE', 'SEASON']);
// Las metas que aún te dan algo, con sus piezas que te faltan y tu avance.
const LOCKED_SQL = `SELECT m.id, m.metric, m.target, i.id AS item_id, i.slot, i.name, i.asset_json FROM look_milestones m
  JOIN look_milestone_items mi ON mi.milestone_id = m.id JOIN look_items i ON i.id = mi.item_id AND i.state = 'ACTIVE'
  WHERE m.state = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM look_user_items u WHERE u.user_id = $1 AND u.item_id = i.id)
  ORDER BY m.sort, m.id, i.sort, i.id`;
// El avance de una meta con la misma medida con la que se regala (look_metric de 0113), hasta la meta.
const PROGRESS_SQL = 'SELECT look_metric($1, $2, $3) AS n';
// Tus invitaciones (de siempre y del mes en curso, UTC) y el mes. Un agregado sin GROUP BY: siempre una fila.
const INVITES_SQL = `SELECT (SELECT handle FROM catalog_public_profiles WHERE user_id = $1) AS handle,
    count(*) FILTER (WHERE joined_at IS NOT NULL)::int AS joined, count(*) FILTER (WHERE paid_at IS NOT NULL)::int AS paid,
    count(*) FILTER (WHERE joined_at >= look_month_start(now()))::int AS joined_month,
    count(*) FILTER (WHERE joined_at IS NULL)::int AS pending, look_invite_qualify_beats() AS qualify_beats,
    (SELECT count(*)::int FROM referral_rewards r WHERE r.inviter_id = $1 AND r.state IN ('PENDING', 'GRANTED')) AS months_earned,
    to_char(look_month_start(now()) AT TIME ZONE 'UTC', 'YYYY-MM') AS month, look_month_start(now()) + interval '1 month' AS resets_at
  FROM look_invites WHERE inviter_id = $1`;
// Los premios de este mes (0111 look_invite_picks) y si ya los tienes.
const INVITE_TIERS_SQL = `SELECT p.target, i.id, i.slot, i.name, i.asset_json,
    EXISTS (SELECT 1 FROM look_user_items u WHERE u.user_id = $1 AND u.item_id = i.id) AS owned
  FROM look_invite_picks(now()) p JOIN look_items i ON i.id = p.item_id AND i.state = 'ACTIVE' ORDER BY p.target`;

function createLooks({ pool, inbox = null, limits = null } = {}) {
  const tx = (fn) => sharedTx(pool, 'looks', fn);

  // Tu foto, tu colección y lo que puedes desbloquear. Sin perfil creado: created false, sin capas; la colección y las metas igual.
  async function readMe(client, userId) {
    await client.query(GRANT_DUE_SQL, [userId]);
    for (const r of (await client.query(ANNOUNCE_SQL, [userId])).rows) {
      if (inbox && ANNOUNCED_SOURCES.has(r.source)) {
        await inbox.notify(client, { userId, kind: 'LOOK_UNLOCK', refId: r.item_id, subject: { itemId: r.item_id, name: r.name, slot: r.slot, asset: JSON.parse(r.asset_json) } });
      }
    }
    const profile = (await client.query('SELECT version::text AS version, finished_at FROM look_profiles WHERE user_id = $1', [userId])).rows[0];
    const equippedRows = profile ? (await client.query(EQUIPPED_SQL, [[userId]])).rows : [];
    const items = (await client.query(OWNED_SQL, [userId])).rows.map((r) => ({ ...piece(r), source: r.source, unlockedBy: unlockedBy(r), grantedAt: iso(r.granted_at),
      isNew: r.seen_at === null }));
    const byMilestone = new Map();
    for (const r of (await client.query(LOCKED_SQL, [userId])).rows) {
      if (!byMilestone.has(r.id)) byMilestone.set(r.id, { milestoneId: r.id, metric: r.metric, target: r.target, items: [] });
      byMilestone.get(r.id).items.push(piece({ ...r, id: r.item_id }));
    }
    const locked = [];
    for (const m of byMilestone.values()) {
      locked.push({ ...m, progress: (await client.query(PROGRESS_SQL, [userId, m.metric, m.target])).rows[0].n });
    }
    // Invitaciones del mes: los premios de este mes que aún no tienes también son candados (se reinician el día 1, UTC).
    const inv = (await client.query(INVITES_SQL, [userId])).rows[0];
    const resetsAt = iso(inv.resets_at);
    const tiers = (await client.query(INVITE_TIERS_SQL, [userId])).rows.map((r) => ({ target: r.target, item: piece(r), owned: r.owned }));
    for (const t of tiers) {
      if (!t.owned) locked.push({ milestoneId: `INVITE_${t.target}`, metric: 'INVITES_MONTH', target: t.target, progress: Math.min(inv.joined_month, t.target), resetsAt, items: [t.item] });
    }
    // Tu link de invitación y cuántas cuentan (solo con perfil creado: se ve en Edit profile, junto a los candados).
    // El link es tu @ (handle de tu perfil público); sin @ todavía, handle null y la Web no muestra el link.
    // pending: quienes entraron con tu link y aún no cuentan (0112: cuentan con el correo verificado y 5 beats subidos).
    // monthsEarned: meses gratis ganados (0115: uno por cada invitada que pagó, tope 12 al año).
    const invite = profile ? { handle: inv.handle, joined: inv.joined, paid: inv.paid, month: inv.month, joinedThisMonth: inv.joined_month, resetsAt, tiers,
      pending: inv.pending, monthsEarned: inv.months_earned, qualify: { verifiedEmail: true, beats: inv.qualify_beats } } : null;
    // Sin perfil, la versión es 0 más las piezas que ya tiene, para que el ETag cambie cuando llega una.
    return {
      invite,
      created: Boolean(profile),
      // NONE: aún no toca «Create profile»; STARTED: ya tiene su foto pero no terminó la ventana (la Web retoma ahí); DONE.
      setup: !profile ? 'NONE' : profile.finished_at ? 'DONE' : 'STARTED',
      version: profile ? profile.version : `0.${items.length}`,
      layers: layersOf(equippedRows),
      equipped: Object.fromEntries(equippedRows.map((r) => [r.slot, r.id])),
      items,
      locked,
      newCount: items.filter((i) => i.isNew).length,
    };
  }
  async function me(userId) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    return tx((client) => readMe(client, userId));
  }
  // Crea tu perfil: sortea tu foto (una sola vez; repetir devuelve la misma, started false). Sin colores en el catálogo: 409 LOOKS_NOT_READY.
  async function start(userId) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    return tx(async (client) => {
      // La invitación con la que entraste ya contó al reclamarla (0111), no aquí.
      const started = (await client.query('SELECT look_start($1) AS s', [userId])).rows[0].s;
      const me = await readMe(client, userId);
      if (!me.created) throw conflict('LOOKS_NOT_READY', 'there are no starter colours yet');
      return { started, ...me };
    });
  }

  // Terminó la ventana de «Create profile» (idempotente). Sin perfil: 404.
  async function finish(userId) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    return tx(async (client) => {
      const r = await client.query('UPDATE look_profiles SET finished_at = coalesce(finished_at, now()) WHERE user_id = $1 RETURNING finished_at', [userId]);
      if (!r.rowCount) throw notFound('look');
      return { setup: 'DONE' };
    });
  }

  // Cambia lo puesto. changes: {SLOT: itemId | null}; version: la que el cliente vio (si no es la actual, 409 LOOK_VERSION_CONFLICT).
  async function equip(userId, { version, changes } = {}) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    if (typeof version !== 'string' || !/^[1-9][0-9]{0,15}$/.test(version)) throw inputInvalid('VERSION');
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw inputInvalid('CHANGES');
    const entries = Object.entries(changes);
    if (!entries.length || entries.length > DRAW_ORDER.length) throw inputInvalid('CHANGES');
    for (const [slot, itemId] of entries) {
      if (!Object.hasOwn(SLOTS, slot)) throw inputInvalid('SLOT', { slot });
      if (itemId === null ? REQUIRED_SLOTS.includes(slot) : typeof itemId !== 'string') throw inputInvalid('ITEM', { slot });
    }
    return tx(async (client) => {
      const current = (await client.query('SELECT version::text AS version FROM look_profiles WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
      if (!current) throw notFound('look');
      if (current.version !== version) throw conflict('LOOK_VERSION_CONFLICT', 'the look changed; read it again', { version: current.version });
      for (const [slot, itemId] of entries) {
        if (itemId === null) {
          await client.query('DELETE FROM look_profile_slots WHERE user_id = $1 AND slot = $2', [userId, slot]);
          continue;
        }
        const owned = (await client.query(`SELECT 1 FROM look_user_items u JOIN look_items i ON i.id = u.item_id
          WHERE u.user_id = $1 AND u.item_id = $2 AND i.slot = $3`, [userId, itemId, slot])).rows[0];
        if (!owned) throw inputInvalid('ITEM_NOT_OWNED', { slot });
        await client.query(`INSERT INTO look_profile_slots(user_id, slot, item_id) VALUES ($1, $2, $3)
          ON CONFLICT (user_id, slot) DO UPDATE SET item_id = EXCLUDED.item_id`, [userId, slot, itemId]);
      }
      const accessories = (await client.query(`SELECT count(*)::int AS n FROM look_profile_slots WHERE user_id = $1
        AND slot IN ('NECK', 'EYES', 'EARS')`, [userId])).rows[0].n;
      if (accessories > 2) throw inputInvalid('TOO_MANY_ACCESSORIES', { max: 2 });
      const next = (await client.query('UPDATE look_profiles SET version = version + 1, updated_at = now() WHERE user_id = $1 RETURNING version::text AS version', [userId])).rows[0].version;
      const rows = (await client.query(EQUIPPED_SQL, [[userId]])).rows;
      return { version: next, layers: layersOf(rows), equipped: Object.fromEntries(rows.map((r) => [r.slot, r.id])) };
    });
  }

  // Las piezas nuevas ya se vieron (el punto en la foto se apaga). Idempotente.
  async function markSeen(userId) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    return tx(async (client) => {
      const n = (await client.query('UPDATE look_user_items SET seen_at = now() WHERE user_id = $1 AND seen_at IS NULL', [userId])).rowCount;
      if (n) await client.query('UPDATE look_profiles SET version = version + 1, updated_at = now() WHERE user_id = $1', [userId]);
      return { seen: n };
    });
  }

  // Canjea un código del dueño: una vez por cuenta, hasta sus usos, antes de que venza. Un código que no existe, venció o se agotó
  // responde lo mismo (404 CODE_NOT_FOUND), para no confirmar códigos. Con límites inyectados, cuenta los intentos.
  async function redeem(userId, rawCode) {
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    if (limits) await limits.consume('lookCode', userId);
    const code = normalizeCode(rawCode);
    const missing = new CatalogQueryError('CODE_NOT_FOUND', 404, 'code is not valid', {});
    if (!code) throw missing;
    const hash = codeHash(code);
    return tx(async (client) => {
      const c = (await client.query(`SELECT c.item_id, c.uses, c.max_uses, (c.expires_at IS NOT NULL AND c.expires_at <= now()) AS expired
        FROM look_codes c JOIN look_items i ON i.id = c.item_id AND i.state = 'ACTIVE' WHERE c.code_hash = $1 FOR UPDATE OF c`, [hash])).rows[0];
      if (!c || c.expired) throw missing;
      const done = (await client.query('INSERT INTO look_code_redemptions(code_hash, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [hash, userId])).rowCount === 0;
      if (done) return { itemId: c.item_id, granted: false };
      if (c.uses >= c.max_uses) throw missing;
      await client.query('UPDATE look_codes SET uses = uses + 1 WHERE code_hash = $1', [hash]);
      const granted = (await client.query("SELECT look_grant($1, $2, 'CODE', $3) AS g", [userId, c.item_id, hash.slice(0, 16)])).rows[0].g;
      return { itemId: c.item_id, granted };
    });
  }

  // Entraste con el link de alguien (su @): guarda la invitación por su id; cuenta cuando tienes el correo verificado y 5 beats subidos (0112, dueño 19-dic 17:20 UTC), en el mes
  // en que lo cumples; tu invitador recibe entonces los premios de ese mes que alcanzó. Solo una cuenta nueva (menos de 14 días), una por cuenta,
  // nunca a ti mismo. Un @ que no existe → 404 INVITE_NOT_FOUND; uno que no aplica → 409 INVITE_NOT_VALID.
  async function claimInvite(userId, rawCode) { // rawCode: el @ del link
    if (!isUserId(userId)) throw inputInvalid('USER_ID');
    if (limits) await limits.consume('lookCode', userId);
    const handle = typeof rawCode === 'string' ? normalizeHandle(rawCode.trim().replace(/^@/, '')) : null;
    if (!handle) throw new CatalogQueryError('INVITE_NOT_FOUND', 404, 'invite is not valid', {});
    return tx(async (client) => {
      const inviter = (await client.query('SELECT user_id FROM catalog_public_profiles WHERE handle = $1', [handle])).rows[0];
      if (!inviter) throw new CatalogQueryError('INVITE_NOT_FOUND', 404, 'invite is not valid', {});
      const fresh = (await client.query(`SELECT 1 FROM users u WHERE u.id = $1 AND u.provisional_id IS NULL
        AND u.created_at > now() - make_interval(days => $2)`, [userId, INVITE_WINDOW_DAYS])).rows[0];
      if (inviter.user_id === userId || !fresh) throw conflict('INVITE_NOT_VALID', 'this account cannot use an invite');
      // 0112 (dueño, 19-dic): el reclamo se guarda y cuenta cuando la cuenta tiene el correo verificado y 5 beats subidos (si ya los
      // tiene, ahora mismo; si no, al cumplirlos, desde los triggers de 0112).
      const claimed = (await client.query(`INSERT INTO look_invites(invitee_id, inviter_id) VALUES ($1, $2)
        ON CONFLICT (invitee_id) DO NOTHING`, [userId, inviter.user_id])).rowCount === 1;
      if (claimed) await client.query('SELECT look_invite_qualify($1)', [userId]);
      const counted = claimed && (await client.query('SELECT joined_at IS NOT NULL AS c FROM look_invites WHERE invitee_id = $1', [userId])).rows[0].c;
      // 0115: quien entra con un link recibe 1 mes de Producer, una vez por cuenta.
      const freeMonth = claimed && (await client.query('SELECT referral_welcome($1) AS given', [userId])).rows[0].given;
      return { claimed, counted, freeMonth };
    });
  }

  // Las fotos de otras cuentas, para dibujarlas (perfil, People, Inbox, la cara del dueño). Son públicas como la foto de hoy: solo capas.
  // → { [userId]: {layers} }; una cuenta sin foto no aparece (la Web dibuja la inicial).
  async function looksOf(userIds) {
    if (!Array.isArray(userIds) || userIds.length > USERS_MAX || !userIds.every(isUserId)) throw inputInvalid('USER_IDS', { max: USERS_MAX });
    return looksInTx(pool, userIds);
  }

  // ---------- órdenes del dueño de BeatGaler (operator/looks-cli.js), cada una en la transacción que pasa la CLI ----------

  // Regala una pieza a una cuenta y la avisa en su Inbox. → { granted } (false: ya la tenía; sin aviso).
  async function giftInTx(client, { userId, itemId, note = null }) {
    if (!isUserId(userId) || typeof itemId !== 'string') throw inputInvalid('GIFT');
    const item = (await client.query("SELECT id, name, slot, asset_json FROM look_items WHERE id = $1 AND state = 'ACTIVE'", [itemId])).rows[0];
    if (!item) throw notFound('item');
    const granted = (await client.query("SELECT look_grant($1, $2, 'GIFT', $3) AS g", [userId, itemId, note])).rows[0].g;
    if (granted && inbox) {
      await inbox.notify(client, { userId, kind: 'LOOK_GIFT', refId: itemId, subject: { itemId, name: item.name, slot: item.slot, asset: JSON.parse(item.asset_json) } });
      await client.query('UPDATE look_user_items SET announced_at = now() WHERE user_id = $1 AND item_id = $2', [userId, itemId]);
    }
    return { granted };
  }

  // Crea un código para una pieza. → { code } (se muestra una sola vez; solo se guarda su hash).
  async function createCodeInTx(client, { itemId, maxUses, expiresAt = null, note = null }) {
    if (typeof itemId !== 'string' || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100000) throw inputInvalid('CODE');
    if (expiresAt !== null && Number.isNaN(Date.parse(expiresAt))) throw inputInvalid('EXPIRES_AT');
    const item = (await client.query("SELECT id FROM look_items WHERE id = $1 AND state = 'ACTIVE'", [itemId])).rows[0];
    if (!item) throw notFound('item');
    const code = newCode();
    await client.query('INSERT INTO look_codes(code_hash, item_id, max_uses, expires_at, note) VALUES ($1, $2, $3, $4, $5)',
      [codeHash(code), itemId, maxUses, expiresAt, note]);
    return { code };
  }

  // Los tonos del sorteo y las piezas dibujadas activas, para la Web: el muro de fotos de ejemplo y la ruleta de «Create profile».
  // Solo datos públicos del catálogo (nada de ninguna cuenta). → { tones:[{tone, background, silhouette}], pieces:[Item] }
  async function palette() {
    // Las piezas de temporada de otros meses no salen (no se ven hasta tenerlas: DISENO-OLA8 §12); la de este mes sí.
    const rows = (await pool.query(`SELECT id, slot, name, asset_json, tone, starter FROM look_items i WHERE state = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM look_seasons s WHERE s.item_id = i.id AND s.month <> (look_month_start(now()) AT TIME ZONE 'UTC')::date)
      ORDER BY sort, id`)).rows;
    const tones = new Map();
    for (const r of rows) {
      if (!r.starter || !r.tone || !['BACKGROUND', 'SILHOUETTE'].includes(r.slot)) continue;
      const color = JSON.parse(r.asset_json).color;
      if (!tones.has(r.tone)) tones.set(r.tone, { tone: r.tone, background: null, silhouette: null });
      tones.get(r.tone)[r.slot === 'BACKGROUND' ? 'background' : 'silhouette'] = color;
    }
    const pieces = rows.filter((r) => !r.starter && !['BACKGROUND', 'SILHOUETTE'].includes(r.slot)).map(piece);
    return { tones: [...tones.values()].filter((t) => t.background && t.silhouette), pieces };
  }

  return Object.freeze({ me, start, finish, equip, markSeen, redeem, claimInvite, looksOf, palette, giftInTx, createCodeInTx });
}

// ---------- carga del catálogo y relleno (operator/looks-cli.js, en la transacción de la CLI) ----------

// Deja look_items, las metas, la rotación de invitaciones y las temporadas como dice el catálogo (looks/catalog.js parseCatalog). Una pieza que ya no está
// en el archivo queda RETIRED (quien la tiene la conserva). → resumen {added, updated, retired, milestones, invites, seasons}.
async function syncCatalogInTx(client, { items, milestones, invites = null, seasons = [] }) {
  const before = new Map((await client.query('SELECT id, slot, name, asset_json, tone, starter, welcome, state, sort FROM look_items')).rows.map((r) => [r.id, r]));
  const summary = { added: [], updated: [], retired: [], milestones: milestones.map((m) => m.id) };
  for (const it of items) {
    const prev = before.get(it.id);
    const state = it.retired ? 'RETIRED' : 'ACTIVE';
    if (prev && prev.slot !== it.slot) throw inputInvalid('ITEM_SLOT_CHANGED', { itemId: it.id });
    if (!prev) summary.added.push(it.id);
    else if (prev.name !== it.name || prev.asset_json !== it.assetJson || prev.starter !== it.starter || prev.welcome !== it.welcome || prev.state !== state || prev.sort !== it.sort
      || prev.tone !== it.tone) summary.updated.push(it.id);
    await client.query(`INSERT INTO look_items(id, slot, name, asset_json, tone, starter, welcome, state, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, asset_json = EXCLUDED.asset_json, tone = EXCLUDED.tone, starter = EXCLUDED.starter,
        welcome = EXCLUDED.welcome, state = EXCLUDED.state, sort = EXCLUDED.sort, updated_at = now()`,
    [it.id, it.slot, it.name, it.assetJson, it.tone, it.starter, it.welcome, state, it.sort]);
  }
  const inFile = new Set(items.map((i) => i.id));
  for (const [id, prev] of before) {
    if (inFile.has(id) || prev.state === 'RETIRED') continue;
    await client.query("UPDATE look_items SET state = 'RETIRED', starter = false, welcome = false, updated_at = now() WHERE id = $1", [id]);
    summary.retired.push(id);
  }
  for (const m of milestones) {
    await client.query(`INSERT INTO look_milestones(id, metric, target, state, sort) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (id) DO UPDATE SET metric = EXCLUDED.metric, target = EXCLUDED.target, state = EXCLUDED.state, sort = EXCLUDED.sort`,
    [m.id, m.metric, m.target, m.retired ? 'RETIRED' : 'ACTIVE', m.sort]);
    await client.query('DELETE FROM look_milestone_items WHERE milestone_id = $1', [m.id]);
    for (const itemId of m.items) await client.query('INSERT INTO look_milestone_items(milestone_id, item_id) VALUES ($1, $2)', [m.id, itemId]);
  }
  await client.query("UPDATE look_milestones SET state = 'RETIRED' WHERE NOT (id = ANY($1::text[]))", [milestones.map((m) => m.id)]);
  // La rotación de premios por invitar (0111): se reemplaza entera. Sin la sección, no hay premios del mes.
  await client.query('DELETE FROM look_invite_tiers');
  if (invites) {
    await client.query(`INSERT INTO look_invite_settings(singleton, epoch) VALUES (true, $1::date)
      ON CONFLICT (singleton) DO UPDATE SET epoch = EXCLUDED.epoch`, [`${invites.epoch}-01`]);
    for (const t of invites.tiers) {
      for (const [pos, itemId] of t.items.entries()) await client.query('INSERT INTO look_invite_tiers(target, pos, item_id) VALUES ($1, $2, $3)', [t.target, pos, itemId]);
    }
  } else await client.query('DELETE FROM look_invite_settings');
  summary.invites = invites ? { epoch: invites.epoch, tiers: Object.fromEntries(invites.tiers.map((t) => [t.target, t.items.length])) } : null;
  // Las piezas de temporada (0113): también se reemplazan enteras. Quien ya recibió la de un mes la conserva.
  await client.query('DELETE FROM look_seasons');
  for (const season of seasons) await client.query('INSERT INTO look_seasons(month, item_id) VALUES ($1::date, $2)', [`${season.month}-01`, season.item]);
  summary.seasons = Object.fromEntries(seasons.map((season) => [season.month, season.item]));
  return summary;
}

// Pone al día las cuentas que ya existían: las piezas de bienvenida (el Beta Hat, puesto si su lugar está libre) a quien ya creó su perfil
// y las metas ya cumplidas (look_reach_due de 0113, la misma regla que la subida y /me), con perfil o sin él. Desde 0113 /me ya da lo que
// toca al leerse, así que esto solo adelanta lo de quien no ha vuelto a entrar. Nadie recibe su foto sin crear su perfil. Idempotente.
// → {welcome, milestones}.
async function backfillInTx(client) {
  const welcome = (await client.query(`WITH g AS (
      SELECT p.user_id, i.id, i.slot, look_grant(p.user_id, i.id, 'WELCOME', NULL) AS added FROM look_profiles p
      CROSS JOIN look_items i WHERE i.welcome AND i.state = 'ACTIVE'
        AND NOT EXISTS (SELECT 1 FROM look_user_items u WHERE u.user_id = p.user_id AND u.item_id = i.id))
    SELECT count(*) FILTER (WHERE added)::int AS n FROM g`)).rows[0].n;
  await client.query(`INSERT INTO look_profile_slots(user_id, slot, item_id) SELECT u.user_id, i.slot, i.id FROM look_user_items u
    JOIN look_items i ON i.id = u.item_id JOIN look_profiles p ON p.user_id = u.user_id
    WHERE u.source = 'WELCOME' AND i.welcome AND i.state = 'ACTIVE' ON CONFLICT (user_id, slot) DO NOTHING`);
  const milestones = (await client.query(`SELECT coalesce(sum(look_reach_due(u.id)), 0)::int AS n FROM users u
    WHERE u.provisional_id IS NULL`)).rows[0].n;
  return { welcome, milestones };
}

module.exports = { createLooks, syncCatalogInTx, backfillInTx, looksInTx, normalizeCode, codeHash, newCode, USERS_MAX, INVITE_WINDOW_DAYS };
