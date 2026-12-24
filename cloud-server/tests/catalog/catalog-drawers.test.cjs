'use strict';
// Ola 2 — drawers.js sin PostgreSQL: validación antes de tocar SQL, traducción de los resultados a errores (DRAWERS_NOT_READY, TRANSFER_BUSY,
// SESSION_LEASE_INVALID) y forma de las escrituras. El comportamiento SQL real (regla de elegibilidad, menos ocupado, caducidad, relevo y
// bloqueo) se prueba contra PostgreSQL en catalog-drawers.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const drawersMod = require('../../catalog/drawers.js');

const { createDrawers, writeDrawerFor, recordStored, memberBotsForChat, LEASE_LOCK_KEY, VISITOR_LOCK_KEY, VISITOR_CAPS, RESERVE_TTL_MS, USER_LEASES_MAX } = drawersMod;
const HASH = 'b'.repeat(64);
const SID = 'ds-00000000-0000-4000-8000-000000000001';
const never = () => { throw new Error('no debe tocar SQL'); };
const sqlFree = { connect: never, query: never };
const code = (c, reason) => (e) => e && e.code === c && (reason === undefined || (e.detail && e.detail.reason === reason));

// Cliente falso: responde por el primer patrón que aparece en el SQL y registra cada sentencia.
function fakePool(responses) {
  const trace = [];
  const client = {
    async query(sql, params) {
      trace.push([sql, params ?? null]);
      const m = responses.find(([p]) => sql.includes(p));
      const rows = m ? (typeof m[1] === 'function' ? m[1](sql, params) : m[1]) : [];
      return { rows, rowCount: rows.length };
    },
    release() { trace.push(['release']); },
  };
  return { trace, client, pool: { connect: async () => client, query: client.query } };
}

test('drawers.js: constantes del contrato y el constructor exige pool y límites válidos', () => {
  assert.equal(LEASE_LOCK_KEY, 0x42474458);
  assert.equal(RESERVE_TTL_MS, 120_000);
  assert.match(drawersMod.ELIGIBLE_BOT_SQL, /b\.role = 'TRANSPORT'/);
  assert.throws(() => createDrawers({}), /requires a pool/);
  assert.throws(() => createDrawers({ pool: sqlFree, perBotCap: 0 }), /perBotCap/);
  assert.throws(() => createDrawers({ pool: sqlFree, reserveTtlMs: 10 }), /reserveTtlMs/);
  assert.throws(() => createDrawers({ pool: sqlFree, principal: 'ADMIN' }), /principal/);
  assert.equal(VISITOR_LOCK_KEY, 0x42474459);
  assert.deepEqual(VISITOR_CAPS, { perVisitor: 2, perOrigin: 150, perDoor: 400, perBot: 150 });
  assert.match(drawersMod.eligibleBotSql('VISITOR'), /b.role = 'VISITOR'/);
  assert.throws(() => drawersMod.eligibleBotSql("x' OR true"), /unknown role/);
  assert.equal(createDrawers({ pool: sqlFree }).principal, 'USER');
});

test('drawers.js: la cola de visitantes tiene un tope; el que ya no cabe recibe «ocupado» en el acto y, al vaciarse, vuelve a admitir', async () => {
  let open; const held = new Promise((resolve) => { open = resolve; });
  const d = createDrawers({ principal: 'VISITOR', pool: { connect: () => held.then(() => { throw new Error('sin conexión'); }), query: never } });
  const ask = () => d.reserveLease({ userId: 'v1', webSessionHash: HASH, doorId: `door-${SID.slice(3)}`, originHash: HASH });
  const waiting = Array.from({ length: drawersMod.TURNS_MAX }, () => ask().catch((e) => e));
  await assert.rejects(ask(), code('SHARE_BUSY', 'QUEUE'));
  open();
  assert.ok((await Promise.all(waiting)).every((e) => e.detail?.reason !== 'QUEUE'), 'los que ya esperaban tuvieron su turno');
  assert.notEqual((await ask().catch((e) => e)).detail?.reason, 'QUEUE', 'vacía otra vez');
});

