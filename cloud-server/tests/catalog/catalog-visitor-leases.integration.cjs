'use strict';
// Ola 3 · S4 — arriendos de visitante sobre PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`, solo CI): bots VISITOR para el
// visitante y nunca para el dueño, topes por visitante, origen, puerta y bot, renovación y relevo, flood con quórum de dos orígenes,
// Bootstrap de solo lectura, sin tickets y cerrojos que no se bloquean entre sí. Sin Telegram: la frontera de sesión es un doble.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const { seedDrawer, seedDrawerBots } = require('../helpers/catalog-file-keys.cjs');
const mig = require('../../postgres-migrations.js');
const { createDrawers, LEASE_LOCK_KEY, VISITOR_LOCK_KEY, VISITOR_CAPS } = require('../../catalog/drawers.js');
const { createVisitorDirect } = require('../../catalog/visitor-direct.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TRANSPORT = ['Bot20', 'Bot21'];
const VISITORS = ['Bot90', 'Bot91'];
const T0 = Date.parse('2026-12-16T10:00:00Z');
const code = (c, reason) => (e) => { assert.equal(e && e.code, c, `esperado ${c}, recibido ${e && e.code}: ${e && e.message}`); if (reason !== undefined) assert.equal(e.detail && e.detail.reason, reason); return true; };

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 12 });
  try {
    await mig.applyMigrations(pool);
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '[]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
    await seedDrawer(pool);
    await seedDrawerBots(pool, [...TRANSPORT, ...VISITORS]);
    await pool.query("UPDATE transport_bots SET role = 'VISITOR' WHERE id = ANY($1::text[])", [VISITORS]);
    await pool.query("UPDATE transport_drawer_members SET rights = 'READ_ONLY' WHERE bot_id = ANY($1::text[])", [VISITORS]);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
function clocked(pool, options = {}) {
  const clock = { t: T0 }; let n = 0;
  const now = () => new Date(clock.t);
  const randomUUID = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  return { clock, now, visitors: createDrawers({ pool, principal: 'VISITOR', now, randomUUID, ...options }), owners: createDrawers({ pool, now, randomUUID: () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}` }) };
}
const doorId = (n) => `door-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Visitante n que llega por la puerta d desde el origen o.
const visit = (n, { door = 1, origin = n } = {}) => ({ userId: `vs-${sha(`v${n}`).slice(0, 32)}`, webSessionHash: sha(`v${n}`), doorId: doorId(door), originHash: sha(`ip${origin}`) });
const owner = (u = 'u1') => ({ userId: u, webSessionHash: sha(`web-${u}`) });
const later = (clock, ms = 600_000) => new Date(clock.t + ms);

test('papel: el visitante recibe siempre un bot VISITOR y el dueño nunca; cajones de solo lectura para el visitante; ningún ticket para él', async () => {
  await withDb(async (pool) => {
    const { visitors, owners, clock } = clocked(pool);
    const vb = []; const ob = [];
    for (let i = 0; i < 6; i++) vb.push((await visitors.reserveLease(visit(i))).botId);
    for (let i = 0; i < 6; i++) ob.push((await owners.reserveLease(owner(`u${i}`))).botId);
    assert.deepEqual([...new Set(vb)].sort(), VISITORS);
    assert.deepEqual([...new Set(ob)].sort(), TRANSPORT);
    assert.deepEqual(await visitors.prewarmCandidates(10), VISITORS);
    assert.deepEqual(await owners.prewarmCandidates(10), TRANSPORT);
    assert.ok((await visitors.liveDrawers()).every((d) => d.writable === false));
    assert.ok((await owners.liveDrawers()).some((d) => d.writable));
    const rows = (await pool.query('SELECT principal, door_id, origin_hash, user_id FROM direct_session_leases WHERE principal = $1 ORDER BY session_id LIMIT 1', ['VISITOR'])).rows[0];
    assert.deepEqual(rows, { principal: 'VISITOR', door_id: doorId(1), origin_hash: sha('ip0'), user_id: visit(0).userId });
    // sin bots VISITOR elegibles el visitante no cae a un TRANSPORT
    await pool.query("UPDATE transport_bots SET quarantined = true WHERE role = 'VISITOR'");
    await assert.rejects(visitors.reserveLease(visit(50)), code('DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'));
    await pool.query("UPDATE transport_bots SET quarantined = false");
    // un arriendo de visitante no emite tickets: ni por la instancia de visitante ni por la del dueño
    const v = visit(60);
    const l = await visitors.reserveLease(v);
    await visitors.bindLease({ ...v, sessionId: l.sessionId, expiresAt: later(clock) });
    await assert.rejects(visitors.leaseForTicket(pool, { ...v, sessionId: l.sessionId }), code('SESSION_LEASE_INVALID', 'VISITOR'));
    await assert.rejects(owners.leaseForTicket(pool, { ...v, sessionId: l.sessionId }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
    // ni la instancia del dueño renueva o suelta arriendos de visitante, ni al revés
    await assert.rejects(owners.renewLease({ ...v, sessionId: l.sessionId }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
    assert.deepEqual(await owners.releaseLease({ ...v, sessionId: l.sessionId }), { released: false });
    const o = await owners.reserveLease(owner('u9'));
    await assert.rejects(visitors.renewLease({ ...owner('u9'), sessionId: o.sessionId }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
  });
});

test('topes: el visitante y el origen que pasan de su tope → 429; la puerta y el bot al tope → 503 SHARE_BUSY con espera', async () => {
  await withDb(async (pool) => {
    const { visitors } = clocked(pool);
    // visitante: su reserva de la misma puerta se reutiliza; dos puertas distintas son dos arriendos y la tercera supera el tope
    const a = await visitors.reserveLease(visit(1, { door: 1 }));
    assert.equal((await visitors.reserveLease(visit(1, { door: 1 }))).sessionId, a.sessionId, 'la misma puerta: la misma reserva');
    await visitors.reserveLease(visit(1, { door: 2 }));
    await assert.rejects(visitors.reserveLease(visit(1, { door: 3 })), (e) => code('SESSION_LEASE_LIMIT', 'VISITOR_CAP')(e) && e.status === 429 && e.detail.max === VISITOR_CAPS.perVisitor);
    // origen: visitantes desde la misma IP hasta el tope; el siguiente no
    for (let i = 0; i < VISITOR_CAPS.perOrigin; i++) await visitors.reserveLease(visit(100 + i, { door: 5, origin: 7 }));
    await assert.rejects(visitors.reserveLease(visit(999, { door: 5, origin: 7 })), (e) => code('SESSION_LEASE_LIMIT', 'ORIGIN_CAP')(e) && e.status === 429);
  });
  await withDb(async (pool) => {
    const { visitors } = clocked(pool, { perBotCap: VISITOR_CAPS.perDoor });
    // puerta: arriendos vivos desde muchos orígenes hasta el tope; el siguiente espera
    for (let i = 0; i < VISITOR_CAPS.perDoor; i++) await visitors.reserveLease(visit(300 + i, { door: 9, origin: 30 + Math.floor(i / 8) }));
    await assert.rejects(visitors.reserveLease(visit(1000, { door: 9, origin: 99 })), (e) => code('SHARE_BUSY', 'DOOR_CAP')(e) && e.status === 503 && e.detail.retryAfterMs > 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM direct_session_leases WHERE door_id = $1", [doorId(9)])).rows[0].n, VISITOR_CAPS.perDoor);
  });
  await withDb(async (pool) => {
    const { visitors } = clocked(pool, { perBotCap: 1 });
    const all = await Promise.all([1, 2].map((i) => visitors.reserveLease(visit(i))));
    assert.deepEqual(all.map((l) => l.botId).sort(), VISITORS, 'el cerrojo de visitantes reparte sin pasarse');
    await assert.rejects(visitors.reserveLease(visit(3)), (e) => code('SHARE_BUSY', 'BOT_CAP')(e) && e.status === 503 && e.detail.retryAfterMs > 0);
  });
});

test('avalancha: 300 visitantes a la vez de la misma puerta, 100 desde un origen, con 4 bots y 10 conexiones: todos entran, repartidos, y al soltar queda libre', async (t) => {
  await withDb(async (pool) => {
    await seedDrawerBots(pool, ['Bot92', 'Bot93']);
    await pool.query("UPDATE transport_bots SET role = 'VISITOR' WHERE id IN ('Bot92', 'Bot93')");
    await pool.query("UPDATE transport_drawer_members SET rights = 'READ_ONLY' WHERE bot_id IN ('Bot92', 'Bot93')");
    const small = new Pool({ ...pool.options, password: pool.options.password, max: 10, connectionTimeoutMillis: 5000 });
    try {
      const { visitors, clock } = clocked(small);
      const people = Array.from({ length: 300 }, (_, i) => visit(i, { door: 1, origin: i < 100 ? 0 : i }));
      const at = performance.now(); let slowest = 0; let rushing = true;
      const app = (async () => { while (rushing) { const t0 = performance.now(); await small.query('SELECT 1'); slowest = Math.max(slowest, performance.now() - t0); await new Promise((r) => setTimeout(r, 20)); } })();
      const leases = await Promise.all(people.map((v) => visitors.reserveLease(v))).finally(() => { rushing = false; });
      t.diagnostic(`300 reservas en ${Math.round(performance.now() - at)} ms; la consulta más lenta del resto, ${Math.round(slowest)} ms`);
      await app;
      const perBot = Object.values(leases.reduce((n, l) => ({ ...n, [l.botId]: (n[l.botId] || 0) + 1 }), {}));
      assert.deepEqual(perBot, [75, 75, 75, 75]);
      assert.ok(slowest < 1000, `el resto de la aplicación esperó ${slowest} ms`);
      await Promise.all(leases.map((l, i) => visitors.bindLease({ ...people[i], sessionId: l.sessionId, expiresAt: later(clock) })));
      const gone = await Promise.all(leases.map((l, i) => visitors.releaseLease({ ...people[i], sessionId: l.sessionId })));
      assert.ok(gone.every((g) => g.released));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM direct_session_leases WHERE status IN ('RESERVED', 'ACTIVE')")).rows[0].n, 0);
    } finally { await small.end(); }
  });
});

test('renovar conserva el bot; un bot VISITOR en flood da relevo a otro VISITOR con la misma puerta y origen', async () => {
  await withDb(async (pool) => {
    const { visitors, clock } = clocked(pool);
    const v = visit(1);
    const l = await visitors.reserveLease(v);
    await visitors.bindLease({ ...v, sessionId: l.sessionId, expiresAt: later(clock) });
    clock.t += 60_000;
    const same = await visitors.renewLease({ ...v, sessionId: l.sessionId });
    assert.deepEqual([same.lease.sessionId, same.lease.botId], [l.sessionId, l.botId]);
    await visitors.markFlood({ botId: l.botId, retryAfterMs: 30_000 });
    const r = await visitors.renewLease({ ...v, sessionId: l.sessionId });
    const other = VISITORS.find((b) => b !== l.botId);
    assert.deepEqual([r.handover.botId, r.handover.replaces, r.handover.status], [other, l.sessionId, 'RESERVED']);
    const row = (await pool.query('SELECT principal, door_id, origin_hash FROM direct_session_leases WHERE session_id = $1', [r.handover.sessionId])).rows[0];
    assert.deepEqual(row, { principal: 'VISITOR', door_id: v.doorId, origin_hash: v.originHash });
    // con los dos bots VISITOR en flood no hay relevo a un TRANSPORT: falla cerrado
    await visitors.markFlood({ botId: other, retryAfterMs: 30_000 });
    await assert.rejects(visitors.renewLease({ ...v, sessionId: r.handover.sessionId }), code('DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'));
  });
});

test('flood: un origen no basta; dos orígenes en 60 s ponen flood_until (≤ 300 s); un arriendo ajeno no cuenta; markFlood solo toca bots VISITOR', async () => {
  await withDb(async (pool) => {
    const { visitors, clock, now } = clocked(pool);
    const v = createVisitorDirect({ drawers: visitors, now, sessionSource: async (a) => ({ ok: true, transport_id: a.botId }), bindBuilder: async (s) => ({ ...s }) });
    const hashes = [sha('v1'), sha('v2')];
    const boots = [];
    for (const [i, h] of hashes.entries()) boots.push(await v.reserve({ visitorHash: h, doorId: doorId(1), originHash: sha(`ip${i}`) }));
    const floodOf = async (bot) => (await pool.query("SELECT (flood_until > now())::boolean AS on, extract(epoch FROM flood_until - now())::int AS s FROM transport_bots WHERE id = $1", [bot])).rows[0];
    // los dos visitantes en el mismo bot (perBotCap alto: el menos ocupado los reparte; se fija el segundo en el bot del primero)
    const bot = boots[0].transport_id;
    await pool.query('UPDATE direct_session_leases SET bot_id = $1 WHERE session_id = $2', [bot, boots[1].session_id]);
    const report = (i, origin, over = {}) => v.reportFlood({ visitorHash: hashes[i], sessionId: boots[i].session_id, retryAfterMs: 900_000, originHash: sha(origin), ...over });
    assert.deepEqual(await report(0, 'ip0'), { accepted: true });
    assert.deepEqual(await report(0, 'ip0'), { accepted: true });
    assert.equal((await floodOf(bot)).on, null, 'un solo origen no basta');
    assert.deepEqual(await report(0, 'ip9', { sessionId: boots[1].session_id }), { accepted: false }, 'el arriendo de otro visitante no cuenta');
    assert.equal((await floodOf(bot)).on, null);
    clock.t += 30_000;
    assert.deepEqual(await report(1, 'ip1'), { accepted: true });
    const f = await floodOf(bot);
    assert.ok(f.on && f.s > 250 && f.s <= 300, `flood_until acotado a 300 s: ${f.s}`);
    assert.deepEqual(await visitors.markFlood({ botId: 'Bot20', retryAfterMs: 10_000 }), { marked: false, retryAfterMs: 10_000 }, 'un bot TRANSPORT no lo marca un visitante');
    assert.equal((await floodOf('Bot20')).on, null);
    // el Bootstrap del visitante: cajones de solo lectura, sin catálogo
    assert.ok(boots[0].drawers.every((d) => d.writable === false) && boots[0].catalog === undefined);
  });
});

test('una reserva de visitante y otra de dueño a la vez no se bloquean: cada una tiene su cerrojo', async () => {
  await withDb(async (pool) => {
    const { visitors, owners } = clocked(pool);
    const holder = await pool.connect();
    const quick = (p, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}: bloqueada por el otro cerrojo`)), 5000))]);
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [LEASE_LOCK_KEY]);
      assert.ok(VISITORS.includes((await quick(visitors.reserveLease(visit(1)), 'visitante')).botId));
      await holder.query('SELECT pg_advisory_unlock($1)', [LEASE_LOCK_KEY]);
      await holder.query('SELECT pg_advisory_lock($1)', [VISITOR_LOCK_KEY]);
      assert.ok(TRANSPORT.includes((await quick(owners.reserveLease(owner()), 'dueño')).botId));
    } finally { await holder.query('SELECT pg_advisory_unlock_all()'); holder.release(); }
  });
});
