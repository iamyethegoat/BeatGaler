'use strict';
// T17-N — CLI nativa sin PostgreSQL real (pools falsos, red denegada): ayuda, uso, manifiestos (placeholders/secretos),
// inspect solo lectura con rol, dry-run sin escrituras para activate/reset, y el binario ignora DATABASE_URL. Ola 2: no hay
// rebind-chat (la biblioteca no tiene chat) y reset no registra ni retira chats.
// Las pruebas contra PostgreSQL real están en catalog-native-cli.integration.cjs (suite T17 del runner).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const cli = require('../../catalog/native-cli.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-t17-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const H = 'a'.repeat(64);
const write = (name, value) => { const p = path.join(TMP, name); fs.writeFileSync(p, JSON.stringify(value)); return p; };
const ACTIVATION = { environment_id: 'lab', run_id: 'run-1', transport_bot_ids: '["Bot20"]', direct_token_exposure: 'FRESH_BOTS', manifest_sha256: H, activated_at: new Date(0) };
const VAULT_ROW = (over = {}) => ({ id: 'v-u1', user_id: 'u1', telegram_chat_id: '-1001', transport_bot_id: 'Bot20', index_bootstrap_pending: false, catalog_native_eligible: false,
  index_pin_restricted_bot_id: null, index_pin_restricted_at: null, project_media_restricted_bot_id: null, pointer: { index_message_id: '7' }, quota_index_message_id: '7',
  library_beats: 3, trash_purges: 0, trash_purges_open: 0, reservations: 0, project_uploads: 0, legacy_project_copies: 0, direct_operations_live: 0, capabilities_live: 1,
  garbage_journal: 0, index_observations: 0, catalog: null, catalog_chats: null, quarantined: false, ...over });

// Pool falso: responde por patrón y registra toda sentencia; `writes()` lista las que escribirían.
function fakePool({ activation = ACTIVATION, canWrite = false, vaults = [VAULT_ROW()], cutover = 'READY', libraries = [], quarantined = 0, respond = null } = {}) {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      const text = String(sql); statements.push(text);
      if (respond) { const r = respond(text, params); if (r !== undefined) return r; }
      if (/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|LOCK TABLE)/.test(text.trim())) return { rows: [], rowCount: 0 };
      if (/has_table_privilege/.test(text)) return { rows: [{ role: 'lab_admin', can_write: canWrite }] };
      if (/FROM catalog_native_activation/.test(text)) return { rows: activation ? [activation] : [] };
      if (/FROM control_plane_cutovers/.test(text)) return { rows: cutover ? [{ state: cutover }] : [] };
      if (/count\(\*\)::int AS n FROM catalog_libraries/.test(text)) return { rows: [{ n: libraries.length }] };
      if (/count\(DISTINCT user_id\)::int AS n FROM control_plane_flush_quarantine/.test(text)) return { rows: [{ n: quarantined }] };
      if (/FROM vaults v WHERE/.test(text)) return { rows: params[0] == null ? vaults : vaults.filter((v) => v.user_id === params[0]) };
      if (/SELECT id, user_id FROM vaults WHERE user_id/.test(text)) return { rows: vaults.filter((v) => v.user_id === params[0]).map((v) => ({ id: v.id, user_id: v.user_id })) };
      if (/UNION ALL SELECT 'vaults'/.test(text)) return { rows: [] };
      if (/FROM catalog_libraries WHERE user_id/.test(text)) return { rows: libraries.filter((l) => l.user_id === params[0]) };
      if (/AS legacy_ops/.test(text)) return { rows: [{ legacy_ops: 0, catalog_ops: 0 }] };
      if (/count\(\*\)::int AS n FROM control_plane_flush_quarantine WHERE user_id/.test(text)) return { rows: [{ n: 0 }] };
      if (/FROM catalog_library_chats WHERE provider = 'telegram' AND chat_id = ANY/.test(text)) return { rows: [] };
      if (/FROM catalog_generations WHERE user_id = \$1 ORDER BY created_at/.test(text)) return { rows: [] };
      if (/SELECT id FROM users ORDER BY id/.test(text)) return { rows: vaults.map((v) => ({ id: v.user_id })) };
      if (/SELECT user_id, id, telegram_chat_id FROM vaults ORDER BY user_id/.test(text)) return { rows: vaults.map((v) => ({ user_id: v.user_id, id: v.id, telegram_chat_id: v.telegram_chat_id })) };
      if (/FROM catalog_libraries ORDER BY user_id/.test(text)) return { rows: libraries };
      if (/FROM pg_roles/.test(text)) return { rows: [{ rolcanlogin: false }] };
      if (/FROM pg_stat_activity/.test(text)) return { rows: [{ n: 0 }] };
      if (/FROM transport_bots/.test(text)) return { rows: [{ id: 'Bot20', quarantined: false, rotation_pending: false }] };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { async connect() { return client; }, statements, writes: () => statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)/i.test(s)) };
}
const rejects = (p, code, stop = null) => assert.rejects(p, (e) => { assert.equal(e.code, code, `código esperado ${code}, recibido ${e.code}: ${e.message}`); if (stop) assert.equal(e.stop, stop); return true; });

