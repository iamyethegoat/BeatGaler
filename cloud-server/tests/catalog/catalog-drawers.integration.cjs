'use strict';
// Ola 2 — drawers.js sobre PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`, solo CI): cajón de escritura, contadores, regla
// única de elegibilidad, arriendos (menos ocupado, preferido, precalentado, fijo en la renovación, relevo), caducidad de RESERVED a los 2 min,
// dueño del arriendo, reutilización por sesión web, tope por usuario, tope por bot y el bloqueo que serializa las reservas. Sin Telegram: drawers.js no lo toca.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const { DRAWER_CHAT, seedDrawer, seedDrawerBots } = require('../helpers/catalog-file-keys.cjs');
const mig = require('../../postgres-migrations.js');
const { createDrawers, writeDrawerFor, recordStored, memberBotsForChat, USER_LEASES_MAX } = require('../../catalog/drawers.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const BOTS = ['Bot20', 'Bot21', 'Bot22'];
const T0 = Date.parse('2026-12-16T10:00:00Z');
const code = (c, reason) => (e) => { assert.equal(e && e.code, c, `esperado ${c}, recibido ${e && e.code}: ${e && e.message}`); if (reason !== undefined) assert.equal(e.detail && e.detail.reason, reason); return true; };

async function withDb(fn, { activation = true } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 12 });
  try {
    await mig.applyMigrations(pool);
    if (activation) await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '[]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
    await seedDrawer(pool);
    await seedDrawerBots(pool, BOTS);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
// Reloj de las pruebas: los arriendos usan el reloj inyectado (la caducidad se prueba avanzándolo).
function clocked(pool, options = {}) {
  const clock = { t: T0 }; let n = 0;
  const drawers = createDrawers({ pool, now: () => new Date(clock.t), randomUUID: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, ...options });
  return { drawers, clock };
}
const who = (u = 'u1', s = 'a') => ({ userId: u, webSessionHash: s.repeat(64) });
const leaseRow = async (pool, sessionId) => (await pool.query('SELECT status, bot_id, replaces, bound_at, released_at, expires_at, renewals, created_at FROM direct_session_leases WHERE session_id = $1', [sessionId])).rows[0];

test('cajón de escritura: el OPEN menos cargado de la familia ACTIVE; recordStored lo cambia; liveDrawers lista OPEN (escribibles) y SEALED; sin familia o sin OPEN → DRAWERS_NOT_READY', async () => {
  await withDb(async (pool) => {
    await seedDrawer(pool, { drawerId: 'dr-b', chatId: '-1009000000002' });
    await seedDrawer(pool, { drawerId: 'dr-sealed', chatId: '-1009000000003', state: 'SEALED' });
    await seedDrawer(pool, { familyId: 'B', drawerId: 'dr-other', chatId: '-1009000000004' });
    await pool.query("UPDATE transport_drawer_families SET state = 'DRAINING' WHERE family_id = 'B'");
    const { drawers } = clocked(pool);
    // empate a cero objetos: desempate por drawer_id ('dr-b' < 'dr-test'); el SEALED y el de otra familia no cuentan
    assert.deepEqual(await writeDrawerFor(pool), { drawerId: 'dr-b', chatId: '-1009000000002', familyId: 'A' });
    await recordStored(pool, [{ chatId: '-1009000000002', objects: 2, bytes: 300 }, { chatId: '-100777', objects: 9, bytes: 9 }, { chatId: '-1009000000002', objects: 1, bytes: 50 }]);
    assert.deepEqual((await pool.query("SELECT objects_count::int AS o, bytes_count::int AS b FROM transport_drawers WHERE drawer_id = 'dr-b'")).rows[0], { o: 3, b: 350 });
    assert.deepEqual(await writeDrawerFor(pool), { drawerId: 'dr-test', chatId: DRAWER_CHAT, familyId: 'A' }, 'el menos cargado');
    assert.deepEqual(await drawers.liveDrawers(), [{ chatId: DRAWER_CHAT, writable: true }, { chatId: '-1009000000002', writable: true }, { chatId: '-1009000000003', writable: false }],
      'sin cajones de una familia que no está ACTIVE');
    await pool.query("UPDATE transport_drawers SET state = 'SEALED' WHERE family_id = 'A' AND state = 'OPEN'");
    await assert.rejects(writeDrawerFor(pool), code('DRAWERS_NOT_READY', 'NO_OPEN_DRAWER'));
    await assert.rejects(drawers.assertReady(), code('DRAWERS_NOT_READY', 'NO_OPEN_DRAWER'));
    await assert.rejects(drawers.reserveLease(who()), code('DRAWERS_NOT_READY', 'NO_OPEN_DRAWER'));
    await pool.query("UPDATE transport_drawer_families SET state = 'ACTIVE' WHERE family_id = 'B'");
    await assert.rejects(writeDrawerFor(pool), code('DRAWERS_NOT_READY', 'NO_FAMILY'), 'dos familias ACTIVE');
    await pool.query("UPDATE transport_drawer_families SET state = 'RETIRED'");
    await assert.rejects(writeDrawerFor(pool), code('DRAWERS_NOT_READY', 'NO_FAMILY'));
    await assert.rejects(drawers.reserveLease(who()), code('DRAWERS_NOT_READY', 'NO_FAMILY'));
  });
});

test('regla única de elegibilidad: cuarentena, rotación, flood, rol, activación, pertenencia a cada cajón OPEN/SEALED y familia ACTIVE', async () => {
  await withDb(async (pool) => {
    const { drawers } = clocked(pool);
    await drawers.assertReady();
    assert.deepEqual(await drawers.prewarmCandidates(10), BOTS);
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), BOTS);
    assert.deepEqual(await memberBotsForChat(pool, '-100777'), [], 'un chat que no es cajón no tiene bots');
    const excluded = async (sql, params, bot) => { await pool.query(sql, params); assert.ok(!(await drawers.prewarmCandidates(10)).includes(bot), sql); assert.ok(!(await memberBotsForChat(pool, DRAWER_CHAT)).includes(bot), sql); };
    await excluded("UPDATE transport_bots SET quarantined = true WHERE id = 'Bot20'", [], 'Bot20');
    await pool.query("UPDATE transport_bots SET quarantined = false, rotation_pending = true WHERE id = 'Bot20'");
    assert.ok(!(await drawers.prewarmCandidates(10)).includes('Bot20'), 'rotación pendiente');
    await pool.query("UPDATE transport_bots SET rotation_pending = false, flood_until = now() + interval '1 hour' WHERE id = 'Bot20'");
    assert.ok(!(await drawers.prewarmCandidates(10)).includes('Bot20'), 'en espera de flood');
    await pool.query("UPDATE transport_bots SET flood_until = now() - interval '1 second' WHERE id = 'Bot20'");
    assert.ok((await drawers.prewarmCandidates(10)).includes('Bot20'), 'el flood vencido no excluye');
    await excluded("UPDATE transport_bots SET role = 'VISITOR' WHERE id = 'Bot21'", [], 'Bot21');
    await excluded("UPDATE catalog_native_activation SET transport_bot_ids = '[\"Bot20\",\"Bot21\"]'", [], 'Bot22');
    // un cajón SEALED nuevo sin Bot20 como miembro ACTIVE lo excluye; MISSING en el cajón OPEN también
    await seedDrawer(pool, { drawerId: 'dr-s', chatId: '-1009000000005', state: 'SEALED' });
    assert.deepEqual(await drawers.prewarmCandidates(10), [], 'nadie es miembro del cajón nuevo');
    await assert.rejects(drawers.assertReady(), code('DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'));
    await assert.rejects(drawers.reserveLease(who()), code('DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'));
    await seedDrawerBots(pool, ['Bot20'], { drawerId: 'dr-s' });
    assert.deepEqual(await drawers.prewarmCandidates(10), ['Bot20']);
    await pool.query("UPDATE transport_drawer_members SET state = 'MISSING' WHERE drawer_id = 'dr-test' AND bot_id = 'Bot20'");
    assert.deepEqual(await drawers.prewarmCandidates(10), []);
    await pool.query("UPDATE transport_drawer_members SET state = 'ACTIVE' WHERE drawer_id = 'dr-test' AND bot_id = 'Bot20'");
    await pool.query("UPDATE transport_drawers SET state = 'RETIRED' WHERE drawer_id = 'dr-s'");
    await pool.query("UPDATE transport_drawer_families SET state = 'DRAINING'");
    assert.deepEqual(await drawers.prewarmCandidates(10), [], 'familia que no está ACTIVE');
  });
});