test('drawers.js: entradas inválidas se rechazan antes de tocar PostgreSQL', async () => {
  const d = createDrawers({ pool: sqlFree });
  const owner = { userId: 'u1', webSessionHash: HASH };
  await assert.rejects(d.reserveLease({ userId: 'u1', webSessionHash: 'B'.repeat(64) }), code('INPUT_INVALID', 'WEB_SESSION'));
  await assert.rejects(d.reserveLease({ userId: '', webSessionHash: HASH }), (e) => e && e.code === 'CATALOG_TENANT_REQUIRED');
  await assert.rejects(d.reserveLease({ ...owner, preferBotId: '' }), code('INPUT_INVALID', 'PREFER_BOT'));
  await assert.rejects(d.reserveLease({ ...owner, warmBotIds: 'Bot20' }), code('INPUT_INVALID', 'WARM_BOTS'));
  for (const fn of ['bindLease', 'renewLease', 'releaseLease']) {
    await assert.rejects(d[fn]({ ...owner, expiresAt: new Date() }), code('SESSION_LEASE_INVALID', 'NO_SESSION'), `${fn} sin arriendo`);
    await assert.rejects(d[fn]({ ...owner, sessionId: 'cdirect-0123', expiresAt: new Date() }), code('INPUT_INVALID', 'SESSION_ID'), `${fn} con un id que no es de arriendo`);
  }
  await assert.rejects(d.bindLease({ ...owner, sessionId: SID, expiresAt: 1_800_000_000 }), code('INPUT_INVALID', 'EXPIRES_AT'));
  await assert.rejects(d.leaseForTicket({ query: never }, { ...owner }), code('SESSION_LEASE_INVALID', 'NO_SESSION'));
  await assert.rejects(d.leaseForTicket({ query: never }, { userId: 'u1', webSessionHash: 'x', sessionId: SID }), code('INPUT_INVALID', 'WEB_SESSION'));
  assert.deepEqual(await d.prewarmCandidates(0), []);
  await assert.rejects(recordStored({ query: never }, [{ chatId: '-1001', objects: -1, bytes: 0 }]), code('INPUT_INVALID', 'STORED'));
  await assert.rejects(recordStored({ query: never }, null), code('INPUT_INVALID', 'STORED'));
  await recordStored({ query: never }, []); // nada que contar: ninguna sentencia
});

test('writeDrawerFor: exactamente una familia ACTIVE y un cajón OPEN; si no, 503 DRAWERS_NOT_READY con el motivo', async () => {
  const row = (r) => ({ query: async () => ({ rows: [r] }) });
  assert.deepEqual(await writeDrawerFor(row({ families: 1, drawer_id: 'dr-a', chat_id: '-1001', family_id: 'A' })), { drawerId: 'dr-a', chatId: '-1001', familyId: 'A' });
  await assert.rejects(writeDrawerFor(row({ families: 0, drawer_id: null })), (e) => code('DRAWERS_NOT_READY', 'NO_FAMILY')(e) && e.status === 503);
  await assert.rejects(writeDrawerFor(row({ families: 2, drawer_id: 'dr-a', chat_id: '-1001', family_id: 'A' })), code('DRAWERS_NOT_READY', 'NO_FAMILY'));
  await assert.rejects(writeDrawerFor(row({ families: 1, drawer_id: null })), code('DRAWERS_NOT_READY', 'NO_OPEN_DRAWER'));
});

test('recordStored: una sola sentencia con los totales por cajón', async () => {
  const { client, trace } = fakePool([]);
  await recordStored(client, [{ chatId: '-1001', objects: 1, bytes: 10 }, { chatId: '-1002', objects: 2, bytes: 5 }, { chatId: '-1001', objects: 1, bytes: 7 }]);
  assert.equal(trace.length, 1);
  assert.match(trace[0][0], /UPDATE transport_drawers d SET objects_count = d\.objects_count \+ x\.objects, bytes_count = d\.bytes_count \+ x\.bytes/);
  assert.deepEqual(JSON.parse(trace[0][1][0]), [{ chat_id: '-1001', objects: 2, bytes: 17 }, { chat_id: '-1002', objects: 2, bytes: 5 }]);
});

