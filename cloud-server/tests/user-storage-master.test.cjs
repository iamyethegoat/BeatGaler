'use strict';

// E4c: the real lifecycle, authority, PostgreSQL port (over a `pg.Pool` double) and MASTER, with a Telegram client double
// that counts each CreateChannel. The real GramJS transport is covered in master-storage-gramjs.test.cjs.
const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { Api, errors } = require('telegram');
const { createIdentityVaults } = require('../identity-vaults');
const { createIdentityTransactions } = require('../identity-transaction');
const master = require('../master-storage');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const user = { id: 'usr_master', username: 'owner' };
const marker = '[BG:usr_master]';
const group = { id: 2345678901, title: `owner ${marker}`, className: 'Channel', creator: true, megagroup: true, forum: true };
const chatId = '-1002345678901';
const unavailable = { code: 'SESSION_AUTHORITY_UNAVAILABLE' };
const pendingText = /has not been confirmed yet/;
const down = async () => { throw new Error('fixture: PostgreSQL is down'); };
const rpc = (code, message) => () => {
  throw new errors.RPCError(message, { className: 'channels.CreateChannel' }, code);
};

function fixture(t, { timeouts, limit = 450, vaultCreationOpen = true } = {}) {
  const events = [];
  const telegram = { dialogs: [], total: null, sends: 0, create: null, writes: true };
  const pool = createSessionPoolDouble();
  class Client {
    constructor(_session, _id, _hash, { networkSocket }) { this.socket = new networkSocket(); }
    setLogLevel() {}
    async connect() { assert.equal(pool.borrowed, 0, 'MASTER never starts with a client'); }
    async getDialogs() { return Object.assign([], { total: telegram.total ?? telegram.dialogs.length }); }
    iterDialogs() {
      events.push('search');
      const { dialogs } = telegram;
      return { total: telegram.total ?? dialogs.length, async *[Symbol.asyncIterator]() { yield* dialogs.map(entity => ({ entity })); } };
    }
    async invoke(request) {
      if (!(request instanceof Api.channels.CreateChannel)) return {};
      assert.equal(pool.borrowed, 0, 'nor sends with one');
      assert.equal(pool.attempts.has(user.id), true, 'the attempt is committed before the send');
      events.push('send');
      telegram.sends += 1;
      if (telegram.writes) this.socket.write(Buffer.alloc(0));
      if (telegram.create) return telegram.create();
      telegram.dialogs = [group];
      return { chats: [group] };
    }
    async destroy() { events.push('close'); }
  }
  Object.assign(process.env, {
    BEATGALER_MASTER_SESSION: 'fake-master-session', TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'fake-api-hash',
  });
  const load = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'telegram') return { TelegramClient: Client, Api, extensions: { PromisedNetSockets: class { write() {} close() {} } } };
    if (request === 'telegram/sessions') return { StringSession: class {} };
    return load.call(this, request, ...args);
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const lifecycle = createUserStorageLifecycle({
    ...master,
    createPrivateUserStorageGroup: input => master.createPrivateUserStorageGroup({ ...input, timeouts }),
    validateStoredChatId: Number,
    storageGroupLimit: limit,
    vaults: createIdentityVaults({ pool, transactions: createIdentityTransactions({ pool }), creationOpen: vaultCreationOpen }),
    retry: { windowMs: 60, delayMs: 5 },
  });
  // E5 §4.3: begin exige admisión; el usuario tiene una sesión viva en el doble y la petición la presenta.
  const sessionHash = 'd'.repeat(64);
  pool.rows.set(sessionHash, { session_key_hash: sessionHash, user_id: user.id, created_at: Date.now(), expires_at: Date.now() + 600_000 });
  const admission = { kind: 'account', proof: { sessionHash } };
  return { pool, telegram, events, warn, ensure: options => lifecycle.ensureAssigned(user, { admission, ...options }) };
}

test('creates once, saves the attempt before sending, and the next request only reads', async t => {
  const { pool, telegram, ensure } = fixture(t);
  const vault = await ensure();
  assert.deepEqual([vault.telegram_chat_id, vault.title], [chatId, group.title]);
  assert.deepEqual(pool.vaults.get(user.id), vault);
  assert.equal(pool.attempts.get(user.id).created_chat_id, chatId);
  const before = pool.statements.length;
  assert.deepEqual(await ensure(), vault);
  assert.equal(pool.statements.length - before, 1);
  assert.equal(telegram.sends, 1);
  assert.equal(pool.borrowed, 0);
});