test('sin filas de activación nativa, la activación no restringe', async () => {
  await withDb(async (pool) => {
    assert.deepEqual(await clocked(pool).drawers.prewarmCandidates(10), BOTS);
  }, { activation: false });
});

test('arriendo nuevo: el bot menos ocupado (desempate por id), el preferido primero, el precalentado a igual carga; la renovación se queda en su bot', async () => {
  await withDb(async (pool) => {
    const { drawers } = clocked(pool);
    const got = [];
    for (let i = 0; i < 4; i++) got.push((await drawers.reserveLease(who(`u${i}`))).botId);
    assert.deepEqual(got, ['Bot20', 'Bot21', 'Bot22', 'Bot20'], 'reparto por arriendos vivos y luego por id');
    assert.equal((await drawers.reserveLease({ ...who('u9'), warmBotIds: ['Bot22'] })).botId, 'Bot22', 'a igual carga, el precalentado');
    // ahora: Bot20 2, Bot21 1, Bot22 2 → Bot21; con preferido, el preferido aunque esté más cargado
    assert.equal((await drawers.reserveLease(who('u10'))).botId, 'Bot21');
    const pinned = await drawers.reserveLease({ ...who('u11'), preferBotId: 'Bot20', warmBotIds: ['Bot21'] });
    assert.equal(pinned.botId, 'Bot20', 'el bot de una parte que pudo enviarse');
    assert.equal((await drawers.reserveLease({ ...who('u12'), preferBotId: 'Bot99' })).botId, 'Bot21', 'un preferido que no es elegible no cuenta');
    // sticky: aunque Bot20 sea ahora el más cargado, renovar su arriendo lo conserva
    const r = await drawers.renewLease({ ...who('u11'), sessionId: pinned.sessionId });
    assert.equal(r.handover, undefined);
    assert.deepEqual([r.lease.sessionId, r.lease.botId], [pinned.sessionId, 'Bot20']);
    // arriendos vivos: Bot20 3, Bot21 3, Bot22 2 → el precalentamiento sigue el mismo orden que un arriendo nuevo
    assert.deepEqual(await drawers.prewarmCandidates(3), ['Bot22', 'Bot20', 'Bot21']);
    assert.deepEqual(await drawers.prewarmCandidates(1), ['Bot22']);
  });
});