test('reserveLease: bloqueo de arriendos, motivos de 503 y fila RESERVED de 2 min con el reloj inyectado', async () => {
  const at = new Date('2026-12-16T10:00:00Z');
  const pick = (over) => ({ families: 1, open_drawers: 2, eligible: 3, id: 'Bot21', family_id: 'A', ...over });
  const lease = (_sql, p) => [{ session_id: p[0], user_id: p[1], bot_id: p[3], family_id: p[4], status: 'RESERVED', replaces: p[5], created_at: p[6], bound_at: null, expires_at: p[7], renewals: 0 }];
  const run = async (pickRow, opts = {}, mine = { session_id: null, user_live: 0 }) => {
    const f = fakePool([['WITH cand AS', [pickRow]], ['INSERT INTO direct_session_leases', lease], ['AS user_live', [mine]]]);
    const d = createDrawers({ pool: f.pool, now: () => at, randomUUID: () => '00000000-0000-4000-8000-0000000000AA', ...opts });
    return { f, out: d.reserveLease({ userId: 'u1', webSessionHash: HASH, preferBotId: 'Bot22', warmBotIds: ['Bot20'] }) };
  };
  const ok = await run(pick());
  const l = await ok.out;
  assert.deepEqual([l.sessionId, l.botId, l.familyId, l.status, l.createdAt, l.expiresAt.getTime() - at.getTime()], ['ds-00000000-0000-4000-8000-0000000000aa', 'Bot21', 'A', 'RESERVED', at, 120_000]);
  assert.equal(l.webSessionHash, undefined, 'el hash de la sesión web no sale del módulo');
  const sqls = ok.f.trace.map(([s]) => s);
  assert.deepEqual(sqls.slice(0, 3), ['BEGIN', 'SET LOCAL statement_timeout = 1000', 'SELECT pg_advisory_xact_lock($1)']);
  assert.deepEqual(ok.f.trace[2][1], [LEASE_LOCK_KEY]);
  assert.deepEqual(ok.f.trace[3][1], ['u1', HASH, at, 'Bot22'], 'primero, el arriendo vivo de este par con el bot preferido');
  assert.deepEqual(ok.f.trace[4][1], [at, null, 'Bot22', ['Bot20']], 'preferido y precalentados van al orden; sin tope');
  assert.deepEqual(sqls.slice(-2), ['COMMIT', 'release']);
  for (const [over, c, reason] of [[{ families: 0 }, 'DRAWERS_NOT_READY', 'NO_FAMILY'], [{ open_drawers: 0 }, 'DRAWERS_NOT_READY', 'NO_OPEN_DRAWER'],
    [{ eligible: 0, id: null }, 'DRAWERS_NOT_READY', 'NO_ELIGIBLE_BOT'], [{ id: null }, 'TRANSFER_BUSY', 'BOT_CAP']]) {
    const r = await run(pick(over), { perBotCap: 4 });
    await assert.rejects(r.out, (e) => code(c, reason)(e) && e.status === 503, reason);
    assert.equal(r.f.trace.find(([s]) => s.includes('WITH cand AS'))[1][1], 4, 'el tope por bot filtra los candidatos');
    assert.deepEqual(r.f.trace.slice(-2).map(([s]) => s), ['ROLLBACK', 'release']);
    assert.ok(!r.f.trace.some(([s]) => s.includes('INSERT')), 'sin arriendo');
  }
  // el par ya tiene un arriendo vivo con bot elegible: se devuelve ese, sin elegir bot ni insertar
  const held = { session_id: 'ds-00000000-0000-4000-8000-0000000000bb', user_id: 'u1', bot_id: 'Bot22', family_id: 'A', status: 'ACTIVE', replaces: null,
    created_at: at, bound_at: at, expires_at: new Date(at.getTime() + 600_000), renewals: 0, user_live: USER_LEASES_MAX };
  const reused = await run(pick(), {}, held);
  assert.deepEqual([(await reused.out).sessionId, (await reused.out).status], [held.session_id, 'ACTIVE']);
  assert.ok(!reused.f.trace.some(([s]) => s.includes('WITH cand AS') || s.includes('INSERT')), 'ni bot nuevo ni fila nueva, aunque el usuario esté en el tope');
  // sin arriendo reutilizable y con USER_LEASES_MAX vivos: 429, sin elegir bot
  const full = await run(pick(), {}, { session_id: null, user_live: USER_LEASES_MAX });
  await assert.rejects(full.out, (e) => code('SESSION_LEASE_LIMIT', 'USER_CAP')(e) && e.status === 429 && e.detail.max === 8);
  assert.ok(!full.f.trace.some(([s]) => s.includes('WITH cand AS') || s.includes('INSERT')));
  assert.deepEqual(full.f.trace.slice(-2).map(([s]) => s), ['ROLLBACK', 'release']);
});

