'use strict';

// El vault de una cuenta (cloud-storage-composition.js). Ola 2: crear uno es solo SQL (identity-vaults.create); la
// composición no carga MASTER, Telegram ni ningún otro módulo.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createCloudStorage } = require('../cloud-storage-composition');

function vaultsDouble({ existing = null } = {}) {
  const calls = [];
  return {
    calls,
    vaults: {
      async read(userId) { calls.push(['read', userId]); return existing; },
      async create(input) { calls.push(['create', input]); return { id: `vlt_${input.userId}`, title: null }; },
    },
  };
}

test('una cuenta con vault lo recibe sin crear nada', async () => {
  const existing = { id: 'vlt_old', title: 'Antiguo' };
  const { vaults, calls } = vaultsDouble({ existing });
  assert.equal(await createCloudStorage({ vaults }).ensureAssigned({ id: ' u1 ' }), existing);
  assert.deepEqual(calls, [['read', 'u1']]);
});

test('una cuenta sin vault lo crea con su admisión, sin chat ni grupo', async () => {
  const { vaults, calls } = vaultsDouble();
  const admission = { kind: 'signup', signupId: 's1', activationId: 'a1' };
  assert.deepEqual(await createCloudStorage({ vaults }).ensureAssigned({ id: 'u2' }, { admission }), { id: 'vlt_u2', title: null });
  assert.deepEqual(calls, [['read', 'u2'], ['create', { userId: 'u2', admission }]]);
});

test('sin id de usuario no lee ni crea; sin read o create no se compone', async () => {
  const { vaults, calls } = vaultsDouble();
  await assert.rejects(createCloudStorage({ vaults }).ensureAssigned({ id: '  ' }), /user id is required/);
  assert.deepEqual(calls, []);
  for (const missing of ['read', 'create']) {
    const partial = { ...vaults, [missing]: undefined };
    assert.throws(() => createCloudStorage({ vaults: partial }), { name: 'TypeError', message: `vaults.${missing} must be a function.` });
  }
  assert.throws(() => createCloudStorage(), TypeError);
  assert.equal(Object.isFrozen(createCloudStorage({ vaults })), true);
});

test('la composición no carga ningún módulo (ni MASTER ni Telegram)', () => {
  const loaded = require.cache[require.resolve('../cloud-storage-composition')];
  assert.deepEqual(loaded.children.map(child => child.id), []);
});
