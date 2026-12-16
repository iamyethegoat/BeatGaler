'use strict';
// T05-N — Autoridad nativa sin PostgreSQL real (pools falsos, red denegada). NATIVO r2.1 §3, §5.1, §6.2, §8.5, §12.
// Las pruebas contra PostgreSQL real están en catalog-authority.integration.cjs (suite T05 del runner).
process.env.DIRECT_DIAGNOSTICS_DIR ||= require('node:path').join(require('node:os').tmpdir(), 'diag');
const test = require('node:test');
const assert = require('node:assert/strict');
const authority = require('../../catalog/authority.js');
const { createUserStorageLifecycle } = require('../../user-storage-lifecycle.js');

const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const ACTIVATION_ROW = { environment_id: 'lab', run_id: 'r1', transport_bot_ids: '["Bot20"]', direct_token_exposure: 'FRESH_BOTS', activated_at: new Date() };

// Pool falso: responde por patrón y registra toda sentencia que escriba.
function fakePool({ activation = ACTIVATION_ROW, library = null, vault = null, quarantined = false, onQuery = null } = {}) {
  const statements = [];
  const writes = () => statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)/i.test(s));
  async function query(sql, params = []) {
    statements.push(String(sql));
    if (onQuery) { const r = onQuery(String(sql), params); if (r !== undefined) return r; }
    const text = String(sql);
    if (/FROM catalog_native_activation/.test(text)) return { rows: activation ? [activation] : [] };
    if (/FROM control_plane_flush_quarantine WHERE user_id/.test(text)) return { rows: quarantined ? [{ '?column?': 1 }] : [] };
    if (/FROM catalog_libraries l\s+LEFT JOIN catalog_generations/.test(text)) return { rows: library ? [library] : [] };
    if (/FROM vaults v WHERE v\.user_id = \$1/.test(text)) return { rows: vault ? [vault] : [] };
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text.trim())) return { rows: [] };
    return { rows: [] };
  }
  const client = { query, release() {} };
  return { query, async connect() { return client; }, statements, writes };
}

const eligibleVault = () => ({ id: 'v1', user_id: 'u1', telegram_chat_id: '-1001', catalog_native_eligible: true, index_bootstrap_pending: true, transport_bot_id: 'Bot20',
  chat_known: false, t_vault_index_pointers: false, t_library_quota_state: false, t_library_beats: false, t_library_trash_purges: false, t_library_beat_reservations: false,
  t_library_project_uploads: false, t_library_legacy_project_copies: false, t_pin_authority: false, t_garbage_journal: false, t_index_observations: false,
  t_direct_operations_live: false, t_direct_capabilities_index: false });

test('config: flag nativo por entorno; el flag de borrado de cuenta no se puede encender (§6.1)', () => {
  assert.equal(authority.catalogNativeConfig({}).nativeEnabled, false);
  assert.equal(authority.catalogNativeConfig(ENV_ON).nativeEnabled, true);
  assert.throws(() => authority.catalogNativeConfig({ BEATGALER_ACCOUNT_DELETION_ENABLED: 'true' }), /cannot be enabled/);
  assert.equal(authority.catalogNativeConfig({ BEATGALER_ACCOUNT_DELETION_ENABLED: 'false' }).accountDeletionEnabled, false);
});

test('disponibilidad: flag, authority postgres, pool y activación → 503 CATALOG_UNAVAILABLE sin efectos (§3.4.1, PASS 5)', async () => {
  const cases = [
    [{ pool: fakePool(), env: {}, controlPlaneAuthority: 'postgres' }, 'NATIVE_FLAG_DISABLED'],
    [{ pool: fakePool(), env: ENV_ON, controlPlaneAuthority: 'json' }, 'CONTROL_PLANE_NOT_POSTGRES'],
    [{ pool: null, env: ENV_ON, controlPlaneAuthority: 'postgres' }, 'POSTGRES_UNAVAILABLE'],
    [{ pool: fakePool({ activation: null }), env: ENV_ON, controlPlaneAuthority: 'postgres' }, 'NOT_ACTIVATED'],
    [{ pool: fakePool({ onQuery: (sql) => { if (/catalog_native_activation/.test(sql)) throw Object.assign(new Error('boom'), { code: '42P01' }); } }), env: ENV_ON, controlPlaneAuthority: 'postgres' }, 'SQL_ERROR'],
  ];
  for (const [opts, reason] of cases) {
    const a = authority.createCatalogAuthority(opts);
    for (const fn of [() => a.resolveContext({ userId: 'u1' }), () => a.provisionLibrary({ userId: 'u1' })]) {
      await assert.rejects(fn, (e) => e.code === 'CATALOG_UNAVAILABLE' && e.status === 503 && e.detail.reason === reason);
    }
    if (opts.pool) assert.deepEqual(opts.pool.writes(), [], reason);
  }
});

