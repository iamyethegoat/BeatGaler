'use strict';
// Comportamiento de la transacción de biblioteca: read = instantánea + cuarentena + contexto; mutate = lock + cuarentena + congelada.
// Excepciones del propietario: status (D13.4) sin cuarentena; round (D13.3) y continuePurge admiten una biblioteca congelada.
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { createLibraryTx, retryDeadlock, PurgeStepError } = require('../catalog/library-tx');
const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError } = require('../catalog/cursor');
const { createCatalogMedia } = require('../catalog/media');
const { createCatalogPlayback } = require('../catalog/playback');
const { createCatalogPurge } = require('../catalog/purge');
const { createCatalogOperations } = require('../catalog/operations');
const { createCatalogCommands } = require('../catalog/commands');
const { createPrefixPacks } = require('../catalog/prefix-packs');
const { createCatalogQueries } = require('../catalog/queries');
const { respondError } = require('../catalog/routes');
const { recordError } = require('../error-log');
const { plainSql } = require('./helpers/plain-sql.cjs');

const H = { era: '1', epoch: '2' };
const LIB = { authority: 'POSTGRES', active_generation_id: 'gen', revision: '7' };
const SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const QUARANTINE = 'SELECT 1 FROM control_plane_flush_quarantine WHERE user_id = $1 AND resolved_at IS NULL LIMIT 1';
function fake({ lib = LIB, quarantined = false, state = 'IDLE', fail, rows = () => [], noLibrary } = {}) {
  const events = [];
  const client = {
    async query(text, params) {
      const sql = plainSql(text);
      events.push(sql);
      if (fail) await fail(sql);
      if (sql === QUARANTINE) return { rows: quarantined ? [{}] : [] };
      if (sql.includes('FROM catalog_libraries l WHERE')) return { rows: lib ? [lib] : [] };
      return { rows: rows(sql, params) };
    },
    release(destroy) { events.push(destroy ? 'destroy' : 'release'); },
  };
  const authority = {
    async availability() { events.push('availability'); },
    async requireLibraryForMutation(c, h) { events.push(['lock', h]); return { migration_state: state, generation_id: 'gen', revision: '7' }; },
    async resolveContext(r) { events.push('resolveContext'); if (noLibrary) throw noLibrary; return r; },
  };
  return { events, client, authority, pool: { async connect() { events.push('connect'); return client; } } };
}
const tx = (db, opts = {}) => createLibraryTx({ pool: db.pool, authority: db.authority, variant: 'test', ...opts });

test('read: instantánea de solo lectura, cuarentena antes del contexto y sin escritura posible', async () => {
  const db = fake();
  const out = await tx(db, { timeoutMs: 5000 }).read('u', (t) => ({ keys: Object.keys(t).sort(), ctx: t.ctx }));
  assert.deepEqual(out, { keys: ['client', 'ctx', 'uid'], ctx: LIB });
  assert.deepEqual(db.events.slice(0, 5), ['availability', 'connect', SNAPSHOT, 'SET LOCAL statement_timeout = 5000', QUARANTINE]);
  assert.deepEqual(db.events.slice(-2), ['COMMIT', 'release']);
});

test('mutate: lock con era/época, publish/enqueue, biblioteca congelada rechazada salvo continuePurge y round (D13.3)', async () => {
  const db = fake();
  assert.deepEqual(await tx(db).mutate('u', H, (t) => [typeof t.publish, typeof t.enqueue]), ['function', 'function']);
  assert.deepEqual(db.events.slice(2, 6), ['BEGIN', 'SET LOCAL statement_timeout = 1000', QUARANTINE, ['lock', { userId: 'u', ...H }]]);
  const frozen = fake({ state: 'FROZEN' });
  await assert.rejects(tx(frozen).mutate('u', H, () => assert.fail('callback')), { code: 'LIBRARY_FROZEN', status: 409 });
  assert.deepEqual(frozen.events.slice(-2), ['ROLLBACK', 'release']);
  for (const intent of ['continuePurge', 'round']) {
    const db = fake({ state: 'FROZEN' });
    assert.deepEqual(await tx(db)[intent]('u', H, (t) => [typeof t.publish, t.ctx.migration_state]), ['function', 'FROZEN']);
    assert.ok(db.events.includes(QUARANTINE), `${intent} comprueba la cuarentena`);
  }
});

