'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { Api, errors } = require('telegram');
const { createPrivateUserStorageGroup: create } = require('../master-storage');

const account = { username: 'test-user', accountId: 'usr_safety', async beforeSend() {} };
const title = 'test-user [BG:usr_safety]';
const group = {
  id: 123, title, className: 'Channel', creator: true, megagroup: true, forum: true,
};
const found = { channelId: '123', botApiChatId: -100123, title };

function fixture(t, options = {}) {
  const calls = [];
  const { dialogs = [] } = options;
  const total = 'total' in options ? options.total : dialogs.length;
  class Client {
    constructor(_session, _id, _hash, clientOptions) {
      options.configure?.(clientOptions);
      if (clientOptions.networkSocket) this.socket = new clientOptions.networkSocket();
    }
    setLogLevel() {}
    async connect() { calls.push('connect'); await options.connect?.(); }
    async checkAuthorization() { return true; }
    async getDialogs({ limit }) {
      calls.push('search');
      if (limit === -1 && options.countFails) throw new Error('count unavailable');
      await options.search?.();
      return Object.assign(dialogs.map(entity => ({ entity })), { total });
    }
    iterDialogs({ limit }) {
      const self = this;
      return {
        total,
        async *[Symbol.asyncIterator]() { yield* await self.getDialogs({ limit }); },
      };
    }
    async invoke(request) {
      if (request instanceof Api.updates.GetState) return {};
      calls.push(request.className);
      if (request instanceof Api.channels.CreateChannel) {
        this.socket?.write(Buffer.alloc(0));
        if (options.create) return options.create();
        assert.equal(request.title, title);
        assert.equal(request.megagroup, true);
        assert.equal(request.forum, true);
        return { chats: [group] };
      }
      return options.topic?.(request);
    }
    async getInputEntity(username) { calls.push(username); return username; }
    async disconnect() { calls.push('disconnect'); }
    async destroy() { calls.push('close'); await options.close?.(); }
  }
  process.env.BEATGALER_MASTER_SESSION = 'fake-master-session';
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'fake-api-hash';
  const load = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'telegram') return { TelegramClient: Client, Api, extensions: { PromisedNetSockets: class {
      write() {}
    } } };
    if (request === 'telegram/sessions') return { StringSession: class {} };
    return load.call(this, request, ...args);
  });
  return calls;
}

test('creating and adopting do not depend on a count request', async t => {
  for (const dialogs of [[group], []]) {
    const calls = fixture(t, { dialogs, countFails: true });
    let result;
    await assert.doesNotReject(async () => { result = await create(account); });
    assert.deepEqual(result, found);
    assert.equal(calls.filter(name => name === 'search').length, 1);
    t.mock.restoreAll();
  }
});

test('adopts a matching MASTER forum and skips creation and the callback', async t => {
  const calls = fixture(t, { dialogs: [group] });
  let adopted;
  await assert.doesNotReject(async () => {
    adopted = await create({ ...account, beforeSend: () => assert.fail('unexpected callback') });
  });
  assert.deepEqual(adopted, found);
  assert.deepEqual(calls, ['connect', 'search', 'close']);
});

for (const fields of [
  { className: 'Chat' }, { creator: false }, { creator: 1 }, { megagroup: false },
  { forum: false }, { id: undefined },
]) {
  test(`rejects a marked but ambiguous group (${JSON.stringify(fields)}) without sending`, async t => {
    const calls = fixture(t, { dialogs: [{ ...group, ...fields }] });
    await assert.rejects(create(account), {
      code: 'STORAGE_RECONCILIATION_AMBIGUOUS', creationOutcome: 'not_sent',
    });
    assert.deepEqual(calls, ['connect', 'search', 'close']);
  });
}

test('counts two matching groups as duplicates even if one is ambiguous', async t => {
  const calls = fixture(t, { dialogs: [group, { ...group, id: 124, creator: false }] });
  await assert.rejects(create(account), {
    code: 'DUPLICATE_STORAGE_GROUPS', creationOutcome: 'not_sent',
    message: 'Multiple Telegram storage groups exist for BeatGaler account usr_safety.',
  });
  assert.deepEqual(calls, ['connect', 'search', 'close']);
});

