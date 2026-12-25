'use strict';

// E5 · P10 (corte, unión 1). The single composition of the account authority and the rate limit of its alerts.
// The pool is a double that counts every request: it proves that a closed authority never reaches PostgreSQL.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { PORT_METHODS, actorOf, assertCompletePort, createIdentityAuthority } = require('../identity-authority');
const { proveFlowCookie, secretHash } = require('../oauth-flow-primitives');
const { createPortAlerts } = require('../identity-port-alerts');

const EPOCH = 'a'.repeat(32);
const HASH = 'b'.repeat(64);

// pg's Pool.query is connect + client.query + release: the reads of the authority take that path (deadlineQuery).
function readsThroughClient(pool) {
  pool.connect = async () => ({ query: (...args) => pool.query(...args), release() {} });
  return pool;
}

function countingPool() {
  const pool = { connects: 0, queries: 0 };
  pool.connect = async () => {
    pool.connects += 1;
    throw Object.assign(new Error('fixture: no PostgreSQL'), { code: 'ECONNREFUSED' });
  };
  pool.query = async () => {
    pool.queries += 1;
    throw Object.assign(new Error('fixture: no PostgreSQL'), { code: 'ECONNREFUSED' });
  };
  return pool;
}

function compose(overrides = {}) {
  const pool = overrides.pool ?? countingPool();
  const alerts = [];
  const authority = createIdentityAuthority({ pool, epoch: EPOCH, keyring: { key: randomBytes(32), keyVersion: 1 },
    signupPepper: 'p'.repeat(32), proveCookie: () => false, alert: event => alerts.push(event), ...overrides });
  return { authority, pool, alerts };
}

test('compone el puerto completo de §10 sobre PostgreSQL, sin adaptador JSON', () => {
  const { authority } = compose();
  assert.equal(authority.port.json, undefined);
  for (const name of PORT_METHODS.sessions) assert.equal(typeof authority.port[name], 'function', name);
  for (const group of ['accounts', 'installations', 'vaults']) {
    for (const name of PORT_METHODS[group]) assert.equal(typeof authority.port[group][name], 'function', `${group}.${name}`);
  }
  assert.equal(authority.epoch, EPOCH);
  assert.equal(typeof authority.oauthFlows.clear, 'function');
  assert.ok(Object.isFrozen(authority.port) && Object.isFrozen(authority.port.accounts));
});

test('sin pool, época, prueba de la cookie, pimienta o llavero no hay autoridad: el arranque se detiene', () => {
  for (const [name, overrides] of [
    ['pool', { pool: null }], ['época', { epoch: 'abc' }], ['cookie', { proveCookie: 'yes' }],
    ['pimienta', { signupPepper: '' }], ['llavero', { keyring: null }],
  ]) {
    assert.throws(() => compose(overrides), error => error.code === 'IDENTITY_AUTHORITY_INCOMPLETE', name);
  }
});

test('assertCompletePort rechaza el adaptador JSON y cualquier método ausente, nombrándolo', () => {
  const { authority } = compose();
  assert.throws(() => assertCompletePort({ ...authority.port, json: true }), /JSON account authority is retired/);
  const { vaults: { create: _create, ...vaults } } = authority.port;
  assert.throws(() => assertCompletePort({ ...authority.port, vaults }), /vaults\.create/);
  assert.deepEqual(Object.keys(authority.port.vaults).sort(), ['create', 'read'], 'Ola 2: the vaults port only reads and creates');
  const { issue: _issue, ...sessions } = authority.port;
  assert.throws(() => assertCompletePort(sessions), /sessions\.issue/);
  const { accounts: { completeDelivery: _done, ...accounts } } = authority.port;
  assert.throws(() => assertCompletePort({ ...authority.port, accounts }), /accounts\.completeDelivery/);
  assert.equal(assertCompletePort(authority.port), authority.port);
});