test('cuarentena: toda intención falla cerrada antes del lock o del contexto, salvo status (D13.4)', async () => {
  for (const run of [(t) => t.read('u', assert.fail), (t) => t.deriveWrite('u', assert.fail), (t) => t.mutate('u', H, assert.fail),
    (t) => t.continuePurge('u', H, assert.fail), (t) => t.round('u', H, assert.fail)]) {
    const db = fake({ quarantined: true });
    await assert.rejects(run(tx(db)), { code: 'VAULT_QUARANTINED', status: 409 });
    assert.deepEqual(db.events.slice(-3), [QUARANTINE, 'ROLLBACK', 'release']);
  }
  const db = fake({ quarantined: true, lib: null });
  assert.deepEqual(await tx(db).status('u', (t) => Object.keys(t).sort()), ['client', 'uid']);
  assert.deepEqual(db.events, ['availability', 'connect', SNAPSHOT, 'SET LOCAL statement_timeout = 1000', 'COMMIT', 'release']);
});

test('servicios: los estados siguen legibles en cuarentena (D13.4) y Shuffle admite una biblioteca congelada (D13.3)', async () => {
  const statusReads = [
    (db) => createCatalogPurge(db).getPurge({ userId: 'u', purgeId: 'p' }),
    (db) => createCatalogOperations({ ...db, resolveAccess: () => ({}) }).getOperation({ userId: 'u', operationId: 'o' }),
    (db) => createCatalogCommands(db).getOperation({ userId: 'u', operationId: 'o' }),
  ];
  // Sin filas, el estado responde 404 del propio recurso, no 409 de cuarentena.
  for (const read of statusReads) await assert.rejects(read(fake({ quarantined: true })), { code: 'NOT_FOUND', status: 404 });
  await assert.rejects(createCatalogPlayback(fake({ quarantined: true })).neighbor({ userId: 'u', setId: 's', direction: 'next' }), { code: 'VAULT_QUARANTINED' });
  // La ronda pasa la guarda de congelada y llega a su propia consulta (404); una mutación normal se rechaza antes.
  await assert.rejects(createCatalogPlayback(fake({ state: 'FROZEN' })).releaseRound({ userId: 'u', ...H, roundId: 'r' }), { code: 'NOT_FOUND' });
  await assert.rejects(createCatalogPurge(fake({ state: 'FROZEN' })).cancelPurge({ userId: 'u', ...H, purgeId: 'p' }), { code: 'LIBRARY_FROZEN', status: 409 });
});

test('sin biblioteca: libera la conexión y responde con resolveContext (404/409); si aparece, 503 CONTEXT_RACE', async () => {
  const notProvisioned = new CatalogAuthorityError('LIBRARY_NOT_PROVISIONED', 404, 'not provisioned');
  for (const intent of ['read', 'deriveWrite']) {
    const db = fake({ lib: null, noLibrary: notProvisioned });
    await assert.rejects(tx(db)[intent]('u', assert.fail), (e) => e === notProvisioned);
    assert.deepEqual(db.events.slice(-3), ['ROLLBACK', 'release', 'resolveContext']);
  }
  await assert.rejects(tx(fake({ lib: { ...LIB, authority: 'LEGACY' } })).read('u', assert.fail), { code: 'CATALOG_UNAVAILABLE', detail: { reason: 'CONTEXT_RACE' } });
  // Los servicios ya no releen la biblioteca: medios devuelve el mismo error de contexto.
  const media = fake({ lib: null, noLibrary: notProvisioned });
  await assert.rejects(createCatalogMedia(media).confirmBytes({ userId: 'u', fileId: 'f', partIndex: 0, sha256: 'a'.repeat(64), size: 1 }), (e) => e === notProvisioned);
});