for (const [label, search] of [
  ['one match at the limit', { dialogs: [group, ...Array(999).fill({ title: 'other' })] }],
  ['no match at the limit', { dialogs: Array(1000).fill({ title: 'other' }) }],
]) {
  test(`blocks creation and adoption for ${label}`, async t => {
    const calls = fixture(t, search);
    await assert.rejects(create(account), {
      code: 'STORAGE_RECONCILIATION_INCOMPLETE', creationOutcome: 'not_sent',
    });
    assert.deepEqual(calls, ['connect', 'search', 'close']);
  });
}

// The total proves nothing. It only warns, and `beforeSend` decides whether to create.
for (const [label, total, warns] of [
  ['omitted dialogs', 2, true], ['a lower total', 0, true], ['an unknown total', undefined, false], ['an invalid total', NaN, false],
]) {
  for (const adopts of [true, false]) {
    test(`${adopts ? 'adopts one match' : 'asks before creating'} with ${label}, ${warns ? 'with a warning without data' : 'without a warning'}`, async t => {
      const warn = t.mock.method(console, 'warn', () => {});
      const calls = fixture(t, { dialogs: adopts ? [group] : [{ title: 'other' }], total });
      const refused = new Error('not authorized');
      const beforeSend = async () => { calls.push('callback'); throw refused; };
      if (adopts) assert.deepEqual(await create({ ...account, beforeSend }), found);
      else await assert.rejects(create({ ...account, beforeSend }), error => error === refused);
      assert.deepEqual(calls, ['connect', 'search', ...(adopts ? [] : ['callback']), 'close']);
      assert.deepEqual(warn.mock.calls.map(call => call.arguments),
        warns ? [['[storage] Telegram dialog count does not match the dialogs received.']] : []);
    });
  }
}

test('a search with 999 dialogs is complete, without a warning when the count matches', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const calls = fixture(t, { dialogs: Array(999).fill({ title: 'other' }) });
  assert.deepEqual(await create(account), found);
  assert.equal(calls.includes('channels.CreateChannel'), true);
  assert.equal(warn.mock.callCount(), 0);
});

test('nothing starts without a callback that authorizes the send', async t => {
  const calls = fixture(t);
  await assert.rejects(create({ ...account, beforeSend: undefined }), { name: 'TypeError', message: 'beforeSend must be a function.' });
  assert.deepEqual(calls, []);
});

test('waits for the callback after the search and before submitting a new vault', async t => {
  const calls = fixture(t, { dialogs: [{ ...group, title: 'test-user [BG:usr_safety_other]' }] });
  const pause = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pending = create({
    ...account,
    async beforeSend() {
      calls.push('callback');
      entered.resolve();
      await pause.promise;
    },
  });
  try {
    await Promise.race([entered.promise, pending]);
    assert.deepEqual(calls, ['connect', 'search', 'callback']);
  } finally {
    pause.resolve();
  }
  assert.deepEqual(await pending, found);
  assert.deepEqual(calls, [
    'connect', 'search', 'callback', 'channels.CreateChannel',
    'channels.EditForumTopic', 'channels.UpdatePinnedForumTopic', 'close',
  ]);
});

test('passes callback rejection by identity when closing also fails', async t => {
  const callerError = Object.freeze(new Error('intent rejected'));
  const calls = fixture(t, { close() { throw new Error('close failed'); } });
  await assert.rejects(create({
    ...account,
    async beforeSend() { calls.push('callback'); throw callerError; },
  }), error => error === callerError);
  assert.deepEqual(calls, ['connect', 'search', 'callback', 'close']);
});

