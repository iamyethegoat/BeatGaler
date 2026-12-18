'use strict';
// Ola 2 · T1 — CLI del traslado a los cajones sin base de datos: los errores de uso y la ayuda no tocan SQL, MASTER, el anillo de claves ni
// la confirmación; sin base no se abre MASTER. El comportamiento con SQL real está en tests/catalog/move-to-drawers.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createMoveToDrawersCli, confirmOnTerminal } = require('../operator/move-to-drawers');

function cliWithoutDb() {
  const touched = [];
  const refuse = (what) => async () => { touched.push(what); throw Object.assign(new Error(`${what} is not available`), { code: 'ECONNREFUSED' }); };
  const cli = createMoveToDrawersCli({
    pool: { connect: refuse('sql'), query: refuse('sql') },
    openMaster: refuse('master'),
    loadKeyring: refuse('keyring'),
    loadCipher: async () => { touched.push('cipher'); return {}; },
    confirm: async () => { touched.push('confirm'); return true; },
  });
  return { cli, touched };
}

test('uso: opción desconocida, argumento suelto, --rate fuera de (0, 10], --user vacío o sin valor = USAGE (código 2) sin tocar nada', async () => {
  for (const argv of [['--bogus', 'x'], ['extra'], ['--rate', '0'], ['--rate', '11'], ['--rate', 'abc'], ['--user', ' '], ['--user'], ['--apply', '--rate', '-1'], ['--apply', '--confirm']]) {
    const { cli, touched } = cliWithoutDb();
    await assert.rejects(cli.run(argv), (e) => { const d = cli.describeError(e); return d.stop === 'USAGE' && d.exit_code === 2; }, argv.join(' '));
    assert.deepEqual(touched, [], argv.join(' '));
  }
});

test('ayuda: describe simulacro, --apply y --rate sin tocar nada', async () => {
  const { cli, touched } = cliWithoutDb();
  const out = await cli.run(['--help']);
  assert.equal(out.exitCode, 0);
  for (const word of ['--apply', '--rate', '--user', 'STOP-DATA', 'Nunca borra']) assert.ok(out.result.help.includes(word), word);
  assert.deepEqual(touched, []);
});

test('sin base de datos: STOP-DATA (código 3), sin abrir MASTER, sin anillo de claves y sin preguntar', async () => {
  for (const argv of [[], ['--apply']]) {
    const { cli, touched } = cliWithoutDb();
    await assert.rejects(cli.run(argv), (e) => { const d = cli.describeError(e); return d.stop === 'STOP-DATA' && d.code === 'CATALOG_UNAVAILABLE' && d.exit_code === 3; });
    assert.ok(!touched.includes('master') && !touched.includes('keyring') && !touched.includes('confirm'), touched.join(','));
  }
});

test('MASTER ocupado por otro proceso (monitor u otra herramienta): STOP-ENV MASTER_BUSY, código 3; la ayuda lo explica', async () => {
  const { cli } = cliWithoutDb();
  const busy = Object.assign(new Error('Another MASTER session is running'), { code: 'MASTER_BUSY', stop: 'STOP-ENV', detail: {} });
  assert.deepEqual(cli.describeError(busy), { stop: 'STOP-ENV', code: 'MASTER_BUSY', message: busy.message, detail: {}, exit_code: 3 });
  assert.match((await cli.run(['--help'])).result.help, /monitor[\s\S]*cerrojo MASTER[\s\S]*MASTER_BUSY/);
});

test('la CLI lee la URL de la variable indicada y exige que se indique explícitamente', () => {
  const entry = require.resolve('../operator/move-to-drawers');
  const url = 'postgresql://fixture:fake-password@fixture.invalid/fixture';
  const guard = require.resolve('./helpers/catalog-net-guard.cjs');
  const run = (...args) => spawnSync(process.execPath, ['--require', guard, entry, ...args, '--rate', '0'], {
    encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, DATABASE_URL: url, T1_TEST_DB: url },
  });
  for (const args of [[], ['--database-url', 'placeholder'], ['--database-url-env'], ['--database-url-env', 'MISSING_DB']]) {
    const out = run(...args);
    assert.equal(out.status, 2, out.stderr);
    assert.equal(JSON.parse(out.stderr).code, 'DATABASE_URL_REQUIRED');
  }
  const out = run('--database-url-env', 'T1_TEST_DB');
  assert.equal(out.status, 2, out.stderr);
  assert.equal(JSON.parse(out.stderr).code, 'USAGE');
  assert.match(out.stderr, /--rate must be/);
  assert.doesNotMatch(out.stdout + out.stderr, /fake-password/);
});

test('aplicar por SSM exige el objetivo exacto antes de cerrar una biblioteca', async () => {
  let writes = 0;
  async function query(sql) {
    if (sql.includes('FROM catalog_native_activation')) return { rows: [{ transport_bot_ids: '[]' }] };
    if (sql.includes('FROM control_plane_flush_quarantine')) return { rows: [{ n: 0 }] };
    if (sql.includes('LEFT JOIN LATERAL')) return { rows: [{ families: 1, drawer_id: 'dr-fixture' }] };
    if (sql.includes('FROM catalog_libraries l WHERE')) return { rows: [{ user_id: 'canary' }] };
    if (sql.includes('FROM catalog_transfer_operations')) return { rows: [] };
    if (sql.includes('FROM catalog_current_files')) return { rows: sql.startsWith('SELECT count') ? [{ n: 0 }] : [] };
    if (sql.includes('FOR UPDATE')) return { rows: [{ authority: 'POSTGRES', migration_state: 'IDLE' }] };
    if (sql.startsWith('UPDATE catalog_library_chats')) { writes++; return { rowCount: 0 }; }
    if (sql.startsWith('UPDATE catalog_prefix_packs')) return { rowCount: 0 };
    assert.match(sql, /^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/);
    return { rows: [] };
  }
  const cli = createMoveToDrawersCli({
    pool: { query, connect: async () => ({ query, release() {} }) },
    openMaster: () => assert.fail('a library with no files does not open MASTER'),
    loadKeyring: async () => ({ activeKeyVersion: 1, encryptKey: Buffer.alloc(32), resolveKey() {} }),
    confirm: confirmOnTerminal,
  });
  const dryRun = await cli.run([]);
  assert.equal(dryRun.exitCode, 0);
  assert.equal(dryRun.result.mode, 'dry-run');
  assert.equal(writes, 0);
  for (const args of [[], ['--confirm', 'all'], ['--confirm', 'canary ']]) {
    await assert.rejects(cli.run(['--user', 'canary', '--apply', ...args]), { code: 'NOT_CONFIRMED' });
    assert.equal(writes, 0);
  }
  for (const args of [['--confirm', 'all'], ['--user', 'canary', '--confirm', 'canary']]) {
    const out = await cli.run(['--apply', ...args]);
    assert.equal(out.exitCode, 0);
    assert.equal(out.result.libraries[0].close.state, 'ALREADY');
  }
  assert.equal(writes, 2);
});