for (const [name, prepare, cancelled] of [
  ['400', box => { box.telegram.create = rpc(400, 'CHANNELS_TOO_MUCH'); }, true],
  ['403', box => { box.telegram.create = rpc(403, 'CHAT_WRITE_FORBIDDEN'); }, true],
  ['420', box => { box.telegram.create = rpc(420, 'FLOOD_WAIT_9'); }, true],
  ['406 USER_RESTRICTED', box => { box.telegram.create = rpc(406, 'USER_RESTRICTED'); }, true],
  ['another 406', box => { box.telegram.create = rpc(406, 'AUTH_KEY_DUPLICATED'); }, false],
  ['500', box => { box.telegram.create = rpc(500, 'INTERNAL'); }, false],
  ['lost response', box => { box.telegram.create = () => { throw new Error('ECONNRESET'); }; }, false],
  ['response without a channel', box => { box.telegram.create = () => ({ chats: [] }); }, false],
  ['a response with another channel first', box => { box.telegram.create = () => ({ chats: [{ ...group, id: 5, title: 'Other' }, group] }); }, false],
  ['a response with another channel last', box => { box.telegram.create = () => ({ chats: [group, { ...group, id: 5, title: 'Other' }] }); }, false],
  ['deadline', box => { box.telegram.create = () => new Promise(() => {}); }, false],
  ['local failure without any write', box => {
    box.telegram.writes = false;
    box.telegram.create = () => { throw new Error('serialization failed'); };
  }, true],
]) {
  test(`after ${name}, ${cancelled ? 'the attempt is cancelled and another one can create' : 'the attempt stays and nobody creates again'}`, async t => {
    const box = fixture(t, { timeouts: { create: 20 } });
    prepare(box);
    await assert.rejects(box.ensure());
    const first = box.pool.attempts.get(user.id);
    assert.equal(first === undefined, cancelled);
    if (!cancelled) assert.equal(first.created_chat_id, null, 'no chat is evidence of an uncertain send');
    assert.equal(box.pool.vaults.size, 0);
    box.telegram.create = null;
    box.telegram.writes = true;
    if (cancelled) {
      await box.ensure();
      assert.equal(box.telegram.sends, 2);
    } else {
      for (let i = 0; i < 2; i++) await assert.rejects(box.ensure(), pendingText);
      assert.equal(box.telegram.sends, 1);
      assert.deepEqual(box.pool.attempts.get(user.id), first);
      // Recovery only finds the group. It never proves which attempt created it.
      box.telegram.dialogs = [group];
      assert.equal((await box.ensure()).telegram_chat_id, chatId);
      assert.equal(box.telegram.sends, 1);
      assert.equal(box.pool.attempts.get(user.id).created_chat_id, null);
    }
  });
}

test('an incomplete, ambiguous or duplicate search neither creates nor adopts; a count mismatch does not decide', async t => {
  const box = fixture(t);
  for (const dialogs of [
    Array(1000).fill({ title: 'other' }), [group, ...Array(999).fill({ title: 'other' })],
    [{ ...group, creator: false }], [group, { ...group, id: 5 }],
  ]) {
    box.telegram.dialogs = dialogs;
    await assert.rejects(box.ensure());
    assert.deepEqual([box.pool.vaults.size, box.pool.attempts.size, box.telegram.sends], [0, 0, 0]);
  }
  box.telegram.total = 7;
  box.telegram.dialogs = [];
  assert.equal((await box.ensure()).telegram_chat_id, chatId);
  assert.equal(box.telegram.sends, 1);
  // With an attempt, not even a search with a matching count authorizes a new group.
  box.telegram.total = null;
  box.telegram.dialogs = [];
  box.pool.vaults.clear();
  await assert.rejects(box.ensure(), pendingText);
  assert.equal(box.telegram.sends, 1);
});