for (const [code, message] of [
  [400, 'OPAQUE_A'], [403, 'OPAQUE_B'], [420, 'OPAQUE_C'],
  [500, 'INTERNAL'], [500, 'RPC_CALL_FAIL'], [401, 'AUTH_KEY_UNREGISTERED'], [406, 'AUTH_KEY_DUPLICATED'],
  [303, 'USER_MIGRATE_3'], ['400', 'STRING_CODE'], [null, 'ECONNRESET'],
]) {
  test(`classifies CreateChannel rejection ${message} by RPC type and numeric code`, async t => {
    t.mock.method(console, 'warn', () => {});
    const failure = code ? new errors.RPCError(message, { className: 'channels.CreateChannel' }, code) : new Error(message);
    const calls = fixture(t, {
      create() { throw failure; },
      close() { throw new Error('close failed'); },
    });
    const outcome = [400, 403, 420].includes(code) ? 'definitive_rejection' : 'uncertain';
    await assert.rejects(create(account), error => error === failure && error.creationOutcome === outcome);
    assert.deepEqual(calls, ['connect', 'search', 'channels.CreateChannel', 'close']);
  });
}

test('an RPC error during search occurs before CreateChannel', async t => {
  const failure = new errors.RPCError('SEARCH_REJECTED', undefined, 400);
  const calls = fixture(t, { search() { throw failure; } });
  await assert.rejects(create(account), error => error === failure && error.creationOutcome === 'not_sent');
  assert.deepEqual(calls, ['connect', 'search', 'close']);
});

const other = { ...group, id: 124, title: 'Other' };
const creation = channelId => ({ message: { action: { className: 'MessageActionChannelCreate' }, peerId: { channelId } } });
for (const [label, response] of [
  ['no chats', { chats: [] }], ['nothing', undefined], ['only a basic group', { chats: [{ id: 123, className: 'Chat' }] }],
  ['another channel first', { chats: [other, group] }], ['another channel last', { chats: [group, other] }],
  ['a forbidden channel', { chats: [group, { id: 124, className: 'ChannelForbidden' }] }],
  ['two channels with the marker', { chats: [group, { ...other, title }] }],
  ['only another channel', { chats: [other] }], ['a channel without ID', { chats: [{ ...group, id: undefined }] }],
  ['another creator', { chats: [{ ...group, creator: false }] }], ['no megagroup', { chats: [{ ...group, megagroup: false }] }],
  ['no forum', { chats: [{ ...group, forum: undefined }] }],
  ['the creation of another channel', { chats: [group], updates: [creation(124)] }],
  ['two creations', { chats: [group], updates: [creation(123), creation(124)] }],
  ['a creation without a channel', { chats: [group], updates: [creation(undefined)] }],
]) {
  test(`a creation response with ${label} does not identify the group: uncertain, and no topic edits`, async t => {
    const calls = fixture(t, { create: () => response });
    await assert.rejects(create(account), {
      message: 'Telegram did not identify the created group.', creationOutcome: 'uncertain',
    });
    assert.deepEqual(calls.slice(-2), ['channels.CreateChannel', 'close']);
  });
}

test('accepts the only channel with or without its creation message, and beside a basic group', async t => {
  for (const response of [
    { chats: [group], updates: [creation(123), { className: 'UpdateChannel', channelId: 999 }] }, { chats: [group] },
    { chats: [{ id: 5, className: 'Chat' }, group], updates: [] },
  ]) {
    fixture(t, { create: () => response });
    let created;
    await assert.doesNotReject(async () => { created = await create(account); });
    assert.deepEqual(created, found);
    t.mock.restoreAll();
  }
});

test('preserves the existing best-effort topic edits on Telegram rejection', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const calls = fixture(t, { topic() { throw new errors.RPCError('CHAT_WRITE_FORBIDDEN', undefined, 403); } });
  await assert.doesNotReject(async () => assert.deepEqual(await create(account), found));
  assert.deepEqual(calls.slice(-3), ['channels.EditForumTopic', 'channels.UpdatePinnedForumTopic', 'close']);
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) assert.equal(call.arguments.length, 1);
});

for (const adopted of [false, true]) {
  test(`preserves the ${adopted ? 'adopted' : 'created'} group when close fails`, async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const calls = fixture(t, {
      dialogs: adopted ? [group] : [],
      close() { throw new Error('private details'); },
    });
    await assert.doesNotReject(async () => assert.deepEqual(await create(account), found));
    assert.equal(calls.at(-1), 'close');
    assert.equal(calls.includes('channels.CreateChannel'), !adopted);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['[storage] Telegram MASTER close failed.']]);
  });
}