test('resolveContext es de solo lectura y un error SQL nunca equivale a biblioteca vacía (§3.3, PASS 2)', async () => {
  const pool = fakePool({ vault: eligibleVault() });
  const a = authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
  await assert.rejects(a.resolveContext({ userId: 'u1' }), (e) => e.code === 'LIBRARY_NOT_PROVISIONED' && e.status === 404);
  assert.ok(pool.statements.some((s) => /^BEGIN READ ONLY/.test(s)), 'lectura en transacción READ ONLY');
  assert.deepEqual(pool.writes(), []);
  const broken = fakePool({ onQuery: (sql) => { if (/FROM catalog_libraries/.test(sql)) throw Object.assign(new Error('timeout'), { code: '57014' }); } });
  const b = authority.createCatalogAuthority({ pool: broken, env: ENV_ON, controlPlaneAuthority: 'postgres' });
  await assert.rejects(b.resolveContext({ userId: 'u1' }), (e) => e.code === 'CATALOG_UNAVAILABLE' && e.detail.sqlstate === '57014');
  const legacy = fakePool({ library: { user_id: 'u1', authority: 'LEGACY' } });
  await assert.rejects(authority.createCatalogAuthority({ pool: legacy, env: ENV_ON, controlPlaneAuthority: 'postgres' }).resolveContext({ userId: 'u1' }),
    (e) => e.code === 'LIBRARY_RESET_REQUIRED' && e.status === 409);
  const quarantinedPool = fakePool({ quarantined: true, vault: eligibleVault() });
  await assert.rejects(authority.createCatalogAuthority({ pool: quarantinedPool, env: ENV_ON, controlPlaneAuthority: 'postgres' }).resolveContext({ userId: 'u1' }),
    (e) => e.code === 'VAULT_QUARANTINED' && e.status === 409);
  await assert.rejects(a.resolveContext({ userId: '' }), /CATALOG_TENANT_REQUIRED/);
});

test('predicado nativo: cada rastro legacy, marca ausente, chat registrado o bot fuera de lista → no elegible (PASS 3)', () => {
  const activation = { transportBotIds: ['Bot20'] };
  assert.deepEqual(authority.evaluateNativePredicate(eligibleVault(), activation), { eligible: true, reasons: [] });
  assert.deepEqual(authority.evaluateNativePredicate(null, activation).reasons, ['NO_VAULT']);
  assert.deepEqual(authority.evaluateNativePredicate({ ...eligibleVault(), catalog_native_eligible: false }, activation).reasons, ['NOT_MARKED_ELIGIBLE']);
  assert.deepEqual(authority.evaluateNativePredicate({ ...eligibleVault(), index_bootstrap_pending: false }, activation).reasons, ['BOOTSTRAP_NOT_PENDING']);
  assert.deepEqual(authority.evaluateNativePredicate({ ...eligibleVault(), chat_known: true }, activation).reasons, ['CHAT_ALREADY_REGISTERED']);
  assert.deepEqual(authority.evaluateNativePredicate({ ...eligibleVault(), transport_bot_id: 'Bot99' }, activation).reasons, ['TRANSPORT_BOT_NOT_ALLOWED']);
  const traces = Object.keys(eligibleVault()).filter((k) => k.startsWith('t_'));
  assert.equal(traces.length, 12, 'lista exacta de rastros legacy del predicado');
  for (const t of traces) assert.deepEqual(authority.evaluateNativePredicate({ ...eligibleVault(), [t]: true }, activation).reasons, [`LEGACY_TRACE:${t.slice(2)}`]);
});