test('al cerrar (cerrojo perdido) vacía P5 de forma síncrona y ninguna lectura o TX nueva llega a PostgreSQL', async () => {
  const { authority, pool } = compose();
  let cleared = 0;
  const clear = authority.oauthFlows.clear;
  authority.oauthFlows.clear = () => { cleared += 1; return clear(); };
  // Abierta: la lectura sí pregunta a PostgreSQL (y falla aquí porque el doble no tiene base).
  await assert.rejects(authority.port.resolve(HASH), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  const before = { queries: pool.queries, connects: pool.connects };
  // A read outside a transaction takes its own client with a deadline (identity-transaction deadlineQuery).
  assert.equal(before.queries + before.connects, 1);

  authority.close('CLOUD_AUTHORITY_LOCK_LOST');
  assert.equal(cleared, 1, 'P5 se vacía en la misma llamada, sin await');
  assert.equal(authority.isOpen(), false);
  assert.equal(authority.closedReason(), 'CLOUD_AUTHORITY_LOCK_LOST');
  authority.close('again');
  assert.equal(cleared, 1, 'cerrar dos veces no repite');

  await assert.rejects(authority.port.resolve(HASH), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  await assert.rejects(authority.port.revokeAll({ actor: { userId: 'usr_a', sessionHash: HASH } }),
    error => ['IDENTITY_TX_UNAVAILABLE', 'SESSION_AUTHORITY_UNAVAILABLE'].includes(error.code));
  await assert.rejects(authority.port.vaults.read('usr_a'), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  await assert.rejects(authority.port.installations.owner('install-a'));
  assert.deepEqual({ queries: pool.queries, connects: pool.connects }, before, 'cerrada, no pregunta a PostgreSQL');
});

test('actorOf solo devuelve la sesión que resolvió session-security, sin otra lectura', () => {
  assert.equal(actorOf({}), null);
  assert.equal(actorOf({ beatgalerSessionSecurity: null }), null);
  assert.equal(actorOf({ beatgalerSessionSecurity: { ok: false, userId: 'usr_a', innerHash: HASH } }), null);
  assert.equal(actorOf({ beatgalerSessionSecurity: { ok: true, userId: 'usr_a', innerHash: 'nope' } }), null);
  assert.equal(actorOf({ beatgalerSessionSecurity: { ok: true, userId: '', innerHash: HASH } }), null);
  const actor = actorOf({ beatgalerSessionSecurity: { ok: true, userId: 'usr_a', innerHash: HASH, presentedToken: 'secret' } });
  assert.deepEqual(actor, { userId: 'usr_a', sessionHash: HASH });
  assert.ok(Object.isFrozen(actor));
});

test('alertas del puerto: la primera de cada causa sale, las demás se cuentan en su ventana', () => {
  let clock = 0;
  const sent = [];
  const { alert, flush } = createPortAlerts({ sink: event => sent.push(event), windowMs: 1000, now: () => clock });
  for (let i = 0; i < 50; i += 1) alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006', constraint: null });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '23514', constraint: 'users_provisional_check' });
  assert.deepEqual(sent, [
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006', constraint: null, suppressed: 0 },
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '23514', constraint: 'users_provisional_check', suppressed: 0 },
  ]);
  clock = 1500;
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006' });
  assert.deepEqual(sent.at(-1), { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006', constraint: null, suppressed: 49 });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006' });
  flush();
  assert.deepEqual(sent.at(-1), { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006', constraint: null, suppressed: 1 });
  assert.equal(sent.length, 4);
});

test('alertas del puerto: solo campos conocidos, límite de causas y nunca lanza', () => {
  const sent = [];
  const { alert } = createPortAlerts({ sink: event => sent.push(event), maxKeys: 2, now: () => 0 });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '42P01', constraint: 'x', detail: 'Key (email)=(a@b.c)', userId: 'usr' });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: 'not-a-state', constraint: 'Robert"); DROP' });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '42P02' });
  alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '42P03' });
  assert.deepEqual(sent, [
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '42P01', constraint: 'x', suppressed: 0 },
    { event: 'IDENTITY_PORT_UNEXPECTED', sqlState: null, constraint: null, suppressed: 0 },
    { event: 'IDENTITY_PORT_ALERTS_OVERFLOW', sqlState: null, constraint: null, suppressed: 0 },
  ]);
  const failing = createPortAlerts({ sink: () => { throw new Error('sink down'); } });
  assert.doesNotThrow(() => failing.alert({ event: 'IDENTITY_PORT_UNEXPECTED' }));
});