test('closed: existing vaults and groups still work, and nothing is created, reserved or sent', async t => {
  const box = fixture(t, { vaultCreationOpen: false });
  await assert.rejects(box.ensure(), /cannot be created at the moment/);
  assert.deepEqual([box.pool.attempts.size, box.telegram.sends], [0, 0]);
  box.telegram.dialogs = [group];
  const vault = await box.ensure();
  assert.equal(vault.telegram_chat_id, chatId);
  assert.deepEqual(await box.ensure(), vault);
});

test('PostgreSQL errors at read, admission and assignment never cause an extra MASTER send', async t => {
  const box = fixture(t);
  box.pool.before.vault = down;
  await assert.rejects(box.ensure(), unavailable);
  delete box.pool.before.vault;
  assert.deepEqual(box.events, []);
  assert.equal(box.pool.acquired, 0);

  box.pool.before.begin = down;
  await assert.rejects(box.ensure(), { code: 'IDENTITY_TX_ABORTED' });
  delete box.pool.before.begin;
  assert.deepEqual([box.telegram.sends, box.pool.attempts.size], [0, 0]);

  box.pool.before.assign = down;
  await assert.rejects(box.ensure(), { code: 'IDENTITY_TX_ABORTED' });
  assert.equal(box.pool.attempts.get(user.id).created_chat_id, null);
  let failures = 2;
  box.pool.before.assign = async () => { if (failures-- > 0) await down(); };
  assert.equal((await box.ensure()).telegram_chat_id, chatId);
  assert.equal(box.telegram.sends, 1);
  assert.equal(box.pool.borrowed, 0);
});

test('the witness recovers a lost acknowledgement of begin, assign and cancel, without another send', async t => {
  for (const lostCommit of [1, 2]) {
    const box = fixture(t);
    let commits = 0;
    box.pool.after.commit = async () => { if (++commits === lostCommit) throw new Error('ECONNRESET'); };
    assert.equal((await box.ensure()).telegram_chat_id, chatId);
    assert.equal(box.telegram.sends, 1);
    assert.equal(box.pool.attempts.get(user.id).created_chat_id, chatId);
    t.mock.restoreAll();
  }
  const box = fixture(t);
  box.telegram.create = rpc(400, 'CHANNELS_TOO_MUCH');
  let commits = 0;
  box.pool.after.commit = async () => { if (++commits === 2) throw new Error('ECONNRESET'); };
  await assert.rejects(box.ensure(), { creationOutcome: 'definitive_rejection' });
  assert.equal(box.pool.attempts.size, 0);
  assert.equal(box.pool.statements.filter(sql => sql.startsWith('DELETE FROM vault_creations')).length, 1);
});

test('P2: with the pool full, MASTER closes at the deadline, begin still commits, and only then is it cancelled', { timeout: 10_000 }, async t => {
  const box = fixture(t, { timeouts: { callback: 20 } });
  const free = Promise.withResolvers();
  const connect = box.pool.connect;
  box.pool.connect = async () => { await free.promise; box.pool.connect = connect; return connect(); };
  const request = box.ensure();
  request.catch(() => {});
  for (let i = 0; i < 10_000 && !box.events.includes('close'); i++) await turn();
  assert.equal(box.events.includes('close'), true);
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(box.pool.statements.some(sql => sql.includes('vault_creations')), false, 'neither command has a client yet');
  free.resolve();
  await assert.rejects(request, { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'not_sent' });
  const writes = box.pool.statements.filter(sql => /^(?:INSERT INTO|DELETE FROM) vault_creations/.test(sql))
    .map(sql => sql.slice(0, 6));
  assert.deepEqual(writes, ['INSERT', 'DELETE']);
  assert.deepEqual([box.pool.attempts.size, box.telegram.sends, box.pool.borrowed], [0, 0, 0]);
  await box.ensure();
  assert.equal(box.telegram.sends, 1);
});

test('R1: a renewal that ends after the deadline cannot start begin', { timeout: 10_000 }, async t => {
  const box = fixture(t, { timeouts: { callback: 20 } });
  const renewal = Promise.withResolvers();
  await assert.rejects(box.ensure({ beforeCreate: () => renewal.promise }), { code: 'MASTER_DEADLINE_EXCEEDED' });
  assert.equal(box.events.at(-1), 'close');
  renewal.resolve();
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(box.pool.acquired, 0);
  assert.deepEqual([box.pool.attempts.size, box.telegram.sends], [0, 0]);
});