test('memberBotsForChat (gateway): primero los bots con un arriendo vivo y, entre ellos, el menos ocupado; luego el resto por id; sin arriendo caducado, flood ni miembro no listo', async () => {
  await withDb(async (pool) => {
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), BOTS, 'sin arriendos: por id');
    const live = createDrawers({ pool }); // reloj real: memberBotsForChat mide los arriendos con now() de SQL
    for (const [u, bot] of [['u1', 'Bot22'], ['u2', 'Bot22'], ['u3', 'Bot21']]) assert.equal((await live.reserveLease({ ...who(u), preferBotId: bot })).botId, bot);
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), ['Bot21', 'Bot22', 'Bot20']);
    await pool.query("UPDATE direct_session_leases SET expires_at = now() - interval '1 second' WHERE bot_id = 'Bot21'");
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), ['Bot22', 'Bot20', 'Bot21'], 'un arriendo caducado no cuenta');
    await pool.query("UPDATE transport_bots SET flood_until = now() + interval '1 minute' WHERE id = 'Bot22'");
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), ['Bot20', 'Bot21'], 'en flood, fuera');
    await pool.query("UPDATE transport_drawer_members SET state = 'MISSING', missing_since = now()");
    assert.deepEqual(await memberBotsForChat(pool, DRAWER_CHAT), [], 'sin miembro listo');
  });
});