test('el puerto compuesto envía sus alertas por el limitador (una por causa y ventana)', async () => {
  const sent = [];
  const limited = createPortAlerts({ sink: event => sent.push(event), now: () => 0 });
  const pool = countingPool();
  pool.query = async () => {
    pool.queries += 1;
    throw Object.assign(new Error('fixture'), { code: '08006' });
  };
  readsThroughClient(pool);
  const { authority } = compose({ pool, alert: limited.alert });
  for (let i = 0; i < 5; i += 1) await assert.rejects(authority.port.resolve(HASH), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  assert.equal(pool.queries, 5);
  assert.deepEqual(sent, [{ event: 'IDENTITY_PORT_UNEXPECTED', sqlState: '08006', constraint: null, suppressed: 0 }]);
});

test('por defecto, solo la cookie cuyo hash guardó P5 prueba la continuidad, de forma síncrona', () => {
  const cookie = 'c'.repeat(43);
  const expectedHash = secretHash(cookie);
  assert.equal(proveFlowCookie({ expectedHash, proof: cookie }), true);
  for (const proof of ['d'.repeat(43), 'other-cookie', '', undefined, null, 42]) assert.equal(proveFlowCookie({ expectedHash, proof }), false);
  assert.equal(proveFlowCookie({ expectedHash: 'not-a-hash', proof: cookie }), false);
});

test('el motor P5 compuesto exige la cookie del flujo: sin ella no reclama el state', async () => {
  const pool = countingPool();
  pool.query = async sql => {
    pool.queries += 1;
    if (/pg_current_snapshot|snapshot/i.test(String(sql))) return { rows: [{ snapshot: '10:10:', valid: true, epoch: EPOCH }] };
    return { rows: [{ valid: true }] };
  };
  readsThroughClient(pool);
  const { authority } = compose({ pool, proveCookie: undefined });
  const started = await authority.oauthFlows.start({ purpose: 'login', provider: 'google', installationId: 'install-a' });
  assert.equal(authority.oauthFlows.claimCallback({ state: started.state, provider: 'google', proof: 'other' }), null);
  assert.equal(authority.oauthFlows.claimCallback({ state: started.state, provider: 'google' }), null);
  assert.ok(authority.oauthFlows.claimCallback({ state: started.state, provider: 'google', proof: started.cookie }));
});

test('la pimienta del alta es obligatoria con la autoridad, y de 32 bytes en producción', () => {
  const { signupPepperFrom } = require('../identity-authority');
  assert.throws(() => signupPepperFrom({}), { code: 'IDENTITY_AUTHORITY_INCOMPLETE' });
  assert.throws(() => signupPepperFrom({ BEATGALER_SIGNUP_PEPPER: '   ' }), { code: 'IDENTITY_AUTHORITY_INCOMPLETE' });
  assert.throws(() => signupPepperFrom({ NODE_ENV: 'production', BEATGALER_SIGNUP_PEPPER: 'short' }), /32 bytes/);
  assert.equal(signupPepperFrom({ BEATGALER_SIGNUP_PEPPER: ' dev ' }), 'dev');
  assert.equal(signupPepperFrom({ NODE_ENV: 'production', BEATGALER_SIGNUP_PEPPER: 'x'.repeat(32) }), 'x'.repeat(32));
});

test('sessionAdmissionOf: admisión cerrada de la sesión viva, o ninguna', () => {
  const { sessionAdmissionOf } = require('../identity-authority');
  assert.equal(sessionAdmissionOf({}), undefined);
  assert.equal(sessionAdmissionOf({ beatgalerSessionSecurity: { ok: false, userId: 'usr_a', innerHash: HASH } }), undefined);
  const admission = sessionAdmissionOf({ beatgalerSessionSecurity: { ok: true, userId: 'usr_a', innerHash: HASH } });
  assert.deepEqual(admission, { kind: 'account', proof: { sessionHash: HASH } });
  assert.ok(Object.isFrozen(admission) && Object.isFrozen(admission.proof));
});

test('publicName: solo el nombre público de un usuario vivo, sin sesión; null si no hay; cerrada no pregunta a PostgreSQL', async () => {
  const pool = countingPool();
  const asked = [];
  pool.query = async (sql, values) => {
    pool.queries += 1;
    asked.push({ sql: String(sql), values });
    return { rows: values[0] === 'usr_a' ? [{ username: 'purp' }] : values[0] === 'usr_n' ? [{ username: null }] : [] };
  };
  readsThroughClient(pool);
  const { authority } = compose({ pool });
  assert.equal(await authority.publicName('usr_a'), 'purp');
  assert.equal(await authority.publicName('usr_n'), null, 'sin nombre: null');
  assert.equal(await authority.publicName('usr_none'), null, 'desconocido o borrado: null');
  assert.equal(await authority.publicName(''), null);
  assert.equal(asked.length, 3, 'un id vacío no pregunta');
  const [{ sql, values }] = asked;
  assert.match(sql, /^SELECT u\.username FROM users u WHERE u\.id = \$1 AND u\.provisional_id IS NULL/, 'solo la columna del nombre');
  assert.match(sql, /account_tombstones/, 'una cuenta borrada no tiene nombre público');
  assert.deepEqual(values, ['usr_a']);
  authority.close('CLOUD_AUTHORITY_LOCK_LOST');
  await assert.rejects(authority.publicName('usr_a'), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  assert.equal(asked.length, 3, 'cerrada, no pregunta a PostgreSQL');
});
