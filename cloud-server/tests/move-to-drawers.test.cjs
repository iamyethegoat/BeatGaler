'use strict';
// Ola 2 · T1 — CLI del traslado a los cajones sin base de datos: los errores de uso y la ayuda no tocan SQL, MASTER, el anillo de claves ni
// la confirmación; sin base no se abre MASTER. El comportamiento con SQL real está en tests/catalog/move-to-drawers.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMoveToDrawersCli } = require('../operator/move-to-drawers');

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
  for (const argv of [['--bogus', 'x'], ['extra'], ['--rate', '0'], ['--rate', '11'], ['--rate', 'abc'], ['--user', ' '], ['--user'], ['--apply', '--rate', '-1']]) {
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