test('ayuda y uso: --help documenta los cuatro comandos y el dry-run por defecto; sin comando, con rebind-chat o con comandos de la ruta histórica → USAGE sin tocar la base', async () => {
  const pool = fakePool();
  const c = cli.createNativeCli({ pool });
  const help = (await c.run(['--help'])).result.help;
  for (const word of ['inspect', 'activate', 'reset', 'allow-bots', 'ALREADY_ALLOWED', '--apply', 'dry-run', '--database-url', 'NOT_QUERIED', 'STOP-DATA']) assert.ok(help.includes(word), word);
  assert.ok(!help.includes('rebind'), 'Ola 2: rebind-chat no existe');
  assert.equal(help, cli.HELP);
  await rejects(c.run([]), 'USAGE');
  for (const old of ['import-shadow', 'compare', 'freeze', 'drain', 'cutover', 'export-rollback', 'return-legacy', 'rebind-chat']) await rejects(c.run([old]), 'USAGE');
  await rejects(c.run(['rebind-chat', '--manifest', write('rebind.json', { environment_id: 'lab', user_id: 'u1' }), '--apply']), 'USAGE');
  await rejects(c.run(['inspect']), 'USAGE'); // --environment obligatorio
  await rejects(c.run(['inspect', '--environment', 'lab', '--telegram']), 'USAGE'); // Telegram nunca se consulta
  await rejects(c.run(['reset', '--apply']), 'USAGE'); // --manifest obligatorio
  assert.equal(pool.statements.length, 0);
  assert.equal(c.describeError(new Error('x')).exit_code, 4);
});

