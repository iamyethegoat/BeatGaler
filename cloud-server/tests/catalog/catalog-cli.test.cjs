'use strict';
// CLI de operador del catálogo sin PostgreSQL (pools falsos, red denegada): ayuda y uso, readiness, allow-bots y el binario.
// Contra PostgreSQL real, allow-bots está en catalog-cli.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createCatalogCli, HELP } = require('../../operator/catalog-cli.js');
const { listMigrations } = require('../../postgres-migrations');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-catalog-cli-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const H = 'a'.repeat(64);
const write = (name, value) => { const p = path.join(TMP, name); fs.writeFileSync(p, JSON.stringify(value)); return p; };

// Pool falso: responde lo que diga `respond` y registra toda sentencia; `writes()` lista las que escribirían.
function fakePool(respond = () => undefined) {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push(String(sql));
      return respond(String(sql), params) ?? { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { async connect() { return client; }, statements, writes: () => statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)/i.test(s)) };
}
const rejects = (p, code, stop = null) => assert.rejects(p, (e) => {
  assert.equal(e.code, code, `código esperado ${code}, recibido ${e.code}: ${e.message}`);
  if (stop) assert.equal(e.stop, stop);
  return true;
});

test('ayuda y uso: sin comando o con uno retirado → USAGE sin tocar la base', async () => {
  const pool = fakePool();
  const c = createCatalogCli({ pool });
  assert.equal((await c.run(['--help'])).result.help, HELP);
  for (const word of ['readiness', 'allow-bots', 'ALREADY_ALLOWED', '--apply', 'dry-run', '--database-url']) assert.ok(HELP.includes(word), word);
  await rejects(c.run([]), 'USAGE');
  for (const old of ['inspect', 'activate', 'reset', 'rebind-chat']) await rejects(c.run([old]), 'USAGE');
  assert.equal(pool.statements.length, 0);
  assert.equal(c.describeError(new Error('x')).exit_code, 4);
});

test('migrations: solo lectura; dice las de esta release que la base no tiene', async () => {
  const known = listMigrations();
  const pool = fakePool((sql) => /FROM schema_migrations/.test(sql) ? { rows: known.slice(0, -1).map((m) => ({ version: m.version })) } : undefined);
  const { result } = await createCatalogCli({ pool }).run(['migrations']);
  assert.deepEqual(result, { command: 'migrations', applied: known.length - 1, pending: [known.at(-1).name] });
  assert.equal(pool.statements[0], 'BEGIN READ ONLY');
});