test('RESERVED caduca a los 2 min: no se vincula, no cuenta para el reparto y no se suelta; ACTIVE vive hasta la clave y la renovación de la clave suma renewals', async () => {
  await withDb(async (pool) => {
    const { drawers, clock } = clocked(pool);
    const a = await drawers.reserveLease(who('u1'));
    assert.equal(a.botId, 'Bot20');
    const row = await leaseRow(pool, a.sessionId);
    assert.deepEqual([row.status, row.expires_at.getTime() - row.created_at.getTime(), row.created_at.getTime()], ['RESERVED', 120_000, T0]);
    clock.t = T0 + 121_000;
    await assert.rejects(drawers.bindLease({ ...who('u1'), sessionId: a.sessionId, expiresAt: new Date(clock.t + 600_000) }), code('SESSION_LEASE_INVALID', 'NOT_LIVE'));
    await assert.rejects(drawers.renewLease({ ...who('u1'), sessionId: a.sessionId }), code('SESSION_LEASE_INVALID', 'NOT_LIVE'));
    assert.deepEqual(await drawers.releaseLease({ ...who('u1'), sessionId: a.sessionId }), { released: false });
    assert.equal((await leaseRow(pool, a.sessionId)).status, 'RESERVED', 'sin barrido: la fila vencida no cambia ni cuenta');
    assert.equal((await drawers.reserveLease(who('u2'))).botId, 'Bot20', 'el RESERVED vencido ya no ocupa a Bot20');
    // vínculo dentro de los 2 min: ACTIVE con la caducidad de la clave; otra clave de la misma sesión suma una renovación y nunca acorta
    const b = await drawers.reserveLease(who('u3'));
    clock.t += 119_000;
    const keyExp = new Date(clock.t + 600_000);
    const bound = await drawers.bindLease({ ...who('u3'), sessionId: b.sessionId, expiresAt: keyExp });
    assert.deepEqual([bound.status, bound.renewals, bound.expiresAt.getTime(), bound.boundAt.getTime()], ['ACTIVE', 0, keyExp.getTime(), clock.t]);
    clock.t += 300_000;
    const again = await drawers.bindLease({ ...who('u3'), sessionId: b.sessionId, expiresAt: new Date(clock.t + 60_000), rebind: true });
    assert.deepEqual([again.renewals, again.expiresAt.getTime()], [1, keyExp.getTime()], 'la clave anterior sigue valiendo: no se acorta');
    clock.t = keyExp.getTime() + 1;
    await assert.rejects(drawers.leaseForTicket(pool, { ...who('u3'), sessionId: b.sessionId }), code('SESSION_LEASE_INVALID', 'NOT_LIVE'));
  });
});