test('disponibilidad rechazada no toma conexión; commit:true confirma lo escrito antes del error', async () => {
  const off = new CatalogAuthorityError('CATALOG_UNAVAILABLE', 503, 'off');
  const pool = { connect: () => assert.fail('connect') };
  await assert.rejects(createLibraryTx({ pool, authority: { availability: async () => { throw off; } } }).read('u', assert.fail), (e) => e === off);
  for (const commit of [true, 'true', undefined]) {
    const db = fake();
    const error = Object.assign(new CatalogQueryError('CONFLICT', 409, 'domain'), { commit });
    await assert.rejects(tx(db).mutate('u', H, () => { throw error; }), (e) => e === error);
    assert.deepEqual(db.events.slice(-2), [commit === true ? 'COMMIT' : 'ROLLBACK', 'release']);
  }
});

test('errores SQL: timeout 503, reglas nativas 409, resto 503 con SQLSTATE; el JSON omite el texto de PostgreSQL', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  for (const [code, status, expected] of [['57014', 503, 'CATALOG_QUERY_TIMEOUT'], ['BGL01', 409, 'CATALOG_NATIVE_RULE'], ['BGN04', 409, 'CATALOG_NATIVE_RULE'],
    ['BGA05', 409, 'CATALOG_NATIVE_RULE'], ['BGC02', 409, 'CATALOG_NATIVE_RULE'], ['40001', 503, 'CATALOG_UNAVAILABLE']]) {
    const pg = Object.assign(new Error('internal constraint name'), { code, detail: 'row detail' });
    const db = fake({ fail: (sql) => { if (sql.startsWith('SET LOCAL')) throw pg; } });
    const error = await tx(db).mutate('u', H, assert.fail).catch((e) => e);
    let sent;
    const body = respondError({ status(s) { sent = s; return this; }, json: (v) => v }, error);
    assert.deepEqual([sent, body.code, body.detail.sqlstate], [status, expected, code]);
    assert.doesNotMatch(JSON.stringify(body), /internal constraint name|row detail/);
    const line = JSON.parse(log.mock.calls.at(-1).arguments[0].slice('[error] '.length));
    assert.deepEqual([line.area, line.variant, line.code, line.message], ['catalog/library-tx', 'test', code, pg.message]);
    assert.doesNotMatch(JSON.stringify(line), /row detail/);
  }
  // Sin SQLSTATE (conexión caída, fallo de programación) también queda registrado, y una sola vez.
  const before = log.mock.callCount();
  const bug = await tx(fake()).mutate('u', H, () => undefined.boom).catch((e) => e);
  assert.deepEqual([bug.code, bug.detail.reason], ['CATALOG_UNAVAILABLE', 'SQL_ERROR']);
  const lost = await createLibraryTx({ pool: { connect: async () => { throw new Error('connection refused'); } }, variant: 'test',
    authority: { availability: async () => {} } }).read('u', assert.fail).catch((e) => e);
  assert.deepEqual([lost.status, lost.code], [503, 'CATALOG_UNAVAILABLE']);
  recordError('catalog', bug);
  assert.deepEqual(log.mock.calls.slice(before).map((c) => JSON.parse(c.arguments[0].slice(8))).map((l) => [l.name, l.message]),
    [['TypeError', "Cannot read properties of undefined (reading 'boom')"], ['Error', 'connection refused']]);
  const purgeError = new PurgeStepError('PURGE_PROVIDER_BUSY', 'busy');
  assert.equal(tx(fake()).translateError(purgeError), purgeError);
  const begin = fake({ fail: (sql) => { if (sql.startsWith('BEGIN')) throw Object.assign(new Error('x'), { code: '57014' }); } });
  await assert.rejects(tx(begin).mutate('u', H, assert.fail), { code: 'CATALOG_QUERY_TIMEOUT' });
  assert.deepEqual(begin.events, ['availability', 'connect', 'BEGIN', 'release']);
});

test('retryDeadlock: repite entera la transacción que PostgreSQL deshizo por un bloqueo mutuo, tres veces como mucho, y nada más', async () => {
  const run = async (codes, wrap = (code) => ({ code })) => {
    let calls = 0;
    const result = await retryDeadlock(async () => { const code = codes[calls]; calls += 1; if (code) throw Object.assign(new Error(code), wrap(code)); return 'ok'; }).catch((e) => e.message);
    return [result, calls];
  };
  assert.deepEqual(await run(['40P01', '40001']), ['ok', 3]);
  assert.deepEqual(await run(['40P01'], (sqlstate) => ({ code: 'CATALOG_UNAVAILABLE', detail: { sqlstate } })), ['ok', 2]);
  assert.deepEqual(await run(['40P01', '40P01', '40P01']), ['40P01', 3]);
  for (const code of ['23505', '57014', '08006', 'LEASE_FENCED']) assert.deepEqual(await run([code]), [code, 1], code);
});