test('readiness: solo lectura; puertas COWORK sin permiso, archivos sin historial íntegro y delegadas en vuelo, filtrado por --user', async () => {
  // Sin las tablas de Cowork lo dice y no las consulta.
  const before = fakePool();
  assert.equal((await createCatalogCli({ pool: before }).run(['readiness'])).result.state, 'NOT_MIGRATED');
  assert.ok(!before.statements.some((s) => /catalog_cowork_operations c USING|FROM access_doors d|WITH current AS/.test(s)));
  const seen = [];
  const respond = (sql, params) => {
    if (/to_regclass\('public\.catalog_cowork_operations'\)/.test(sql)) return { rows: [{ ready: true }] };
    if (/FROM access_doors d/.test(sql)) { seen.push(['doors', params]); return { rows: [{ user_id: 'u1', door_id: 'door-1', state: 'ACTIVE', created_at: new Date(0), total: 3 }] }; }
    if (/WITH current AS/.test(sql)) { seen.push(['intact', params]); return { rows: [{ user_id: 'u1', beat_id: 'b1', beat_state: 'ACTIVE', slot_key: 'MASTER', file_id: 'f1', total: 1 }] }; }
    if (/JOIN catalog_cowork_operations c USING/.test(sql)) { seen.push(['delegated', params]); return { rows: [] }; }
    return undefined;
  };
  const pool = fakePool(respond);
  const c = createCatalogCli({ pool });
  const all = (await c.run(['readiness'])).result;
  assert.equal(all.state, 'REVIEW');
  assert.deepEqual(all.legacy_cowork_doors, { total: 3, truncated: true, items: [{ user_id: 'u1', door_id: 'door-1', state: 'ACTIVE', created_at: '1970-01-01T00:00:00.000Z' }] });
  assert.deepEqual(all.history_not_intact, { total: 1, truncated: false, items: [{ user_id: 'u1', beat_id: 'b1', beat_state: 'ACTIVE', slot_key: 'MASTER', file_id: 'f1' }] });
  assert.deepEqual(all.delegated_in_flight, { total: 0, truncated: false, items: [] });
  // La comprobación de historial repite la condición de 0090 sin bloqueos (la función bloquea filas y no corre en READ ONLY).
  const intactSql = pool.statements.find((s) => /WITH current AS/.test(s));
  assert.doesNotMatch(intactSql, /FOR (UPDATE|SHARE)|catalog_history_intact\(/);
  assert.match(intactSql, /l\.location = 'PRIMARY' AND l\.reference_class = 'KNOWN'/);
  assert.match(pool.statements.find((s) => /JOIN catalog_cowork_operations c USING/.test(s)), /NOT IN \('COMMITTED', 'CANCELED', 'FAILED'\)/);
  await c.run(['readiness', '--user', 'u1']);
  assert.deepEqual(seen.map(([k, p]) => [k, p[0]]), [['doors', null], ['intact', null], ['delegated', null], ['doors', 'u1'], ['intact', 'u1'], ['delegated', 'u1']]);
  assert.ok(pool.statements.some((s) => /^BEGIN READ ONLY/.test(s)));
  assert.equal(pool.writes().length, 0);
  const clean = fakePool((sql) => (/to_regclass/.test(sql) ? { rows: [{ ready: true }] } : undefined));
  assert.equal((await createCatalogCli({ pool: clean }).run(['readiness'])).result.state, 'CLEAR');
});

// Activación con estado (la lista cambia con el UPDATE), bots registrados y privilegios configurables.
function allowPool({ allowed = ['Bot01', 'Bot02'], rawList = null, bots = {}, privileges = { can_update: true, can_audit: true }, activation = true, environment = 'lab', updateRows = 1 } = {}) {
  const state = { list: rawList ?? JSON.stringify(allowed) };
  const respond = (sql, params) => {
    if (/AS can_audit/.test(sql)) return { rows: [privileges] };
    if (/^UPDATE catalog_native_activation/.test(sql.trim())) { if (updateRows === 1 && params[2] === state.list) state.list = params[0]; return { rows: [], rowCount: updateRows }; }
    if (/FROM catalog_native_activation/.test(sql)) return { rows: activation ? [{ environment_id: environment, transport_bot_ids: state.list, manifest_sha256: H }] : [] };
    if (/FROM transport_bots/.test(sql)) return { rows: params[0].filter((id) => bots[id]).map((id) => ({ id, quarantined: false, rotation_pending: false, ...bots[id] })) };
    if (/^INSERT INTO audit_events/.test(sql.trim())) return { rows: [], rowCount: 1 };
    return undefined;
  };
  const pool = fakePool(respond);
  return { pool, state };
}

test('allow-bots: manifiesto inválido, con secretos o con ids repetidos → STOP-CONTRACT antes de cualquier consulta', async () => {
  const { pool } = allowPool();
  const c = createCatalogCli({ pool });
  const base = { environment_id: 'lab', add_bot_ids: ['Bot05'], approval_ref: 'owner-2026-12-14' };
  await rejects(c.run(['allow-bots']), 'USAGE');
  await rejects(c.run(['allow-bots', '--manifest', write('ab1.json', { ...base, approval_ref: 'TODO' })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['allow-bots', '--manifest', write('ab2.json', { ...base, add_bot_ids: [] })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['allow-bots', '--manifest', write('ab3.json', { ...base, add_bot_ids: ['Bot 05'] })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['allow-bots', '--manifest', write('ab4.json', { ...base, add_bot_ids: ['Bot05', 'Bot05'] })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['allow-bots', '--manifest', write('ab5.json', { ...base, environment_id: 'entorno-x' })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['allow-bots', '--manifest', write('ab6.json', { ...base, bot_token: '123:abc' })]), 'MANIFEST_CONTAINS_SECRETS', 'STOP-CONTRACT');
  assert.equal(pool.statements.length, 0);
});

test('allow-bots dry-run: lectura READ ONLY, añade solo los que faltan al final sin reordenar, writes=0; todo presente → ALREADY_ALLOWED', async () => {
  const { pool, state } = allowPool({ bots: { Bot05: {}, Bot06: {} } });
  const c = createCatalogCli({ pool });
  const r = (await c.run(['allow-bots', '--manifest', write('ab-dry.json', { environment_id: 'lab', add_bot_ids: ['Bot06', 'Bot01', 'Bot05'], approval_ref: 'owner-ok' })])).result;
  assert.equal(r.outcome, 'WOULD_ALLOW'); assert.equal(r.writes, 0); assert.equal(r.mode, 'dry-run');
  assert.deepEqual(r.plan.current, ['Bot01', 'Bot02']);
  assert.deepEqual(r.plan.adding, ['Bot06', 'Bot05']);
  assert.deepEqual(r.plan.already_allowed, ['Bot01']);
  assert.deepEqual(r.plan.result, ['Bot01', 'Bot02', 'Bot06', 'Bot05']);
  assert.equal(r.plan.activation_manifest_sha256, H);
  assert.ok(pool.statements.some((s) => /^BEGIN READ ONLY/.test(s)) && !pool.statements.some((s) => /^LOCK TABLE/.test(s)));
  assert.equal(pool.writes().length, 0);
  assert.equal(state.list, '["Bot01","Bot02"]');
  const noop = (await c.run(['allow-bots', '--manifest', write('ab-noop.json', { environment_id: 'lab', add_bot_ids: ['Bot02', 'Bot01'], approval_ref: 'owner-ok' }), '--apply'])).result;
  assert.equal(noop.outcome, 'ALREADY_ALLOWED'); assert.equal(noop.writes, 0); assert.deepEqual(noop.transport_bot_ids, ['Bot01', 'Bot02']);
  assert.equal(pool.writes().length, 0);
});

test('allow-bots: cada precondición fallida se nombra y no escribe', async () => {
  const m = (over = {}) => write(`ab-stop-${Math.random().toString(16).slice(2)}.json`, { environment_id: 'lab', add_bot_ids: ['Bot05'], approval_ref: 'owner-ok', ...over });
  const cases = [
    [{ activation: false }, 'NOT_ACTIVATED', 'STOP-ENV'],
    [{ environment: 'prod', bots: { Bot05: {} } }, 'ENVIRONMENT_MISMATCH', 'STOP-ENV'],
    [{ bots: {} }, 'TRANSPORT_BOT_UNKNOWN', 'STOP-ENV'],
    [{ bots: { Bot05: { quarantined: true } } }, 'TRANSPORT_BOT_NOT_READY', 'STOP-ENV'],
    [{ bots: { Bot05: { rotation_pending: true } } }, 'TRANSPORT_BOT_NOT_READY', 'STOP-ENV'],
    [{ rawList: 'no-es-json', bots: { Bot05: {} } }, 'ACTIVATION_BOTS_INVALID', 'STOP-DATA'],
    [{ rawList: '[]', bots: { Bot05: {} } }, 'ACTIVATION_BOTS_INVALID', 'STOP-DATA'],
    [{ rawList: '["Bot01","Bot01"]', bots: { Bot05: {} } }, 'ACTIVATION_BOTS_INVALID', 'STOP-DATA'],
    [{ bots: { Bot05: {} }, privileges: { can_update: true, can_audit: false } }, 'ROLE_CANNOT_ALLOW_BOTS', 'STOP-ENV'],
    [{ bots: { Bot05: {} }, updateRows: 0 }, 'ACTIVATION_CHANGED', 'STOP-DATA'],
  ];
  for (const [opts, code, kind] of cases) {
    const { pool } = allowPool(opts);
    await rejects(createCatalogCli({ pool }).run(['allow-bots', '--manifest', m(), '--apply']), code, kind);
    assert.ok(!pool.statements.some((s) => /^INSERT INTO audit_events/.test(s.trim())), `${code}: sin auditoría`);
    assert.ok(pool.statements.includes('ROLLBACK'), `${code}: revierte`);
  }
});

test('allow-bots --apply: bloquea la tabla, actualiza solo transport_bot_ids (manifest_sha256 intacto) con guarda del valor leído y deja auditoría', async () => {
  const { pool, state } = allowPool({ bots: { Bot05: {}, Bot06: {} } });
  const updates = [];
  const c = createCatalogCli({ pool, randomUUID: () => 'fixed-uuid' });
  const inner = pool.connect;
  pool.connect = async () => { const client = await inner(); const q = client.query; return { ...client, async query(sql, params) { if (/^(UPDATE|INSERT)/.test(String(sql).trim())) updates.push({ sql: String(sql), params }); return q.call(client, sql, params); } }; };
  const manifest = { environment_id: 'lab', add_bot_ids: ['Bot05', 'Bot06'], approval_ref: 'owner-2026-12-14' };
  const r = (await c.run(['allow-bots', '--manifest', write('ab-apply.json', manifest), '--apply'])).result;
  assert.equal(r.outcome, 'ALLOWED'); assert.equal(r.writes, 2); assert.equal(r.audit_event_id, 'catalog-allow-bots-fixed-uuid');
  assert.deepEqual(r.transport_bot_ids, ['Bot01', 'Bot02', 'Bot05', 'Bot06']);
  assert.equal(state.list, '["Bot01","Bot02","Bot05","Bot06"]');
  const lockAt = pool.statements.findIndex((s) => /^LOCK TABLE catalog_native_activation/.test(s));
  const updateAt = pool.statements.findIndex((s) => /^UPDATE catalog_native_activation/.test(s.trim()));
  assert.ok(lockAt >= 0 && lockAt < updateAt);
  assert.equal(updates.length, 2);
  assert.match(updates[0].sql, /SET transport_bot_ids = \$1 WHERE environment_id = \$2 AND transport_bot_ids = \$3$/);
  assert.ok(!/manifest_sha256/.test(updates[0].sql));
  assert.deepEqual(updates[0].params, ['["Bot01","Bot02","Bot05","Bot06"]', 'lab', '["Bot01","Bot02"]']);
  assert.match(updates[1].sql, /^INSERT INTO audit_events/);
  const details = JSON.parse(updates[1].params[2]);
  assert.deepEqual(details.added, ['Bot05', 'Bot06']); assert.deepEqual(details.previous, ['Bot01', 'Bot02']);
  assert.equal(details.approval_ref, 'owner-2026-12-14'); assert.match(details.manifest_sha256, /^[0-9a-f]{64}$/);
  // repetir el mismo manifiesto → no-op
  assert.equal((await c.run(['allow-bots', '--manifest', write('ab-apply.json', manifest), '--apply'])).result.outcome, 'ALREADY_ALLOWED');
  assert.equal(updates.length, 2);
});

test('binario: --help sale 0; sin --database-url sale 2 e ignora DATABASE_URL heredada; nunca imprime la URL', () => {
  const bin = path.join(__dirname, '..', '..', 'operator', 'catalog-cli.js');
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0); assert.ok(help.stdout.includes('allow-bots'));
  const noUrl = spawnSync(process.execPath, [bin, 'readiness'],
    { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgres://ignored:secret@127.0.0.1:1/ignored' } });
  assert.equal(noUrl.status, 2);
  assert.ok(noUrl.stderr.includes('DATABASE_URL_REQUIRED'));
  assert.ok(!noUrl.stderr.includes('secret') && !noUrl.stdout.includes('secret'));
  const none = spawnSync(process.execPath, [bin], { encoding: 'utf8' });
  assert.equal(none.status, 2); assert.ok(none.stdout.includes('Uso:'));
});
