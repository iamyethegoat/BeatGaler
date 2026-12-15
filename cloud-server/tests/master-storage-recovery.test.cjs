'use strict';

const assert = require('node:assert/strict');
const Module = require('module');
const test = require('node:test');
const { Api } = require('telegram');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

let dialogs = [];
let dialogTotal;
let disconnectCount = 0;

class FakeTelegramClient {
  constructor() {}
  setLogLevel() {}
  async connect() {}
  async invoke(request) { assert.ok(request instanceof Api.updates.GetState); }
  async getDialogs() { return Object.assign(dialogs, { total: dialogTotal ?? dialogs.length }); }
  iterDialogs() {
    return {
      total: dialogTotal ?? dialogs.length,
      async *[Symbol.asyncIterator]() { yield* dialogs; },
    };
  }
  async disconnect() { disconnectCount += 1; }
  destroy = this.disconnect;
}

class FakeStringSession {
  constructor(value) { this.value = value; }
}

test('MASTER reconciliation refuses an incomplete dialog scan', async () => {
  process.env.BEATGALER_MASTER_SESSION = 'test-master-session';
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'test-api-hash';
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'telegram') return {
      TelegramClient: FakeTelegramClient, Api, extensions: { PromisedNetSockets: class {} },
    };
    if (request === 'telegram/sessions') return { StringSession: FakeStringSession };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../master-storage.js')];
    const storage = require('../master-storage.js');
    dialogs = Array.from({ length: 1000 }, (_, id) => ({ entity: { id: id + 1, title: 'other' } }));
    await assert.rejects(
      () => storage.findStorageChannelByAccountId(new FakeTelegramClient(), 'usr_recovery'),
      error => error?.code === 'STORAGE_RECONCILIATION_INCOMPLETE',
    );

  } finally {
    dialogTotal = undefined;
    Module._load = originalLoad;
  }
});

test('login fails closed for an invalid vault binding without replacing it', async t => {
  const invalidChatId = 'invalid-vault-binding';
  const invalidEmail = 'invalid-vault@example.test';
  let invalidUserId;
  const storage = require('../master-storage');
  const create = t.mock.method(storage, 'createPrivateUserStorageGroup', async () => ({
    botApiChatId: '-1009876543210', title: 'Unexpected replacement',
  }));
  await withCloud(async (_app, send, memory) => {
    const login = (email, beatgalerUserId) => send('POST', '/auth/login', {
      headers: { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' },
      body: { email, password: account.password, beatgalerUserId },
    });
    assert.equal((await login(account.email, account.beatgalerUserId)).status, 200);
    const rejected = await login(invalidEmail, 'invalid-vault-installation');
    assert.equal(rejected.status, 503, rejected.data);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal((await memory.authority.port.vaults.read(invalidUserId)).telegram_chat_id, invalidChatId);
    assert.deepEqual([create.mock.callCount()], [0]);
  }, {
    async seedAuthority({ seed }) {
      const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../password-kdf');
      const salt = '0123456789abcdef0123456789abcdef';
      const password = { hash: await hashPassword(account.password, salt), salt, algorithm: PASSWORD_HASH_ALGORITHM };
      invalidUserId = seed.user({ username: 'invalid-vault', email: invalidEmail, password });
      seed.vault(invalidUserId, { chatId: invalidChatId });
    },
  });
});

test('Storage assignment validates a stored vault locally and never replaces an invalid binding', async t => {
  const invalid = new Error('Invalid stored chat ID');
  const validateStoredChatId = t.mock.fn(value => {
    if (value !== '-100123') throw invalid;
    return Number(value);
  });
  const unexpected = t.mock.fn(() => { throw new Error('Unexpected storage operation'); });
  const stored = { usr_valid: { telegram_chat_id: '-100123' }, usr_invalid: { telegram_chat_id: 'malformed' } };
  const lifecycle = createUserStorageLifecycle({
    validateStoredChatId,
    createPrivateUserStorageGroup: unexpected,
    masterStorageReady: unexpected,
    storageGroupLimit: 5,
    vaults: { read: async id => stored[id], begin: unexpected, assign: unexpected, cancel: unexpected },
  });

  assert.equal(await lifecycle.ensureAssigned({ id: 'usr_valid' }), stored.usr_valid);
  await assert.rejects(() => lifecycle.ensureAssigned({ id: 'usr_invalid' }), error => error === invalid);
  await assert.rejects(() => lifecycle.ensureAssigned({ id: 'usr_valid' }, { vault: stored.usr_invalid }), error => error === invalid);
  assert.deepEqual(validateStoredChatId.mock.calls.map(call => call.arguments), [['-100123'], ['malformed'], ['malformed']]);
  assert.equal(unexpected.mock.callCount(), 0);
});