test('leaseForTicket: solo un arriendo propio, vivo, vinculado y con bot elegible; cualquier otro caso es el mismo 409', async () => {
  const at = new Date('2026-12-16T10:00:00Z');
  const base = { session_id: SID, user_id: 'u1', web_session_hash: HASH, bot_id: 'Bot20', family_id: 'A', status: 'ACTIVE', replaces: null, created_at: at, bound_at: at, expires_at: at, renewals: 0, live: true, eligible: true };
  const d = createDrawers({ pool: sqlFree, now: () => at });
  const call = (row, who = {}) => d.leaseForTicket({ query: async (sql, params) => { assert.match(sql, /FOR SHARE$/); assert.deepEqual(params, [SID, at]); return { rows: row ? [row] : [] }; } }, { userId: 'u1', webSessionHash: HASH, sessionId: SID, ...who });
  const l = await call(base);
  assert.deepEqual([l.sessionId, l.botId, l.status], [SID, 'Bot20', 'ACTIVE']);
  for (const [row, who, reason] of [[null, {}, 'UNKNOWN'], [base, { userId: 'u2' }, 'UNKNOWN'], [base, { webSessionHash: 'c'.repeat(64) }, 'UNKNOWN'],
    [{ ...base, live: false }, {}, 'NOT_LIVE'], [{ ...base, status: 'RESERVED' }, {}, 'NOT_BOUND'], [{ ...base, eligible: false }, {}, 'BOT_INELIGIBLE']]) {
    await assert.rejects(call(row, who), (e) => code('SESSION_LEASE_INVALID', reason)(e) && e.status === 409, reason);
  }
});

test('memberBotsForChat: lista de ids en el orden de SQL', async () => {
  assert.deepEqual(await memberBotsForChat({ query: async (sql, params) => { assert.deepEqual(params, ['-1009']); assert.match(sql, /d\.state IN \('OPEN', 'SEALED'\)/); return { rows: [{ id: 'Bot21' }, { id: 'Bot20' }] }; } }, -1009), ['Bot21', 'Bot20']);
});

test('bindLease: el primer vínculo solo vale sobre una reserva; un arriendo ya vinculado por otra pestaña → 409 ALREADY_BOUND sin tocarlo; rebind lo renueva', async () => {
  const at = new Date('2026-12-16T10:00:00Z');
  const row = (status) => ({ session_id: SID, user_id: 'u1', web_session_hash: HASH, bot_id: 'Bot20', family_id: 'A', status, replaces: null, created_at: at,
    bound_at: status === 'ACTIVE' ? at : null, expires_at: new Date(at.getTime() + 600_000), renewals: 0, live: true, eligible: true });
  const run = (status, rebind) => {
    const f = fakePool([['AS live', [row(status)]], ['UPDATE direct_session_leases', [row('ACTIVE')]]]);
    const d = createDrawers({ pool: f.pool, now: () => at });
    return { f, out: d.bindLease({ userId: 'u1', webSessionHash: HASH, sessionId: SID, expiresAt: new Date(at.getTime() + 300_000), ...(rebind === undefined ? {} : { rebind }) }) };
  };
  const shared = run('ACTIVE');
  await assert.rejects(shared.out, (e) => code('SESSION_LEASE_INVALID', 'ALREADY_BOUND')(e) && e.status === 409);
  assert.ok(!shared.f.trace.some(([s]) => s.startsWith('UPDATE')), 'el arriendo de la otra pestaña no cambia');
  assert.deepEqual(shared.f.trace.slice(-2).map(([s]) => s), ['ROLLBACK', 'release']);
  for (const [status, rebind] of [['RESERVED', undefined], ['RESERVED', true], ['ACTIVE', true]]) {
    const r = run(status, rebind);
    assert.equal((await r.out).status, 'ACTIVE', `${status} rebind=${rebind}`);
    assert.ok(r.f.trace.some(([s]) => s.startsWith('UPDATE direct_session_leases')));
  }
});

