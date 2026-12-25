'use strict';

// Order of the boot contract with injected steps: exclusion → lock + epoch → schema
// → migrate → exact schema and tombstones → compose. Each refusal stops before the next step can write.
const assert = require('node:assert/strict');
const test = require('node:test');
const { assertAccountAuthorityConfig, assertTombstones, bootAccountAuthority } = require('../cloud-authority-boot');

const ENV = { DATABASE_URL: 'postgres://example.invalid/test' };
const EPOCH = 'c'.repeat(32);
const MIGRATIONS = ['0001', '0046', '0047'].map(version => ({ version }));

function harness({ applied = ['0001', '0046'], guard = {}, failAt = null } = {}) {
  const calls = [];
  let lostHandler = null;
  let held = true;
  const authority = { closed: null, close(reason) { this.closed ??= reason; } };
  const step = (name, value) => async (...args) => {
    calls.push(name);
    if (failAt === name) throw Object.assign(new Error(`fixture ${name}`), { code: `FIXTURE_${name.toUpperCase()}` });
    return typeof value === 'function' ? value(...args) : value;
  };
  const options = {
    env: ENV,
    migrations: MIGRATIONS,
    openPools: step('pools', { pool: { name: 'pool' }, externalWaitPool: { name: 'external' } }),
    acquireGuard: step('lock', ({ onLost }) => {
      lostHandler = onLost;
      return { epoch: EPOCH, assertHeld: () => { if (!held) throw new Error('STOP-ENV CLOUD_AUTHORITY_LOCK_LOST'); }, ...guard };
    }),
    readApplied: step('schema', () => applied.map(version => ({ version }))),
    migrate: step('migrate', { applied: ['0047'] }),
    exactSchema: step('exact-schema'),
    tombstones: step('tombstones'),
    compose: step('compose', input => { assert.equal(input.epoch, EPOCH); return authority; }),
    onLost: () => calls.push('on-lost'),
  };
  return { calls, options, authority, lose: () => { held = false; lostHandler(); } };
}

test('orden completo sobre una base vacía, con migraciones pendientes o al día', async () => {
  for (const applied of [[], ['0001', '0046'], ['0001', '0046', '0047']]) {
    const { calls, options, authority } = harness({ applied });
    const booted = await bootAccountAuthority(options);
    assert.deepEqual(calls, ['pools', 'lock', 'schema', 'migrate', 'exact-schema', 'tombstones', 'compose'], applied.join());
    assert.deepEqual(booted.steps, ['lock', 'schema', 'migrate', 'tombstones', 'compose']);
    assert.equal(booted.authority, authority);
    assert.equal(booted.guard.epoch, EPOCH);
  }
});

test('sin DATABASE_URL se rechaza antes de abrir ninguna conexión', async () => {
  for (const env of [{}, { DATABASE_URL: ' ' }]) {
    const { calls, options } = harness();
    await assert.rejects(bootAccountAuthority({ ...options, env }), { code: 'ACCOUNT_AUTHORITY_POSTGRES_REQUIRED' });
    assert.deepEqual(calls, [], JSON.stringify(env));
  }
  assert.doesNotThrow(() => assertAccountAuthorityConfig(ENV));
});

test('PostgreSQL no disponible o cerrojo ocupado: se detiene sin leer esquema, migrar ni componer', async () => {
  for (const failAt of ['pools', 'lock']) {
    const { calls, options } = harness({ failAt });
    await assert.rejects(bootAccountAuthority(options), { code: `FIXTURE_${failAt.toUpperCase()}` });
    assert.equal(calls.at(-1), failAt);
    assert.ok(!calls.includes('schema') && !calls.includes('migrate') && !calls.includes('compose'));
  }
});

test('un cerrojo sin época válida no sirve: STOP antes de leer el esquema', async () => {
  const { calls, options } = harness({ guard: { epoch: 'short' } });
  await assert.rejects(bootAccountAuthority(options), { code: 'CLOUD_AUTHORITY_EPOCH_MISSING' });
  assert.deepEqual(calls, ['pools', 'lock']);
});

test('una base por delante del binario se detiene antes de migrar', async () => {
  const { calls, options } = harness({ applied: ['0001', '0046', '0099'] });
  await assert.rejects(bootAccountAuthority(options), { code: 'CATALOG_SCHEMA_AHEAD' });
  assert.deepEqual(calls, ['pools', 'lock', 'schema']);
});

test('esquema incompleto o lápidas con sesión viva tras migrar: no se compone', async () => {
  for (const failAt of ['exact-schema', 'tombstones']) {
    const { calls, options } = harness({ failAt });
    await assert.rejects(bootAccountAuthority(options));
    assert.ok(!calls.includes('compose'), failAt);
  }
});

test('assertTombstones cuenta sesiones vivas de cuentas borradas y para con STOP-DATA', async () => {
  await assert.doesNotReject(assertTombstones({ query: async () => ({ rows: [{ live: 0 }] }) }));
  await assert.rejects(assertTombstones({ query: async () => ({ rows: [{ live: 3 }] }) }),
    { code: 'ACCOUNT_TOMBSTONE_SESSIONS', message: /3 live sessions/ });
});

test('perder el cerrojo durante el arranque impide migrar; después cierra la autoridad compuesta', async () => {
  {
    const { calls, options, lose } = harness();
    options.readApplied = async () => { calls.push('schema'); lose(); return [{ version: '0001' }, { version: '0046' }]; };
    await assert.rejects(bootAccountAuthority(options), /CLOUD_AUTHORITY_LOCK_LOST/);
    assert.ok(!calls.includes('migrate'));
    assert.ok(calls.includes('on-lost'));
  }
  {
    const { calls, options, authority, lose } = harness();
    await bootAccountAuthority(options);
    lose();
    assert.equal(authority.closed, 'CLOUD_AUTHORITY_LOCK_LOST', 'la autoridad se cierra antes de avisar');
    assert.equal(calls.at(-1), 'on-lost');
  }
});

test('si el arranque falla después de abrir los pools, los cierra antes de devolver el error', async () => {
  for (const failAt of ['lock', 'migrate', 'compose']) {
    const { options } = harness({ failAt });
    const closed = [];
    await assert.rejects(bootAccountAuthority({ ...options, closePools: async pools => { closed.push(pools); } }));
    assert.equal(closed.length, 1, failAt);
    assert.deepEqual(Object.keys(closed[0]), ['pool', 'externalWaitPool']);
  }
});