test('dueño del arriendo: otro usuario u otra sesión web reciben el mismo 409; ticket solo con ACTIVE; soltar es idempotente', async () => {
  await withDb(async (pool) => {
    const { drawers, clock } = clocked(pool);
    const l = await drawers.reserveLease(who('u1'));
    const sid = { sessionId: l.sessionId };
    for (const other of [who('u2'), who('u1', 'b')]) {
      await assert.rejects(drawers.bindLease({ ...other, ...sid, expiresAt: new Date(clock.t + 600_000) }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
      await assert.rejects(drawers.renewLease({ ...other, ...sid }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
      await assert.rejects(drawers.leaseForTicket(pool, { ...other, ...sid }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
      assert.deepEqual(await drawers.releaseLease({ ...other, ...sid }), { released: false });
    }
    await assert.rejects(drawers.leaseForTicket(pool, { ...who('u1'), sessionId: 'ds-00000000-0000-4000-8000-00000000ffff' }), code('SESSION_LEASE_INVALID', 'UNKNOWN'));
    await assert.rejects(drawers.leaseForTicket(pool, { ...who('u1'), ...sid }), code('SESSION_LEASE_INVALID', 'NOT_BOUND'), 'RESERVED no emite tickets');
    await drawers.bindLease({ ...who('u1'), ...sid, expiresAt: new Date(clock.t + 600_000) });
    assert.equal((await drawers.leaseForTicket(pool, { ...who('u1'), ...sid })).botId, 'Bot20');
    await pool.query("UPDATE transport_bots SET quarantined = true WHERE id = 'Bot20'");
    await assert.rejects(drawers.leaseForTicket(pool, { ...who('u1'), ...sid }), code('SESSION_LEASE_INVALID', 'BOT_INELIGIBLE'), 'un bot en cuarentena no envía');
    await assert.rejects(drawers.bindLease({ ...who('u1'), ...sid, expiresAt: new Date(clock.t + 600_000) }), code('SESSION_LEASE_INVALID', 'BOT_INELIGIBLE'), 'ni recibe claves nuevas');
    await pool.query("UPDATE transport_bots SET quarantined = false WHERE id = 'Bot20'");
    assert.deepEqual(await drawers.releaseLease({ ...who('u1'), ...sid }), { released: true });
    assert.deepEqual(await drawers.releaseLease({ ...who('u1'), ...sid }), { released: false }, 'idempotente');
    const row = await leaseRow(pool, l.sessionId);
    assert.deepEqual([row.status, row.released_at.getTime()], ['RELEASED', clock.t]);
    await assert.rejects(drawers.leaseForTicket(pool, { ...who('u1'), ...sid }), code('SESSION_LEASE_INVALID', 'NOT_LIVE'));
  });
});

test('relevo: si el bot deja de ser elegible, la renovación cierra el arriendo (REPLACED) y abre otro RESERVED en el bot menos ocupado que lo sustituye', async () => {
  await withDb(async (pool) => {
    const { drawers, clock } = clocked(pool);
    const busy = await drawers.reserveLease(who('u0')); // Bot20 con un arriendo de otro usuario
    const mine = await drawers.reserveLease(who('u1'));
    assert.deepEqual([busy.botId, mine.botId], ['Bot20', 'Bot21']);
    await drawers.bindLease({ ...who('u1'), sessionId: mine.sessionId, expiresAt: new Date(clock.t + 600_000) });
    await pool.query("UPDATE transport_drawer_members SET state = 'MISSING', missing_since = now() WHERE bot_id = 'Bot21'");
    clock.t += 60_000;
    const r = await drawers.renewLease({ ...who('u1'), sessionId: mine.sessionId });
    assert.equal(r.lease, undefined);
    assert.deepEqual([r.handover.botId, r.handover.status, r.handover.replaces, r.handover.userId], ['Bot22', 'RESERVED', mine.sessionId, 'u1'], 'Bot22: sin arriendos vivos');
    const old = await leaseRow(pool, mine.sessionId);
    assert.deepEqual([old.status, old.released_at.getTime()], ['REPLACED', clock.t]);
    await assert.rejects(drawers.renewLease({ ...who('u1'), sessionId: mine.sessionId }), code('SESSION_LEASE_INVALID', 'NOT_LIVE'), 'el viejo ya no se renueva');
    await assert.rejects(drawers.renewLease({ ...who('u2'), sessionId: r.handover.sessionId }), code('SESSION_LEASE_INVALID', 'UNKNOWN'), 'el nuevo es de la misma sesión web');
    const bound = await drawers.bindLease({ ...who('u1'), sessionId: r.handover.sessionId, expiresAt: new Date(clock.t + 600_000) });
    assert.deepEqual([bound.botId, bound.status], ['Bot22', 'ACTIVE']);
    // sin otro bot elegible, el relevo falla cerrado y el arriendo no cambia
    await pool.query("UPDATE transport_bots SET quarantined = true WHERE id IN ('Bot20', 'Bot22')");
    await assert.rejects(drawers.renewLease({ ...who('u1'), sessionId: r.handover.sessionId }), code('DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'));
    assert.equal((await leaseRow(pool, r.handover.sessionId)).status, 'ACTIVE');
  });
});

test('reserva repetida: el par reutiliza solo su reserva sin vincular; un arriendo vinculado nunca pasa a otra pestaña; dos pestañas con la misma reserva acaban con uno cada una; tope por usuario → 429', async () => {
  await withDb(async (pool) => {
    const { drawers, clock } = clocked(pool);
    const exp = () => new Date(clock.t + 600_000);
    const a = await drawers.reserveLease(who('u1'));
    assert.equal((await drawers.reserveLease(who('u1'))).sessionId, a.sessionId, 'RESERVED sin vincular: la misma (dos pestañas que abren a la vez)');
    // la pestaña 1 la vincula; la pestaña 2 intenta vincular la misma: 409 ALREADY_BOUND sin tocarla, y su nueva reserva es otra
    await drawers.bindLease({ ...who('u1'), sessionId: a.sessionId, expiresAt: exp() });
    await assert.rejects(drawers.bindLease({ ...who('u1'), sessionId: a.sessionId, expiresAt: exp() }), code('SESSION_LEASE_INVALID', 'ALREADY_BOUND'));
    assert.equal((await leaseRow(pool, a.sessionId)).renewals, 0, 'el arriendo de la pestaña 1 no cambia');
    const own = await drawers.reserveLease({ ...who('u1'), warmBotIds: ['Bot20'] });
    assert.notEqual(own.sessionId, a.sessionId, 'un ACTIVE nunca se entrega a otra pestaña');
    assert.equal((await drawers.bindLease({ ...who('u1'), sessionId: own.sessionId, expiresAt: exp() })).status, 'ACTIVE');
    // la pestaña 1 renueva su clave (rebind) y después suelta su arriendo: el de la pestaña 2 sigue sirviendo
    assert.equal((await drawers.bindLease({ ...who('u1'), sessionId: a.sessionId, expiresAt: exp(), rebind: true })).renewals, 1);
    assert.deepEqual(await drawers.releaseLease({ ...who('u1'), sessionId: a.sessionId }), { released: true });
    assert.equal((await drawers.leaseForTicket(pool, { ...who('u1'), sessionId: own.sessionId })).botId, own.botId, 'soltar uno no toca al de la otra pestaña');
    // una reserva de otro bot que el preferido no se reutiliza
    const pref = await drawers.reserveLease({ ...who('u1'), preferBotId: 'Bot22' });
    assert.equal(pref.botId, 'Bot22');
    assert.equal((await drawers.reserveLease({ ...who('u1'), preferBotId: 'Bot22' })).sessionId, pref.sessionId, 'su reserva, con el bot preferido');
    const other = await drawers.reserveLease({ ...who('u1'), preferBotId: 'Bot21' });
    assert.notEqual(other.sessionId, pref.sessionId, 'otro preferido: otra reserva');
    assert.notEqual((await drawers.reserveLease(who('u1', 'b'))).sessionId, other.sessionId, 'otra sesión web: otro arriendo');
    // tope por usuario: cuentan todos sus arriendos vivos (own, pref, other y el de "b"); los vencidos o soltados no
    for (let i = 4; i < USER_LEASES_MAX; i++) await drawers.reserveLease(who('u1', String(i)));
    await assert.rejects(drawers.reserveLease(who('u1', 'c')), (e) => code('SESSION_LEASE_LIMIT', 'USER_CAP')(e) && e.status === 429 && e.detail.max === USER_LEASES_MAX);
    assert.equal((await drawers.reserveLease(who('u1'))).sessionId, other.sessionId, 'en el tope, la reserva del par sigue valiendo (la más reciente)');
    assert.equal((await drawers.reserveLease(who('u2'))).userId, 'u2', 'el tope es de cada usuario');
    assert.deepEqual(await drawers.releaseLease({ ...who('u1'), sessionId: pref.sessionId }), { released: true });
    assert.equal((await drawers.reserveLease(who('u1', 'c'))).userId, 'u1', 'un arriendo soltado deja sitio');
    clock.t += 121_000; // las reservas sin vincular caducan; el ACTIVE de la pestaña 2 sigue vivo
    assert.equal((await drawers.reserveLease(who('u1', 'd'))).userId, 'u1');
  });
});

test('tope por bot: TRANSFER_BUSY cuando todos los elegibles lo alcanzan; el bloqueo de arriendos reparte reservas simultáneas sin pasarse', async () => {
  await withDb(async (pool) => {
    const { drawers } = clocked(pool, { perBotCap: 2 });
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => drawers.reserveLease(who(`c${i}`))));
    const per = {}; for (const l of all) per[l.botId] = (per[l.botId] || 0) + 1;
    assert.deepEqual(per, { Bot20: 2, Bot21: 2, Bot22: 2 }, 'serializadas por LEASE_LOCK_KEY: ninguna reserva ve una cuenta vieja');
    await assert.rejects(drawers.reserveLease(who('c7')), (e) => code('TRANSFER_BUSY', 'BOT_CAP')(e) && e.status === 503);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM direct_session_leases')).rows[0].n, 6);
  });
});