test('manifiestos: placeholders, formatos, secretos y WAIVED_TEST_ONLY se rechazan con STOP-CONTRACT antes de cualquier consulta', async () => {
  const pool = fakePool();
  const c = cli.createNativeCli({ pool });
  const base = { environment_id: 'lab', run_id: 'run-1', user_id: 'u1', vault_id: 'v-u1', inventory_sha256: H, approval: { marked_discardable: true, ref: 'purp-2026-11-09' } };
  await rejects(c.run(['reset', '--manifest', write('r1.json', { ...base, run_id: 'identificador-unico' })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['reset', '--manifest', write('r2.json', { ...base, inventory_sha256: 'not-a-hash' })]), 'MANIFEST_FIELD_INVALID', 'STOP-CONTRACT');
  await rejects(c.run(['reset', '--manifest', write('r4.json', { ...base, approval: { marked_discardable: false, ref: 'x1' } })]), 'VAULT_NOT_MARKED_DISCARDABLE', 'STOP-APPROVAL');
  await rejects(c.run(['reset', '--manifest', write('r5.json', { ...base, notes: { bot_token: '123:abc' } })]), 'MANIFEST_CONTAINS_SECRETS', 'STOP-CONTRACT');
  await rejects(c.run(['reset', '--manifest', write('r6.json', { ...base, source: 'postgres://user:pw@host/db' })]), 'MANIFEST_CONTAINS_SECRETS', 'STOP-CONTRACT');
  fs.writeFileSync(path.join(TMP, 'bad.json'), '{nope');
  await rejects(c.run(['reset', '--manifest', path.join(TMP, 'bad.json')]), 'MANIFEST_INVALID_JSON', 'STOP-CONTRACT');
  const act = { environment_id: 'lab', run_id: 'run-1', transport_bot_ids: ['Bot20'], direct_token_exposure: 'WAIVED_TEST_ONLY', instance_inventory: [{ id: 'cloud-1', stopped: true }], inspect: { inventory_sha256: H, approval_ref: 'ok' }, credential_fence: { old_db_role: 'old', token_rotation_proof_ref: 'p1', transport_fence_proof_ref: 'p2' } };
  await rejects(c.run(['activate', '--manifest', write('a1.json', act), '--auth-json', write('auth.json', { users: [] })]), 'TOKEN_EXPOSURE_WAIVED', 'STOP-CONTRACT');
  await rejects(c.run(['activate', '--manifest', write('a2.json', { ...act, direct_token_exposure: 'FRESH_BOTS', instance_inventory: [{ id: 'cloud-1', stopped: false }] }), '--auth-json', write('auth.json', { users: [] })]), 'INSTANCES_NOT_DRAINED', 'STOP-ENV');
  await rejects(c.run(['activate', '--manifest', write('a3.json', { ...act, direct_token_exposure: 'FRESH_BOTS' })]), 'USAGE'); // --auth-json obligatorio
  assert.equal(pool.statements.length, 0, 'ninguna consulta antes de validar el manifiesto');
});

test('REUSED_UNROTATED: exige aprobación real, rol dedicado, cero backends legacy y reporta riesgos sin alegar rotación', async () => {
  const { deterministicId } = require('../../legacy-import-executor.js');
  const vault = VAULT_ROW({ id: deterministicId('vlt', 'u1', '-1001') });
  const auth = write('auth-reused.json', { users: [{ id: 'u1', storageChatId: '-1001' }] });
  const respond = (sql) => {
    if (/has_table_privilege/.test(sql)) return { rows: [{ role: 'beatgaler_catalog_rt', can_write: true }] };
    if (/FROM pg_roles/.test(sql)) return { rows: [{ rolcanlogin: true }] };
    return undefined;
  };
  const pool = fakePool({ activation: null, vaults: [vault], respond });
  const client = cli.createNativeCli({ pool });
  const hash = (await client.run(['inspect', '--environment', 'lab', '--allow-write-role'])).result.inventory_sha256;
  const manifest = {
    environment_id: 'lab', run_id: 'reuse-1', transport_bot_ids: ['Bot20'],
    direct_token_exposure: 'REUSED_UNROTATED',
    instance_inventory: [{ id: 'old-cloud', stopped: true }],
    inspect: { inventory_sha256: hash, approval_ref: 'owner-inspected' },
    credential_fence: { old_db_role: 'galer_admin' },
    owner_decision_ref: 'owner-no-rotation-2026-11-19',
  };
  const exec = async (obj, targetPool = pool) => cli.createNativeCli({ pool: targetPool }).run([
    'activate', '--manifest', write('reuse.json', obj), '--auth-json', auth,
  ]);
  await rejects(exec(manifest), 'UNROTATED_BOTS_NOT_APPROVED', 'STOP-APPROVAL');
  const approved = { ...manifest, reuse_risk_accepted: true };
  const result = (await exec(approved)).result;
  assert.equal(result.outcome, 'WOULD_ACTIVATE');
  assert.equal(result.writes, 0);
  assert.ok(result.plan.checks.includes('UNROTATED_BOT_RISK_ACCEPTED'));
  assert.ok(result.plan.checks.includes('OLD_ROLE_ZERO_BACKENDS_NOLOGIN_NOT_PROVEN'));
  assert.ok(result.plan.remaining_risks.includes('EXISTING_TELEGRAM_TOKENS_NOT_REVOKED'));
  assert.ok(!result.plan.checks.includes('OLD_ROLE_NOLOGIN_0_BACKENDS'));
  assert.equal(pool.writes().length, 0);
  const wrongRole = fakePool({ activation: null, vaults: [vault] });
  await rejects(exec(approved, wrongRole), 'NEW_RUNTIME_ROLE_REQUIRED', 'STOP-ENV');
  const activeOld = fakePool({ activation: null, vaults: [vault],
    respond: (s) => /FROM pg_stat_activity/.test(s) ? { rows: [{ n: 1 }] } : respond(s) });
  await rejects(exec(approved, activeOld), 'OLD_ROLE_BACKENDS_ALIVE', 'STOP-ENV');
});

test('test_account_reset: five approved SQL accounts deleted atomically with activation, no Telegram writes, stale digest blocked', async () => {
  const { deterministicId } = require('../../legacy-import-executor.js');
  const { canonicalJson } = require('../../catalog/authority.js');
  const crypto = require('node:crypto');
  const ids = ['test-a','test-b','test-c','test-d','test-e'];
  const vaults = ids.map((id, i) => VAULT_ROW({
    id: deterministicId('vlt', id, String(-1000 - i)), user_id: id,
    telegram_chat_id: String(-1000 - i),
    library_beats: i === 0 ? 28 : 0, direct_operations_live: 0,
    capabilities_live: 0,
  }));
  const auth = write('reset-auth.json', { users: ids.map((id, i) =>
    ({ id, storageChatId: String(-1000 - i) })) });
  const hash = crypto.createHash('sha256').update(canonicalJson(ids)).digest('hex');
  let didDelete = false;
  const respond = (q) => {
    if (/has_table_privilege/.test(q)) return { rows: [{ role: 'beatgaler_catalog_rt', can_write: true }] };
    if (/FROM pg_roles/.test(q)) return { rows: [{ rolcanlogin: true }] };
    if (/AS legacy_beats/.test(q)) return { rows: [{ users: 5, vaults: 5, legacy_beats: 28, native_libraries: 0 }] };
    if (/^SELECT id FROM users ORDER BY id/.test(q)) return { rows: ids.map(id => ({id})) };
    if (/^DELETE FROM users/.test(q)) { didDelete = true; return { rows: [], rowCount: 5 }; }
    if (/SELECT \(SELECT count\(\*\)::int FROM users\) AS users, \(SELECT count\(\*\)::int FROM vaults\) AS vaults/.test(q))
      return { rows: [{ users: didDelete ? 0 : 5, vaults: didDelete ? 0 : 5 }] };
    return undefined;
  };
  const pool = fakePool({ activation: null, vaults, respond });
  const client = cli.createNativeCli({ pool });
  const inspect = await client.run(['inspect', '--environment', 'lab', '--allow-write-role']);
  const manifest = {
    environment_id: 'lab', run_id: 'test-reset-1',
    transport_bot_ids: ['Bot20'], direct_token_exposure: 'REUSED_UNROTATED',
    reuse_risk_accepted: true, owner_decision_ref: 'owner-2026-11-19',
    instance_inventory: [{ id: 'legacy-cloud', stopped: true }],
    inspect: { inventory_sha256: inspect.result.inventory_sha256, approval_ref: 'owner-approved' },
    credential_fence: { old_db_role: 'galer_admin' },
    test_account_reset: {
      owner_approved: true, approval_ref: 'owner-five-disposable-users',
      expected_users: 5, expected_vaults: 5, expected_legacy_beats: 28,
      user_ids_sha256: hash,
    },
  };
  const file = write('reset-five-manifest.json', manifest);
  const dry = (await client.run(['activate', '--manifest', file, '--auth-json', auth])).result;
  assert.equal(dry.outcome, 'WOULD_ACTIVATE');
  assert.equal(dry.plan.test_account_reset.telegram_media_deleted, 0);
  assert.equal(pool.writes().length, 0);
  assert.equal(didDelete, false);
  await rejects(client.run(['activate', '--manifest', write('bad-reset.json', {
    ...manifest, test_account_reset: { ...manifest.test_account_reset, user_ids_sha256: 'a'.repeat(64) },
  }), '--auth-json', auth, '--apply']), 'TEST_ACCOUNT_SET_CHANGED', 'STOP-DATA');
  assert.equal(didDelete, false);
  const result = (await client.run(['activate', '--manifest', file, '--auth-json', auth, '--apply'])).result;
  assert.equal(result.outcome, 'ACTIVATED');
  assert.equal(didDelete, true);
  const writes = pool.writes();
  assert.ok(writes.some(q => /^DELETE FROM users/.test(q)));
  assert.ok(writes.some(q => /^INSERT INTO catalog_native_activation/.test(q)));
  assert.ok(writes.findIndex(q=>/^DELETE FROM users/.test(q)) < writes.findIndex(q=>/^INSERT INTO catalog_native_activation/.test(q)));
});

test('one legacy test vault ID mismatch: only accepted when five disposable SQL accounts are atomically reset', async () => {
  const {deterministicId}=require('../../legacy-import-executor.js');
  const {canonicalJson}=require('../../catalog/authority.js');
  const crypto=require('node:crypto');
  const ids=['id1','id2','id3','id4','id5'];
  const all=ids.map((id,n)=>VAULT_ROW({
    id: n===2?'legacy-foreign-vault-id':deterministicId('vlt',id,String(-11001-n)),
    user_id:id,telegram_chat_id:String(-11001-n),library_beats:n===0?28:0,
    direct_operations_live:0,quarantined:false,
  }));
  const json=write('one-legacy-id.json',{users:ids.map((id,n)=>({id,storageChatId:String(-11001-n)}))});
  const respond=(q)=>{
    if(/has_table_privilege/.test(q))return {rows:[{role:'beatgaler_catalog_rt',can_write:true}]};
    if(/FROM pg_roles/.test(q))return {rows:[{rolcanlogin:true}]};
    if(/AS legacy_beats/.test(q))return {rows:[{users:5,vaults:5,legacy_beats:28,native_libraries:0}]};
    if(/^SELECT id FROM users ORDER BY id/.test(q))return {rows:ids.map(id=>({id}))};
    return undefined;
  };
  async function run(vaults,exceptionCount){
    const pool=fakePool({activation:null,vaults,respond});
    const client=cli.createNativeCli({pool});
    const inv=(await client.run(['inspect','--environment','lab','--allow-write-role'])).result;
    const act={
      environment_id:'lab',run_id:'legacy-one-id',transport_bot_ids:['Bot20'],
      direct_token_exposure:'REUSED_UNROTATED',reuse_risk_accepted:true,
      owner_decision_ref:'owner-approved',instance_inventory:[{id:'old-stopped',stopped:true}],
      inspect:{inventory_sha256:inv.inventory_sha256,approval_ref:'owner-approved'},
      credential_fence:{old_db_role:'galer_admin'},
      test_account_reset:{
        owner_approved:true,approval_ref:'five-test-accounts',
        expected_users:5,expected_vaults:5,expected_legacy_beats:28,
        user_ids_sha256:crypto.createHash('sha256').update(canonicalJson(ids)).digest('hex'),
        approved_vault_id_mismatch_count:exceptionCount,
      },
    };
    return client.run(['activate','--manifest',write('known-one-id-'+exceptionCount+'.json',act),'--auth-json',json]);
  }
  const accepted=(await run(all,1)).result;
  assert.equal(accepted.outcome,'WOULD_ACTIVATE');
  assert.equal(accepted.plan.approved_test_vault_id_mismatch,1);
  assert.ok(accepted.plan.checks.includes('ONE_LEGACY_TEST_VAULT_ID_TO_BE_DELETED'));
  await rejects(run(all,0),'JSON_SQL_MISMATCH','STOP-DATA');
  const two=all.map(x=>({...x}));
  two[3].id='second-foreign-vault-id';
  await rejects(run(two,1),'JSON_SQL_MISMATCH','STOP-DATA');
});

test('inspect: transacción READ ONLY, rol con escritura rechazado salvo --allow-write-role, Telegram NOT_QUERIED, hash determinista, divergencia R12 informada y 0 escrituras', async () => {
  await rejects(cli.createNativeCli({ pool: fakePool({ canWrite: true }) }).run(['inspect', '--environment', 'lab']), 'INSPECT_ROLE_CAN_WRITE', 'STOP-ENV');
  await rejects(cli.createNativeCli({ pool: fakePool({ activation: { ...ACTIVATION, environment_id: 'other' } }) }).run(['inspect', '--environment', 'lab']), 'ENVIRONMENT_MISMATCH', 'STOP-ENV');
  const pool = fakePool({ canWrite: true });
  const c = cli.createNativeCli({ pool, now: () => new Date(0) });
  const authJson = write('auth-r12.json', { users: [{ id: 'u1', storageChatId: '-1009' }] }); // JSON apunta a otro chat → id de vault y chat divergen
  const out = path.join(TMP, 'inspect.json');
  const a = (await c.run(['inspect', '--environment', 'lab', '--allow-write-role', '--auth-json', authJson, '--out', out])).result;
  const b = (await c.run(['inspect', '--environment', 'lab', '--allow-write-role'])).result;
  assert.equal(a.read_only, true); assert.equal(a.telegram, 'NOT_QUERIED'); assert.equal(a.control_plane.mode, 'postgres');
  assert.equal(a.vaults.length, 1); assert.equal(a.vaults[0].counts.library_beats, 3); assert.equal(a.vaults[0].pointer.index_message_id, '7');
  assert.equal(a.vaults[0].json_compat.vault_id_diverges, true); assert.equal(a.vaults[0].json_compat.chat_diverges, true); assert.equal(a.counts.diverging_vaults, 1);
  assert.equal(b.vaults[0].json_compat, 'NOT_COMPARED');
  assert.equal(a.inventory_sha256, b.inventory_sha256, 'el hash cubre solo SQL: no cambia con --auth-json');
  assert.equal(a.vaults[0].inventory_sha256, b.vaults[0].inventory_sha256);
  assert.deepEqual(a.discardable, []);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).inventory_sha256, a.inventory_sha256);
  assert.ok(pool.statements.some((s) => /^BEGIN READ ONLY/.test(s)) && pool.statements.some((s) => /REPEATABLE READ READ ONLY/.test(s)));
  assert.equal(pool.writes().length, 0);
});