for (const stage of ['connect', 'search', 'callback', 'create']) {
  test(`bounds stalled ${stage} and observes late rejection`, { timeout: 1000 }, async t => {
    const blocked = Promise.withResolvers();
    const fallback = setTimeout(() => blocked.reject(new Error('late rejection')), 100);
    t.after(() => clearTimeout(fallback));
    const stall = () => blocked.promise;
    const calls = fixture(t, { [stage]: stall });
    await assert.rejects(create({
      ...account,
      ...(stage === 'callback' && { beforeSend: stall }),
      timeouts: { [stage]: 10 },
    }), {
      code: 'MASTER_DEADLINE_EXCEEDED',
      message: `Telegram MASTER ${stage} deadline exceeded.`,
      creationOutcome: stage === 'create' ? 'uncertain' : 'not_sent',
    });
    blocked.reject(new Error('late rejection'));
    await nextTurn();
    assert.equal(calls.at(-1), 'close');
    assert.equal(calls.includes('channels.CreateChannel'), stage === 'create');
    assert.equal(calls.includes('channels.UpdatePinnedForumTopic'), false);
  });
}

for (const step of ['channels.EditForumTopic', 'channels.UpdatePinnedForumTopic', 'close']) {
  test(`preserves the created group after the ${step} deadline`, { timeout: 1000 }, async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const blocked = Promise.withResolvers();
    let fallbackReached = false;
    const fallback = setTimeout(() => {
      fallbackReached = true;
      blocked.reject(new Error('late rejection'));
    }, 100);
    t.after(() => clearTimeout(fallback));
    const calls = fixture(t, {
      topic: request => request.className === step ? blocked.promise : undefined,
      close: () => step === 'close' ? blocked.promise : undefined,
    });
    await assert.doesNotReject(async () =>
      assert.deepEqual(await create({ ...account, timeouts: { topic: 10, close: 10 } }), found));
    assert.equal(fallbackReached, false);
    blocked.reject(new Error('late rejection'));
    await nextTurn();
    assert.equal(calls.at(-1), 'close');
    assert.equal(calls.includes('channels.UpdatePinnedForumTopic'), step !== 'channels.EditForumTopic');
    assert.equal(warn.mock.callCount(), 1);
  });
}

test('a callback that resolves after its deadline never submits the group', async t => {
  const calls = fixture(t);
  const delayed = Promise.withResolvers();
  await assert.rejects(create({
    ...account, beforeSend: () => delayed.promise, timeouts: { callback: 10 },
  }), { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'not_sent' });
  delayed.resolve();
  await nextTurn();
  assert.deepEqual(calls, ['connect', 'search', 'close']);
});

test('the callback signal aborts with the deadline error, before MASTER closes, and not otherwise', async t => {
  const calls = fixture(t);
  let signal;
  let reason;
  await assert.rejects(create({
    ...account,
    beforeSend: input => new Promise((_, reject) => {
      signal = input.signal;
      signal.addEventListener('abort', () => {
        calls.push('abort');
        reason = signal.reason;
        reject(reason); // The same error object. Its classification must not be lost.
      });
    }),
    timeouts: { callback: 10 },
  }), error => {
    assert.equal(error, reason);
    assert.deepEqual([error.code, error.creationOutcome], ['MASTER_DEADLINE_EXCEEDED', 'not_sent']);
    return true;
  });
  assert.deepEqual(calls, ['connect', 'search', 'abort', 'close']);

  assert.deepEqual(await create({ ...account, beforeSend: async input => { signal = input.signal; } }), found);
  assert.equal(signal.aborted, false);
});

test('the callback deadline covers renewing an installation and begin with its witness', async () => {
  const { MASTER_TIMEOUTS } = require('../master-storage-transport');
  assert.ok(MASTER_TIMEOUTS.callback > 5000 + 5000 + 1500);
});

test('late callback rejection during close preserves the classified deadline error', async t => {
  const delayed = Promise.withResolvers();
  const calls = fixture(t, {
    close() { delayed.reject(new Error('callback rejected during close')); },
  });
  await assert.rejects(create({
    ...account, beforeSend: () => delayed.promise, timeouts: { callback: 10 },
  }), { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'not_sent' });
  assert.deepEqual(calls, ['connect', 'search', 'close']);
});