test('provision con pool falso: orden de escrituras §3.4.5 e idempotencia por fila existente', async () => {
  const libRow = { user_id: 'u1', vault_id: 'v1', authority: 'POSTGRES', migration_state: 'IDLE', authority_era: 'era-1', authority_epoch: '1', revision: '1',
    active_generation_id: 'native-x', active_count: '0', trash_count: '0', purging_count: '0', pending_count: '0', cleanup_enabled: false, restore_hold: true,
    generation_origin: 'NATIVE', generation_status: 'ACTIVE', current_chat_id: '-1001' };
  let libraryRows = [];
  const pool = fakePool({ vault: eligibleVault(), onQuery: (sql) => {
    if (/FROM catalog_libraries l\s+LEFT JOIN catalog_generations/.test(sql)) return { rows: libraryRows };
    if (/^INSERT INTO catalog_libraries/.test(sql.trim())) { libraryRows = [libRow]; return { rows: [{ authority_era: 'era-1' }] }; }
  } });
  const a = authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres', randomUUID: () => 'x' });
  const first = await a.provisionLibrary({ userId: 'u1' });
  assert.equal(first.created, true);
  assert.equal(first.context.authority, 'POSTGRES');
  const order = pool.writes().map((s) => s.trim().split(/\s+/).slice(0, 3).join(' '));
  assert.deepEqual(order, ['INSERT INTO catalog_libraries(user_id,', 'INSERT INTO catalog_generations(user_id,', 'INSERT INTO catalog_library_chats(provider,',
    'UPDATE direct_capabilities SET', 'UPDATE vaults SET']);
  const lockAt = pool.statements.findIndex((s) => /SELECT id FROM vaults WHERE user_id = \$1 FOR UPDATE/.test(s));
  const predicateAt = pool.statements.findIndex((s) => /FROM vaults v WHERE v\.user_id = \$1/.test(s));
  assert.ok(lockAt > 0 && predicateAt > lockAt, 'lock del vault en una sentencia previa al predicado (snapshot posterior al lock)');
  assert.ok(pool.statements.find((s) => /INSERT INTO catalog_generations/.test(s)).includes("'NATIVE'"));
  assert.ok(pool.statements.find((s) => /INSERT INTO catalog_libraries/.test(s)).includes("'POSTGRES', 'IDLE'"));
  const before = pool.writes().length;
  const second = await a.provisionLibrary({ userId: 'u1' });
  assert.deepEqual([second.created, second.context.generation_id, second.context.authority_era], [false, 'native-x', 'era-1']);
  assert.equal(pool.writes().length, before, 'la segunda provisión no escribe');
});

test('stripDirectCredentials: la sesión serializada tras strip no contiene bot_token, api_id ni api_hash (§8.5, PASS 7b)', () => {
  const session = { ok: true, mode: 'telegram-direct-botapi-local', bot_token: '123:abc', telegram_api_id: 1, telegram_api_hash: 'h', chat_id: '-1001', generation: 2 };
  const stripped = authority.stripDirectCredentials(session);
  assert.equal(authority.containsDirectCredentials(JSON.stringify(session)), true);
  assert.equal(authority.containsDirectCredentials(JSON.stringify(stripped)), false);
  assert.deepEqual(Object.keys(stripped), ['ok', 'mode', 'chat_id', 'generation']);
});

test('guardas §12: json + pool con activación/bibliotecas no arranca; re-cutover con activación se niega (PASS 13)', async () => {
  const activated = { async query(sql) { return /catalog_native_activation\)::int/.test(sql) ? { rows: [{ activations: 1, libraries: 0 }] } : { rows: [{ environment_id: 'lab' }] }; } };
  await assert.rejects(authority.assertNativeStartupCompatible({ pool: activated, authority: 'json' }), /CATALOG_NATIVE_STARTUP_REFUSED/);
  const libs = { async query() { return { rows: [{ activations: 0, libraries: 2 }] }; } };
  await assert.rejects(authority.assertNativeStartupCompatible({ pool: libs, authority: 'json' }), /CATALOG_NATIVE_STARTUP_REFUSED/);
  const clean = { async query() { return { rows: [{ activations: 0, libraries: 0 }] }; } };
  assert.deepEqual(await authority.assertNativeStartupCompatible({ pool: clean, authority: 'json' }), { checked: true, activations: 0, libraries: 0 });
  assert.deepEqual(await authority.assertNativeStartupCompatible({ pool: activated, authority: 'postgres' }), { checked: false });
  await assert.rejects(authority.assertNoNativeActivation(activated), /CATALOG_NATIVE_RECUTOVER_REFUSED/);
  await authority.assertNoNativeActivation({ async query() { return { rows: [] }; } });
  // stagePostgresCutover consulta la activación antes de cualquier escritura.
  const { stagePostgresCutover } = require('../../postgres-cutover-preparation.js');
  const statements = [];
  const pool = { async query(sql) { statements.push(String(sql)); return /catalog_native_activation/.test(sql) ? { rows: [{ environment_id: 'lab' }] } : { rows: [] }; }, async connect() { throw new Error('no debe conectar'); } };
  await assert.rejects(stagePostgresCutover(pool, { authRaw: JSON.stringify({ users: [], sessions: {} }), persistentRaw: JSON.stringify({}), cryptoConfig: { key: Buffer.alloc(32, 1), keyVersion: 1 } }),
    /CATALOG_NATIVE_RECUTOVER_REFUSED/);
  assert.equal(statements.filter((s) => /^(INSERT|UPDATE|DELETE)/i.test(s.trim())).length, 0);
});