test('publish: contadores en lista blanca y secuencias en orden con la revisión vigente', async () => {
  let revision = 7n; let seq = 9007199254740993n; const inserted = [];
  const db = fake({ rows: (sql, params) => {
    if (sql.startsWith('UPDATE catalog_libraries')) return [{ revision: String(++revision) }];
    if (sql.includes('max(event_seq)')) return [{ seq: String(seq++) }];
    if (sql.startsWith('INSERT INTO catalog_events')) inserted.push(params.slice(1, 5));
    return [];
  } });
  await tx(db).mutate('u', H, async ({ publish }) => {
    await assert.rejects(publish({ counters: { active: 1, revision: 1 } }), { name: 'TypeError', message: 'unknown library counter: revision' });
    assert.deepEqual(await publish({ events: [{ kind: 'A' }] }), { revision: '7', eventSeqs: ['9007199254740993'] });
    assert.deepEqual(await publish({ counters: { active: 1, pending: 1 }, events: [{ kind: 'B' }] }), { revision: '8', eventSeqs: ['9007199254740994'] });
  });
  assert.deepEqual(inserted, [['9007199254740993', 'gen', '7', 'A'], ['9007199254740994', 'gen', '8', 'B']]);
  assert.ok(db.events.includes('UPDATE catalog_libraries SET revision = revision + 1, active_count = active_count + $2, pending_count = pending_count - $3, updated_at = now() WHERE user_id = $1 RETURNING revision::text AS revision'));
});

test('D13.5 y D13.8: MAIN usa 5 s en lectura y mutación y bloquea ambas en cuarentena', async () => {
  for (const [call, begin] of [
    [(prefix) => prefix.manifest({ userId: 'u' }), SNAPSHOT],
    [(prefix) => prefix.cancelMain({ userId: 'u', ...H, packId: 'pk-12345678' }), 'BEGIN'],
  ]) {
    const db = fake({ quarantined: true });
    await assert.rejects(call(createPrefixPacks(db)), { code: 'VAULT_QUARANTINED', status: 409 });
    assert.deepEqual(db.events, ['availability', 'connect', begin, 'SET LOCAL statement_timeout = 5000', QUARANTINE, 'ROLLBACK', 'release']);
  }
});

test('D13.8: la Gallery tiene 1 s por sentencia y 2 s en total; al vencer destruye la conexión sin rechazos sin gestionar', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const lateFailure of [false, true]) {
    const { promise: started, resolve: start } = Promise.withResolvers();
    const { promise: pending, resolve: complete, reject: fail } = Promise.withResolvers();
    const beatSql = (sql) => sql.includes('FROM catalog_beats b WHERE');
    const db = fake({ fail: (sql) => { if (beatSql(sql)) { start(); return pending; } } });
    const queries = createCatalogQueries({ ...db, cursorKeys: [{ kid: 'k', secret: Buffer.alloc(32, 1) }] });
    const read = queries.getBeat({ userId: 'u', beatId: 'b' }).then(() => 'resolved', (e) => `${e.code}:${e.detail?.budget_ms}`);
    await started;
    assert.ok(db.events.includes('SET LOCAL statement_timeout = 1000'));
    t.mock.timers.tick(2000);
    // Tras el plazo, la consulta pendiente termina (o falla tarde): ya no puede cambiar la respuesta ni llegar a la conexión.
    if (lateFailure) fail(new Error('connection closed'));
    else complete();
    assert.equal(await read, 'CATALOG_QUERY_TIMEOUT:2000');
    // node:test falla ante un rechazo no gestionado cuando termina este turno.
    await nextTurn();
    assert.ok(beatSql(db.events.at(-2)));
    assert.equal(db.events.at(-1), 'destroy');
  }
});