// Ola 3 · S4: la misma instancia con papel VISITOR. El comportamiento SQL real está en catalog-visitor-leases.integration.cjs.
test('drawers VISITOR: puerta y origen obligatorios (y prohibidos para una cuenta), cerrojo propio, bots VISITOR, topes y sin tickets', async () => {
  const at = new Date('2026-12-16T10:00:00Z');
  const DOOR = 'door-00000000-0000-4000-8000-000000000001'; const ORIGIN = 'c'.repeat(64);
  const visitor = { userId: 'vs-' + 'b'.repeat(32), webSessionHash: HASH, doorId: DOOR, originHash: ORIGIN };
  const pick = { families: 1, open_drawers: 1, eligible: 2, id: 'Bot90', family_id: 'A' };
  const lease = (_sql, p) => [{ session_id: p[0], user_id: p[1], bot_id: p[3], family_id: p[4], status: 'RESERVED', replaces: p[5], created_at: p[6], bound_at: null, expires_at: p[7], renewals: 0 }];
  const run = (caps, { pickRow = pick } = {}) => {
    const f = fakePool([['WITH cand AS', [pickRow]], ['INSERT INTO direct_session_leases', lease], ['AS user_live', [{ session_id: null, user_live: 0, origin_live: 0, door_live: 0, ...caps }]]]);
    return { f, out: createDrawers({ pool: f.pool, principal: 'VISITOR', now: () => at, randomUUID: () => '00000000-0000-4000-8000-0000000000aa' }).reserveLease(visitor) };
  };
  const d = createDrawers({ pool: sqlFree, principal: 'VISITOR' });
  for (const [bad, reason] of [[{ doorId: null }, 'DOOR_ID'], [{ doorId: 'door-x' }, 'DOOR_ID'], [{ originHash: null }, 'ORIGIN'], [{ originHash: 'C'.repeat(64) }, 'ORIGIN']]) {
    await assert.rejects(d.reserveLease({ ...visitor, ...bad }), code('INPUT_INVALID', reason), reason);
  }
  await assert.rejects(createDrawers({ pool: sqlFree }).reserveLease({ userId: 'u1', webSessionHash: HASH, doorId: DOOR }), code('INPUT_INVALID', 'DOOR_ID'), 'una cuenta no reserva por una puerta');
  await assert.rejects(d.leaseForTicket({ query: never }, { userId: visitor.userId, webSessionHash: HASH, sessionId: SID }), (e) => code('SESSION_LEASE_INVALID', 'VISITOR')(e) && e.status === 409, 'un visitante nunca envía');
  const ok = run({});
  assert.equal((await ok.out).botId, 'Bot90');
  assert.deepEqual(ok.f.trace[2][1], [VISITOR_LOCK_KEY], 'cerrojo propio: no compite con las reservas de los dueños');
  const [capsSql, capsParams] = ok.f.trace[3];
  assert.deepEqual(capsParams, [visitor.userId, HASH, at, null, DOOR, ORIGIN]);
  assert.match(capsSql, /l\.principal = 'VISITOR'/); assert.match(capsSql, /l\.door_id = \$5/);
  const [pickSql, pickParams] = ok.f.trace[4];
  assert.match(pickSql, /b\.role = 'VISITOR'/); assert.doesNotMatch(pickSql, /'TRANSPORT'/);
  assert.equal(pickParams[1], VISITOR_CAPS.perBot, 'tope por bot de visitante por defecto');
  const insert = ok.f.trace.find(([s]) => s.startsWith('INSERT INTO direct_session_leases'));
  assert.match(insert[0], /'VISITOR', \$9, \$10\)/); assert.deepEqual(insert[1].slice(-2), [DOOR, ORIGIN]);
  for (const [caps, c, reason, status] of [[{ user_live: 2 }, 'SESSION_LEASE_LIMIT', 'VISITOR_CAP', 429], [{ origin_live: VISITOR_CAPS.perOrigin }, 'SESSION_LEASE_LIMIT', 'ORIGIN_CAP', 429],
    [{ door_live: VISITOR_CAPS.perDoor }, 'SHARE_BUSY', 'DOOR_CAP', 503]]) {
    const r = run(caps);
    await assert.rejects(r.out, (e) => code(c, reason)(e) && e.status === status, reason);
    assert.ok(!r.f.trace.some(([s]) => s.includes('WITH cand AS') || s.includes('INSERT')), `${reason}: sin elegir bot`);
  }
  await assert.rejects(run({}, { pickRow: { ...pick, id: null } }).out, (e) => code('SHARE_BUSY', 'BOT_CAP')(e) && e.status === 503 && e.detail.retryAfterMs > 0);
  const held = await run({ user_live: 2, session_id: SID, user_id: visitor.userId, bot_id: 'Bot90', family_id: 'A', status: 'RESERVED' }).out;
  assert.equal(held.sessionId, SID, 'su reserva de esa puerta vale aunque esté en el tope');
});