test('rechazo en origen §6.2.1: el núcleo nunca sustituye un vault ni toca Telegram si ya existe (PASS 10)', async () => {
  const unexpected = async () => assert.fail('operación inesperada');
  const vault = { telegram_chat_id: '-1001' };
  const lifecycle = createUserStorageLifecycle({
    validateStoredChatId: (v) => v, createPrivateUserStorageGroup: unexpected, masterStorageReady: () => assert.fail('no consulta MASTER'), storageGroupLimit: 10,
    vaults: { read: async () => vault, begin: unexpected, assign: unexpected, cancel: unexpected },
  });
  // E4c retiró `recoverMissing`: solo `rebind-chat` cambia el chat de un vault.
  assert.equal(lifecycle.recoverMissing, undefined);
  assert.equal(await lifecycle.ensureAssigned({ id: 'native', storageChatId: '-1009' }), vault);
});

test('la guarda del catálogo exige un rebind abierto para el chat de una biblioteca nativa', async () => {
  const pool = fakePool({ onQuery(sql, params) {
    if (/^SELECT 1 FROM catalog_libraries/.test(sql)) return { rows: params[0] === 'native' ? [{}] : [] };
    assert.match(sql, /FROM catalog_chat_rebinds WHERE user_id = \$1 AND state = 'OPEN'/);
    return { rows: params[1] === '-1001' && params[2] === '-1002' ? [{}] : [] };
  } });
  const catalog = authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
  const input = { userId: 'native', fromChatId: '-1001', toChatId: '-1002' };
  assert.deepEqual(await catalog.assertVaultRebindAllowed({ ...input, userId: 'legacy' }), { native: false });
  await assert.rejects(catalog.assertVaultRebindAllowed({ ...input, toChatId: '-1009' }),
    { code: 'CATALOG_VAULT_REBIND_FORBIDDEN', status: 409 });
  assert.deepEqual(await catalog.assertVaultRebindAllowed(input), { native: true, rebind: true });
  assert.deepEqual(pool.writes(), []);
});

test('§6.1 deshabilitado: la autoridad no expone ninguna ruta de borrado de cuenta', async () => {
  const a = authority.createCatalogAuthority({ pool: fakePool(), env: ENV_ON, controlPlaneAuthority: 'postgres' });
  assert.deepEqual(Object.keys(a).filter((k) => /delet|purge|remove/i.test(k)), []);
  // Comportamiento: provisión completa, resolución y guarda de rebind no tocan jamás la tabla de borrados.
  const libRow = { user_id: 'u1', vault_id: 'v1', authority: 'POSTGRES', migration_state: 'IDLE', authority_era: 'era-1', authority_epoch: '1', revision: '1',
    active_generation_id: 'native-x', active_count: '0', trash_count: '0', purging_count: '0', pending_count: '0', cleanup_enabled: false, restore_hold: true,
    generation_origin: 'NATIVE', generation_status: 'ACTIVE', current_chat_id: '-1001' };
  let libraryRows = [];
  const pool = fakePool({ vault: eligibleVault(), onQuery: (sql) => {
    if (/FROM catalog_libraries l\s+LEFT JOIN catalog_generations/.test(sql)) return { rows: libraryRows };
    if (/^INSERT INTO catalog_libraries/.test(sql.trim())) { libraryRows = [libRow]; return { rows: [{ authority_era: 'era-1' }] }; }
  } });
  const live = authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres', randomUUID: () => 'x' });
  await live.provisionLibrary({ userId: 'u1' });
  await live.resolveContext({ userId: 'u1' });
  await live.assertVaultRebindAllowed({ userId: 'u1' }).catch(() => {});
  assert.ok(pool.writes().length >= 5, 'la provisión escribió');
  assert.equal(pool.statements.some((s) => /catalog_account_deletions/i.test(s)), false);
});

test('§6.1: el arranque de la autoridad rechaza habilitar borrado antes de usar el pool', (t) => {
  const query = t.mock.fn();
  const connect = t.mock.fn();
  for (const flag of ['true', '1']) {
    assert.throws(() => authority.createCatalogAuthority({
      env: { ...ENV_ON, BEATGALER_ACCOUNT_DELETION_ENABLED: flag },
      pool: { query, connect },
      controlPlaneAuthority: 'postgres',
    }), /BEATGALER_ACCOUNT_DELETION_ENABLED cannot be enabled/, flag);
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});