test('inspect Ola 6 · S9: sección ola6 de solo lectura (puertas COWORK sin permiso, archivos sin historial íntegro, delegadas en vuelo), fuera del hash y filtrada por --user', async () => {
  // Sin las migraciones de la Ola 6 la sección lo dice y no consulta sus tablas.
  const before = fakePool({ canWrite: false });
  const old = (await cli.createNativeCli({ pool: before }).run(['inspect', '--environment', 'lab'])).result;
  assert.deepEqual(old.ola6, { state: 'NOT_MIGRATED' });
  assert.ok(!before.statements.some((s) => /catalog_cowork_operations c USING|FROM access_doors d|WITH current AS/.test(s)));
  const seen = [];
  const respond = (sql, params) => {
    if (/to_regclass\('public\.catalog_cowork_operations'\)/.test(sql)) return { rows: [{ ready: true }] };
    if (/FROM access_doors d/.test(sql)) { seen.push(['doors', params]); return { rows: [{ user_id: 'u1', door_id: 'door-1', state: 'ACTIVE', created_at: new Date(0), total: 3 }] }; }
    if (/WITH current AS/.test(sql)) { seen.push(['intact', params]); return { rows: [{ user_id: 'u1', beat_id: 'b1', beat_state: 'ACTIVE', slot_key: 'MASTER', file_id: 'f1', total: 1 }] }; }
    if (/JOIN catalog_cowork_operations c USING/.test(sql)) { seen.push(['delegated', params]); return { rows: [] }; }
    return undefined;
  };
  const pool = fakePool({ respond });
  const c = cli.createNativeCli({ pool, now: () => new Date(0) });
  const all = (await c.run(['inspect', '--environment', 'lab'])).result;
  assert.equal(all.ola6.state, 'REVIEW');
  assert.deepEqual(all.ola6.legacy_cowork_doors, { total: 3, truncated: true, items: [{ user_id: 'u1', door_id: 'door-1', state: 'ACTIVE', created_at: '1970-01-01T00:00:00.000Z' }] });
  assert.deepEqual(all.ola6.history_not_intact, { total: 1, truncated: false, items: [{ user_id: 'u1', beat_id: 'b1', beat_state: 'ACTIVE', slot_key: 'MASTER', file_id: 'f1' }] });
  assert.deepEqual(all.ola6.delegated_in_flight, { total: 0, truncated: false, items: [] });
  assert.equal(all.inventory_sha256, old.inventory_sha256, 'la sección ola6 no entra en el hash que activate y reset recalculan');
  // La comprobación de historial repite la condición de 0090 sin bloqueos (la función bloquea filas y no corre en READ ONLY).
  const intactSql = pool.statements.find((s) => /WITH current AS/.test(s));
  assert.doesNotMatch(intactSql, /FOR (UPDATE|SHARE)|catalog_history_intact\(/);
  assert.match(intactSql, /l\.location = 'PRIMARY' AND l\.reference_class = 'KNOWN'/);
  assert.match(pool.statements.find((s) => /JOIN catalog_cowork_operations c USING/.test(s)), /NOT IN \('COMMITTED', 'CANCELED', 'FAILED'\)/);
  await c.run(['inspect', '--environment', 'lab', '--user', 'u1']);
  assert.deepEqual(seen.map(([k, p]) => [k, p[0]]), [['doors', null], ['intact', null], ['delegated', null], ['doors', 'u1'], ['intact', 'u1'], ['delegated', 'u1']]);
  assert.ok(pool.statements.some((s) => /^BEGIN READ ONLY/.test(s)));
  assert.equal(pool.writes().length, 0);
  // Todo limpio → CLEAR.
  const clean = fakePool({ respond: (sql) => (/to_regclass/.test(sql) ? { rows: [{ ready: true }] } : undefined) });
  assert.equal((await cli.createNativeCli({ pool: clean }).run(['inspect', '--environment', 'lab'])).result.ola6.state, 'CLEAR');
});

test('inspect interrumpe la lectura, revierte y libera el cliente ante un fallo SQL', async (t) => {
  const out = path.join(TMP, 'failed-inspect.json');
  const readError = Object.assign(new Error('fallo de lectura simulado'), { code: '57014' });
  const query = t.mock.fn(async (sql) => {
    if (/has_table_privilege/.test(sql)) throw readError;
    return { rows: [] };
  });
  const release = t.mock.fn(() => {
    assert.equal(query.mock.calls.at(-1)?.arguments[0], 'ROLLBACK');
  });
  const pool = { async connect() { return { query, release }; } };

  await assert.rejects(cli.createNativeCli({ pool }).run(['inspect', '--environment', 'lab', '--out', out]), (error) => error === readError);
  assert.deepEqual(query.mock.calls.map(({ arguments: [sql] }) => sql).filter((sql) => !sql.includes('has_table_privilege')), [
    'BEGIN READ ONLY', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY', 'ROLLBACK',
  ]);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(fs.existsSync(out), false);
});

test('dry-run por defecto: activate y reset solo leen (BEGIN READ ONLY), devuelven el plan WOULD_* y writes=0; activate repetido con el mismo manifiesto → ALREADY_ACTIVATED', async () => {
  const auth = write('auth-ok.json', { users: [{ id: 'u1', storageChatId: '-1001' }] });
  // activate sin activación previa, con vault cuyo id coincide con el determinista del importador
  const { deterministicId } = require('../../legacy-import-executor.js');
  const vault = VAULT_ROW({ id: deterministicId('vlt', 'u1', '-1001') });
  const p1 = fakePool({ activation: null, vaults: [vault] });
  const c1 = cli.createNativeCli({ pool: p1 });
  const invSha = (await c1.run(['inspect', '--environment', 'lab', '--allow-write-role'])).result.inventory_sha256;
  const act = { environment_id: 'lab', run_id: 'run-1', transport_bot_ids: ['Bot20'], direct_token_exposure: 'FRESH_BOTS', instance_inventory: [{ id: 'cloud-1', stopped: true }], inspect: { inventory_sha256: invSha, approval_ref: 'sol-ok' }, credential_fence: { old_db_role: 'old_role', token_rotation_proof_ref: 'E29', transport_fence_proof_ref: 'E29-b' } };
  const r1 = (await c1.run(['activate', '--manifest', write('act.json', act), '--auth-json', auth])).result;
  assert.equal(r1.outcome, 'WOULD_ACTIVATE'); assert.equal(r1.writes, 0); assert.equal(r1.mode, 'dry-run'); assert.ok(r1.plan.checks.includes('OLD_ROLE_NOLOGIN_0_BACKENDS'));
  assert.equal(p1.writes().length, 0); assert.ok(p1.statements.every((s) => !/^BEGIN$/.test(s.trim())));
  await rejects(c1.run(['activate', '--manifest', write('act-bad.json', { ...act, inspect: { ...act.inspect, inventory_sha256: 'b'.repeat(64) } }), '--auth-json', auth]), 'INVENTORY_CHANGED', 'STOP-DATA');
  await rejects(c1.run(['activate', '--manifest', write('act.json', act), '--auth-json', write('auth-bad.json', { users: [{ id: 'u1', storageChatId: '-1001' }, { id: 'u2' }] })]), 'JSON_SQL_MISMATCH', 'STOP-DATA');
  await rejects(cli.createNativeCli({ pool: fakePool({ activation: null, vaults: [vault], cutover: null }) }).run(['activate', '--manifest', write('act.json', act), '--auth-json', auth]), 'CONTROL_PLANE_NOT_POSTGRES', 'STOP-ENV');
  await rejects(cli.createNativeCli({ pool: fakePool({ activation: null, vaults: [vault], respond: (t) => (/FROM pg_roles/.test(t) ? { rows: [{ rolcanlogin: true }] } : undefined) }) }).run(['activate', '--manifest', write('act.json', act), '--auth-json', auth]), 'OLD_ROLE_CAN_LOGIN', 'STOP-ENV');
  // ya activado con el mismo manifiesto → no-op; con otro → STOP-CONTRACT
  const sha = require('crypto').createHash('sha256').update(require('../../catalog/authority.js').canonicalJson(act)).digest('hex');
  assert.equal((await cli.createNativeCli({ pool: fakePool({ activation: { ...ACTIVATION, manifest_sha256: sha }, vaults: [vault] }) }).run(['activate', '--manifest', write('act.json', act), '--auth-json', auth])).result.outcome, 'ALREADY_ACTIVATED');
  await rejects(cli.createNativeCli({ pool: fakePool({ vaults: [vault] }) }).run(['activate', '--manifest', write('act.json', act), '--auth-json', auth]), 'ENVIRONMENT_ALREADY_ACTIVATED', 'STOP-CONTRACT');
  // reset en dry-run (Ola 2: sin chats; el vault puede seguir apuntando a su chat antiguo, que nadie toca)
  const p2 = fakePool();
  const c2 = cli.createNativeCli({ pool: p2 });
  const invU1 = (await c2.run(['inspect', '--environment', 'lab', '--allow-write-role', '--user', 'u1'])).result.vaults[0].inventory_sha256;
  const rs = { environment_id: 'lab', run_id: 'run-1', user_id: 'u1', vault_id: 'v-u1', inventory_sha256: invU1, approval: { marked_discardable: true, ref: 'purp-ok' } };
  await rejects(c2.run(['reset', '--manifest', write('rs0.json', { ...rs, vault_id: 'v-OTHER' })]), 'VAULT_ID_MISMATCH', 'STOP-DATA');
  const p3 = fakePool();
  const r3 = (await cli.createNativeCli({ pool: p3, randomUUID: () => '0000-fixed' }).run(['reset', '--manifest', write('rs1.json', rs)])).result;
  assert.equal(r3.outcome, 'WOULD_RESET'); assert.equal(r3.writes, 0); assert.equal(r3.plan.generation_id, 'reset-0000-fixed'); assert.equal(r3.plan.library, 'INSERT POSTGRES');
  assert.equal('chats' in r3.plan, false); assert.equal('rebind_id' in r3.plan, false);
  assert.deepEqual(r3.plan.not_done, ['no chat registered or retired (the library lives in the shared drawers)', 'no DELETE of legacy rows', 'no media or INDEX deletion in Telegram (T24-N, separate authorization)']);
  await rejects(cli.createNativeCli({ pool: fakePool() }).run(['reset', '--manifest', write('rs2.json', { ...rs, inventory_sha256: 'c'.repeat(64) })]), 'INVENTORY_CHANGED', 'STOP-DATA');
  await rejects(cli.createNativeCli({ pool: fakePool({ vaults: [VAULT_ROW({ direct_operations_live: 1 })] }) }).run(['reset', '--manifest', write('rs3.json', { ...rs, inventory_sha256: (await cli.createNativeCli({ pool: fakePool({ vaults: [VAULT_ROW({ direct_operations_live: 1 })] }) }).run(['inspect', '--environment', 'lab', '--allow-write-role'])).result.vaults[0].inventory_sha256 })]), 'LEGACY_OPERATIONS_IN_FLIGHT', 'STOP-DATA');
  await rejects(cli.createNativeCli({ pool: fakePool({ libraries: [{ user_id: 'u1', authority: 'POSTGRES', active_generation_id: 'native-1', epoch: '1' }] }) }).run(['reset', '--manifest', write('rs4.json', rs)]), 'LIBRARY_ALREADY_NATIVE', 'STOP-DATA');
  await rejects(cli.createNativeCli({ pool: fakePool({ activation: null }) }).run(['reset', '--manifest', write('rs5.json', rs)]), 'NOT_ACTIVATED', 'STOP-ENV');
  for (const p of [p2, p3]) assert.equal(p.writes().length, 0);
});

// allow-bots: activación con estado (la lista cambia con el UPDATE), bots registrados y privilegios configurables.
function allowPool({ allowed = ['Bot01', 'Bot02'], rawList = null, bots = {}, privileges = { can_update: true, can_audit: true }, activation = true, environment = 'lab', updateRows = 1 } = {}) {
  const state = { list: rawList ?? JSON.stringify(allowed) };
  const respond = (sql, params) => {
    if (/AS can_audit/.test(sql)) return { rows: [privileges] };
    if (/^UPDATE catalog_native_activation/.test(sql.trim())) { if (updateRows === 1 && params[2] === state.list) state.list = params[0]; return { rows: [], rowCount: updateRows }; }
    if (/FROM catalog_native_activation/.test(sql)) return { rows: activation ? [{ ...ACTIVATION, environment_id: environment, transport_bot_ids: state.list }] : [] };
    if (/FROM transport_bots/.test(sql)) return { rows: params[0].filter((id) => bots[id]).map((id) => ({ id, quarantined: false, rotation_pending: false, ...bots[id] })) };
    if (/^INSERT INTO audit_events/.test(sql.trim())) return { rows: [], rowCount: 1 };
    return undefined;
  };
  const pool = fakePool({ respond });
  return { pool, state };
}

test('allow-bots: manifiesto inválido, con secretos o con ids repetidos → STOP-CONTRACT antes de cualquier consulta', async () => {
  const { pool } = allowPool();
  const c = cli.createNativeCli({ pool });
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
  const c = cli.createNativeCli({ pool });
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
    await rejects(cli.createNativeCli({ pool }).run(['allow-bots', '--manifest', m(), '--apply']), code, kind);
    assert.ok(!pool.statements.some((s) => /^INSERT INTO audit_events/.test(s.trim())), `${code}: sin auditoría`);
    assert.ok(pool.statements.includes('ROLLBACK'), `${code}: revierte`);
  }
});

test('allow-bots --apply: bloquea la tabla, actualiza solo transport_bot_ids (manifest_sha256 intacto) con guarda del valor leído y deja auditoría', async () => {
  const { pool, state } = allowPool({ bots: { Bot05: {}, Bot06: {} } });
  const updates = [];
  const c = cli.createNativeCli({ pool, randomUUID: () => 'fixed-uuid' });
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
  const bin = path.join(__dirname, '..', '..', 'scripts', 'catalog-native.cjs');
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0); assert.ok(help.stdout.includes('reset')); assert.ok(!help.stdout.includes('rebind'));
  const noUrl = spawnSync(process.execPath, [bin, 'inspect', '--environment', 'lab'], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgres://ignored:secret@127.0.0.1:1/ignored' } });
  assert.equal(noUrl.status, 2);
  assert.ok(noUrl.stderr.includes('DATABASE_URL_REQUIRED'));
  assert.ok(!noUrl.stderr.includes('secret') && !noUrl.stdout.includes('secret'));
  const none = spawnSync(process.execPath, [bin], { encoding: 'utf8' });
  assert.equal(none.status, 2); assert.ok(none.stdout.includes('Uso:'));
});
