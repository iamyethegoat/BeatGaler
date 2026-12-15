'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { Api, TelegramClient, errors, extensions, helpers } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { AuthKey } = require('telegram/crypto/AuthKey');
const { FullPacketCodec } = require('telegram/network/connection/TCPFull');
const { MessageContainer, RPCResult, TLMessage } = require('telegram/tl/core');
const { createPrivateUserStorageGroup: create } = require('../master-storage');
const { attempts } = require('./helpers/catalog-net-guard.cjs');

const createId = Api.channels.CreateChannel.CONSTRUCTOR_ID;
const editId = Api.channels.EditForumTopic.CONSTRUCTOR_ID;
const pinId = Api.channels.UpdatePinnedForumTopic.CONSTRUCTOR_ID;
const ackId = Api.MsgsAck.CONSTRUCTOR_ID;
const pingId = Api.Ping.CONSTRUCTOR_ID;
const dialogsId = Api.messages.GetDialogs.CONSTRUCTOR_ID;
const account = { username: 'test-user', accountId: 'usr_gramjs', async beforeSend() {} };
const title = 'test-user [BG:usr_gramjs]';
const success = { title, channelId: '123', botApiChatId: -100123 };
const timeouts = { connect: 1000, search: 1000, create: 250, topic: 250, close: 250 };
const createRequestSuffix = / \(caused by channels\.CreateChannel\)$/;
test.after(() => assert.deepEqual(attempts, []));

function readFrames(bytes, container) {
  const reader = new extensions.BinaryReader(bytes);
  const frames = [];
  while (reader.tellPosition() < bytes.length) {
    const msgId = reader.readLong();
    const seqNo = reader.readInt();
    const body = reader.read(reader.readInt());
    const id = body.readUInt32LE(0);
    if (id === MessageContainer.CONSTRUCTOR_ID) {
      frames.push(...readFrames(body.subarray(8), { msgId, seqNo }));
    } else {
      const request = id === dialogsId ? new extensions.BinaryReader(body).tgReadObject() : undefined;
      frames.push({ id, msgId, seqNo, container, request });
    }
  }
  return frames;
}

function replyState(socket, frame) {
  socket.reply(frame, new Api.updates.State({ pts: 0, qts: 0, date: 0, seq: 0, unreadCount: 0 }));
}

async function fixture(t, onCreate, {
  bare = false, onTopic, onState = replyState, dialogs, beforeWrite, onConnect, onClose, onDestroy, onWrite, onLookup,
} = {}) {
  const authKey = new AuthKey();
  await authKey.setKey(Buffer.alloc(256, 0x33));
  const session = new StringSession();
  session.setDC(2, '127.0.0.1', 80);
  session.setAuthKey(authKey);
  process.env.BEATGALER_MASTER_SESSION = session.save();
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'fake-api-hash';

  const responses = new Map();
  const outgoing = new Map();
  const instrumented = new WeakSet();
  const codec = new FullPacketCodec();
  const sent = [];
  const writes = [];
  const received = [];
  const dialogRequests = [];
  const entered = Promise.withResolvers();
  const opened = [];
  const dcLookups = [];
  let connectedAuthKey;
  let client;
  let nextPacket = 0;

  class MemorySocket {
    buffer = Buffer.alloc(0);
    readable = Promise.withResolvers();
    closed = false;

    async connect() {
      opened.push(this);
      onConnect?.();
      // Observe outbound payloads before encryption, then count only actual writes.
      // Substitute server-side TL messages at the inverse boundary for replies.
      const state = client._sender._state;
      connectedAuthKey ??= client._sender.authKey;
      if (instrumented.has(state)) return;
      instrumented.add(state);
      const encrypt = state.encryptMessageData.bind(state);
      state.encryptMessageData = async plain => {
        const cipher = await encrypt(plain);
        const frames = readFrames(plain);
        outgoing.set(cipher.toString('hex'), frames);
        if (beforeWrite && frames.some(frame => frame.id === createId)) await beforeWrite(() => codec.encodePacket(cipher));
        return cipher;
      };
      state.decryptMessageData = async packet => {
        const response = responses.get(packet.readUInt32LE());
        if (response.obj instanceof Api.BadServerSalt || response.obj instanceof Api.BadMsgNotification) {
          received.push({ notice: response.obj, writes: sent.length, socket: this });
        }
        return response;
      };
    }

    write(packet) {
      if (this.closed) throw new Error('memory connection closed');
      const key = packet.subarray(8, -4).toString('hex');
      const frames = outgoing.get(key);
      assert.ok(frames, 'real TCPFull write must have a corresponding encrypted frame');
      outgoing.delete(key);
      writes.push(frames.map(frame => frame.id));
      onWrite?.(this, frames);
      for (const frame of frames) this.dispatch(frame);
    }

    dispatch(frame) {
      switch (frame.id) {
        case ackId: return;
        case pingId: return;
        case createId:
          entered.resolve();
          onCreate(this, frame, sent, () => sent.push({ ...frame, socket: this }));
          return;
        case editId:
        case pinId:
          if (onTopic) onTopic(this, frame);
          else this.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
          return;
        case dialogsId:
          dialogRequests.push(frame);
          this.reply(frame, (typeof dialogs === 'function' ? dialogs(frame.request) : dialogs) ||
            new Api.messages.Dialogs({ dialogs: [], messages: [], chats: [], users: [] }));
          return;
        case Api.updates.GetState.CONSTRUCTOR_ID:
          onState(this, frame);
          return;
        case Api.InvokeWithLayer.CONSTRUCTOR_ID:
          this.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
          return;
        case Api.help.GetConfig.CONSTRUCTOR_ID:
          onLookup(this, frame);
          return;
        default: assert.fail(`Unexpected outgoing TL constructor ${frame.id.toString(16)}`);
      }
    }

    enqueue(frame, response) {
      const body = Buffer.alloc(4);
      body.writeUInt32LE(++nextPacket);
      responses.set(nextPacket, new TLMessage(frame.msgId.add(1), 0, response));
      if (!this.closed) this.buffer = Buffer.concat([this.buffer, codec.encodePacket(body)]);
      this.readable.resolve();
    }

    reply(frame, response) {
      this.enqueue(frame, response instanceof Api.RpcError
        ? new RPCResult(frame.msgId, undefined, response)
        : new RPCResult(frame.msgId, response.getBytes()));
    }

    async readExactly(size) {
      while (this.buffer.length < size && !this.closed) {
        await this.readable.promise;
        this.readable = Promise.withResolvers();
      }
      if (this.closed) throw new Error('memory connection closed');
      const result = this.buffer.subarray(0, size);
      this.buffer = this.buffer.subarray(size);
      return result;
    }

    async close() {
      if (!this.closed) onClose?.(this);
      this.closed = true;
      this.readable.resolve();
    }
  }

  class Client extends TelegramClient {
    constructor(session, id, hash, options) {
      const baseLogger = new extensions.Logger('none');
      options = { ...options, baseLogger };
      super(session, id, hash, bare
        ? { ...options, networkSocket: MemorySocket, requestRetries: 2, floodSleepThreshold: 60 }
        : options);
      client = this;
    }
    async getDC(id) {
      dcLookups.push(id);
      if (onLookup) return super.getDC(id);
      return { id, ipAddress: '127.0.0.1', port: 80 };
    }
    async getMe() { return undefined; }
    async destroy() {
      await super.destroy();
      await onDestroy?.();
    }
  }

  const load = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'telegram') return { TelegramClient: Client, Api, extensions: { PromisedNetSockets: MemorySocket } };
    return load.call(this, request, ...args);
  });
  t.after(async () => {
    // Only for the pre-existing AuthKey timer after DC migration. Release the
    // synthetic key so the old sender can finish waiting for it in this test.
    if (connectedAuthKey && !connectedAuthKey.getKey()) await connectedAuthKey.setKey(authKey.getKey());
  });
  return {
    sent, received, dialogRequests, entered: entered.promise, opened, dcLookups, writes,
    flushAck: () => client._sender._sendQueue.setReady(),
    queuePing: () => client._sender.send(new Api.Ping({ pingId: helpers.returnBigInt(1) })).catch(() => {}),
    probe: () => client.invoke(new Api.updates.GetState()), close: () => client.destroy(),
  };
}

function channelFixture(id = 123) {
  return new Api.Channel({
    id: helpers.returnBigInt(id),
    title: id === 123 ? title : `Other ${id}`,
    creator: true, megagroup: true, forum: true, accessHash: helpers.returnBigInt(42),
    photo: new Api.ChatPhotoEmpty(), date: 0,
  });
}

function complete(socket, frame) {
  socket.reply(frame, new Api.Updates({ updates: [], chats: [channelFixture()], users: [], date: 0, seq: 0 }));
}

function recordSuccess(socket, frame, _sent, record) {
  record();
  complete(socket, frame);
}

// What Telegram documents for a created channel: its creation message, with the channel in `chats`.
function creationUpdates(createdId, channels) {
  const peerId = new Api.PeerChannel({ channelId: helpers.returnBigInt(createdId) });
  return new Api.Updates({
    updates: [
      new Api.UpdateChannel({ channelId: helpers.returnBigInt(createdId) }),
      new Api.UpdateNewChannelMessage({
        message: new Api.MessageService({ id: 1, peerId, date: 0, action: new Api.MessageActionChannelCreate({ title }) }),
        pts: 1, ptsCount: 1,
      }),
    ],
    chats: channels, users: [], date: 0, seq: 0,
  });
}

for (const [label, createdId, channels, accepted] of [
  ['its only channel', 123, () => [channelFixture()], true],
  ['another channel first', 123, () => [channelFixture(124), channelFixture()], false],
  ['another channel last', 123, () => [channelFixture(), channelFixture(124)], false],
  ['only another channel', 124, () => [channelFixture(124)], false],
  ['the creation of another channel', 124, () => [channelFixture()], false],
  ['a channel that is not a forum', 123, () => [Object.assign(channelFixture(), { forum: false })], false],
]) {
  test(`real GramJS decodes a creation response with ${label}: ${accepted ? 'created' : 'uncertain'}`, async t => {
    const topics = [];
    const { sent } = await fixture(t, (socket, frame, _sent, record) => {
      record();
      socket.reply(frame, creationUpdates(createdId, channels()));
    }, {
      onTopic(socket, frame) {
        topics.push(frame.id);
        socket.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
      },
    });
    if (accepted) {
      let created;
      await assert.doesNotReject(async () => { created = await create({ ...account, timeouts }); });
      assert.deepEqual(created, success);
    } else {
      await assert.rejects(create({ ...account, timeouts }), {
        message: 'Telegram did not identify the created group.', creationOutcome: 'uncertain',
      });
    }
    assert.deepEqual(topics, accepted ? [editId, pinId] : []);
    assert.equal(sent.length, 1);
  });
}

function rpcError(errorCode, errorMessage) {
  return new Api.RpcError({ errorCode, errorMessage });
}

function badNotice(target, errorCode) {
  const fields = { badMsgId: target.msgId, badMsgSeqno: target.seqNo, errorCode };
  return errorCode === 48
    ? new Api.BadServerSalt({ ...fields, newServerSalt: helpers.returnBigInt(99) })
    : new Api.BadMsgNotification(fields);
}

for (const { code, container = false, rejection } of [
  { code: 16 }, { code: 17 }, { code: 32 }, { code: 33 }, { code: 48 },
  { code: 48, container: true },
  { code: 32, rejection: rpcError(400, 'CHANNELS_TOO_MUCH') },
  { code: 32, rejection: rpcError(403, 'CHAT_WRITE_FORBIDDEN') },
  { code: 32, rejection: rpcError(420, 'FLOOD_WAIT_1') },
]) {
  test(`GramJS resends only after matching notice ${code}${container ? ' for the container' : ''}${rejection ? ` before RPC ${rejection.errorCode}` : ''}`, async t => {
    const second = Promise.withResolvers();
    const { sent, received, entered, opened } = await fixture(t, (_socket, _frame, writes, record) => {
      record();
      if (writes.length === 2) second.resolve();
    });
    const pending = create({ ...account, timeouts: { ...timeouts, create: 1000 } });
    // If an assertion fails before the fake peer replies, observe the deadline.
    pending.catch(() => {});
    t.after(() => pending.catch(() => {}));
    await Promise.race([entered, pending]);
    await delay(25);
    assert.equal(sent.length, 1);
    assert.deepEqual(received, []);
    const [first] = sent;
    const target = container ? first.container : first;
    assert.ok(target, 'wire packet must contain the targeted container');
    const notice = badNotice(target, code);
    first.socket.enqueue(first, notice);
    assert.equal(await Promise.race([second.promise.then(() => true), pending.then(() => false, () => false)]), true,
      'matching notice must trigger the second socket write');
    await delay(25);
    assert.equal(sent.length, 2);
    assert.deepEqual(received, [{ notice, writes: 1, socket: first.socket }]);
    const retry = sent[1];
    assert.notEqual(retry.msgId.toString(), first.msgId.toString());
    assert.equal(retry.socket, first.socket);
    assert.equal(opened.length, 1);
    if (container) {
      const stale = badNotice(target, code);
      retry.socket.enqueue(retry, stale);
      await delay(25);
      assert.deepEqual(received[1], { notice: stale, writes: 2, socket: first.socket });
      assert.equal(sent.length, 2, 'a notice for the old container must not resend the new message');
    }
    if (rejection) {
      retry.socket.reply(retry, rejection);
      await assert.rejects(pending, {
        code: rejection.errorCode, creationOutcome: 'definitive_rejection',
      });
    } else {
      complete(retry.socket, retry);
      assert.deepEqual(await pending, success);
    }
    assert.equal(sent.length, 2);
  });
}

for (const code of [20, 18]) {
  test(`GramJS does not resend after bad-message code ${code}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, _writes, record) => {
      record();
      socket.enqueue(frame, badNotice(frame, code));
    });
    await assert.rejects(create({ ...account, timeouts }), error =>
      error instanceof errors.BadMessageError && error.code === code && error.creationOutcome === 'uncertain');
    assert.equal(sent.length, 1);
    assert.equal(opened.length, 1);
  });
}

test('notice for a different transmitted message does not resend CreateChannel', async t => {
  const other = Promise.withResolvers();
  const otherWrites = [];
  let probing = false;
  const { sent, received, entered, opened, probe } = await fixture(t, (_socket, _frame, _writes, record) => record(), {
    onState(socket, frame) {
      if (!probing) return replyState(socket, frame);
      otherWrites.push(frame);
      if (otherWrites.length === 1) other.resolve(frame);
      else replyState(socket, frame);
    },
  });
  const pending = create({ ...account, timeouts: { ...timeouts, create: 1000 } });
  pending.catch(() => {});
  t.after(() => pending.catch(() => {}));
  await Promise.race([entered, pending]);
  const [first] = sent;
  probing = true;
  const probeResult = probe();
  probeResult.catch(() => {});
  const otherFrame = await Promise.race([other.promise, pending]);
  assert.notEqual(otherFrame.msgId.toString(), first.msgId.toString());
  const notice = badNotice(otherFrame, 32);
  first.socket.enqueue(first, notice);
  await delay(25);
  assert.deepEqual(received, [{ notice, writes: 1, socket: first.socket }]);
  assert.equal(sent.length, 1);
  complete(first.socket, first);
  assert.deepEqual(await pending, success);
  assert.equal((await probeResult).className, 'updates.State');
  assert.equal(otherWrites.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

test('real GramJS creates on one write in the success case', async t => {
  const { sent, opened } = await fixture(t, recordSuccess);
  assert.deepEqual(await create({ ...account, timeouts }), success);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].closed, true);
});

test('GramJS connect false fails with the connection error before GetState', async t => {
  const { opened, writes } = await fixture(t, recordSuccess, {
    onConnect() { throw new Error('synthetic TCP refusal'); },
  });
  await assert.rejects(create({ ...account, timeouts: { ...timeouts, connect: 100 } }), {
    message: 'Could not connect to Telegram MASTER.', creationOutcome: 'not_sent',
  });
  assert.deepEqual(writes, []);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].closed, true);
});

for (const [code, message, unauthorized = false] of [
  [401, 'AUTH_KEY_UNREGISTERED', true], [406, 'AUTH_KEY_DUPLICATED', true],
  [406, 'AUTH_KEY_DUPLICATED_EXTRA'], [406, 'USER_RESTRICTED'], [500, 'INTERNAL'],
]) {
  test(`GramJS GetState classifies ${message} (RPC ${code})`, async t => {
    const { sent } = await fixture(t, recordSuccess, {
      onState(socket, frame) { socket.reply(frame, rpcError(code, message)); },
    });
    await assert.rejects(create({ ...account, timeouts }), error => {
      assert.equal(error.creationOutcome, 'not_sent');
      if (unauthorized) assert.equal(error.message, 'Saved master Telegram session is no longer authorized.');
      else {
        assert.ok(error instanceof errors.RPCError);
        assert.equal(error.errorMessage, message);
        assert.equal(error.code, code);
      }
      return true;
    });
    assert.equal(sent.length, 0);
  });
}

function observeFloodSleep(t) {
  const sleep = helpers.sleep;
  const mocked = t.mock.method(helpers, 'sleep', ms => ms === 1000 ? Promise.resolve() : sleep(ms));
  return () => mocked.mock.calls.filter(call => call.arguments[0] === 1000).length;
}

for (const [rpc, outcome, createCount] of [
  ['updates.GetState', 'not_sent', 0],
  ['messages.GetDialogs', 'not_sent', 0],
  ['channels.CreateChannel', 'definitive_rejection', 1],
]) {
  test(`GramJS propagates a positive flood wait from ${rpc} without sleeping`, async t => {
    const sleeps = observeFloodSleep(t);
    const flood = rpcError(420, 'FLOOD_WAIT_1');
    const { sent } = await fixture(t, (socket, frame, _writes, record) => {
      record();
      socket.reply(frame, flood);
    }, {
      onState: rpc === 'updates.GetState' ? (socket, frame) => socket.reply(frame, flood) : replyState,
      dialogs: rpc === 'messages.GetDialogs' ? flood : undefined,
    });
    await assert.rejects(create({ ...account, timeouts }), {
      constructor: errors.FloodWaitError, code: 420, seconds: 1, creationOutcome: outcome,
      message: `A wait of 1 seconds is required (caused by ${rpc})`,
    });
    assert.equal(sleeps(), 0);
    assert.equal(sent.length, createCount);
  });
}

test('GramJS tolerates a positive topic flood wait without sleeping and keeps the created group', async t => {
  const sleeps = observeFloodSleep(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const topics = [];
  const { received, sent } = await fixture(t, recordSuccess, {
    onTopic(socket, frame) {
      topics.push(frame.id);
      if (frame.id === editId) {
        socket.enqueue(sent[0], badNotice(sent[0], 32));
        socket.reply(frame, rpcError(420, 'FLOOD_WAIT_1'));
      } else {
        socket.reply(frame, new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }));
      }
    },
  });
  assert.deepEqual(await create({ ...account, timeouts }), success);
  assert.equal(sleeps(), 0);
  assert.deepEqual(topics, [editId, pinId]);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[storage] storage group created but #general rename failed.'],
  ]);
  assert.equal(received.length, 1);
  assert.equal(sent.length, 1);
});

function dialogFixture(channel, date, peer = new Api.PeerChannel({ channelId: channel.id })) {
  const dialog = new Api.Dialog({
    peer, topMessage: 1, readInboxMaxId: 0, readOutboxMaxId: 0,
    unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0,
    notifySettings: new Api.PeerNotifySettings(),
  });
  const message = new Api.Message({ id: 1, peerId: peer, date, message: 'test' });
  return { channel, dialog, message };
}

function dialogPage(entries, count) {
  const fields = {
    dialogs: entries.map(entry => entry.dialog),
    messages: entries.flatMap(entry => entry.message ? [entry.message] : []),
    chats: entries.flatMap(entry => entry.channel ? [entry.channel] : []),
    users: entries.flatMap(entry => entry.user ? [entry.user] : []),
  };
  return count === undefined ? new Api.messages.Dialogs(fields) : new Api.messages.DialogsSlice({ count, ...fields });
}

test('real GramJS decodes and adopts a creator forum from dialog bytes', async t => {
  const dialogs = dialogPage([dialogFixture(channelFixture(), 0)]);
  const { sent } = await fixture(t, recordSuccess, { dialogs });
  assert.deepEqual(await create({ ...account, timeouts }), success);
  assert.equal(sent.length, 0);
});

for (const omission of ['none', 'missing entity', 'missing message', 'duplicate peer', 'archive folder', 'changing count']) {
  test(`real GramJS scans two dialog pages with ${omission}`, async t => {
    const batch = Array.from({ length: 101 }, (_, i) => dialogFixture(channelFixture(1000 + i), 200 - i));
    const tail = batch[100];
    batch[0].dialog.pinned = true;
    tail.dialog.folderId = 1;
    if (omission === 'missing entity' || omission === 'changing count') delete tail.channel;
    if (omission === 'missing message') delete tail.message;
    if (omission === 'duplicate peer') Object.assign(tail, batch[0], {
      message: new Api.Message({ id: 1, peerId: batch[0].dialog.peer, date: 100, message: 'test' }),
    });
    if (omission === 'archive folder') {
      batch[0].dialog = new Api.DialogFolder({
        folder: new Api.Folder({ id: 1, title: 'Archive' }), peer: batch[0].dialog.peer, topMessage: 1,
        unreadMutedPeersCount: 0, unreadUnmutedPeersCount: 0, unreadMutedMessagesCount: 0, unreadUnmutedMessagesCount: 0,
      });
    }
    const warn = t.mock.method(console, 'warn', () => {});
    const { sent, dialogRequests } = await fixture(t, recordSuccess, {
      dialogs: request => {
        // The scan of a creation must not depend on a count request.
        if (request.limit === 1) return rpcError(500, 'COUNT_UNAVAILABLE');
        if (!request.excludePinned) return dialogPage(batch.slice(0, 100), 101);
        return dialogPage([tail]);
      },
    });
    // An omission that GramJS hides does not authorize or prevent anything: only the callback decides. An error does stop it.
    if (omission === 'missing message') {
      await assert.rejects(create({ ...account, timeouts }), {
        name: 'TypeError', creationOutcome: 'not_sent',
      });
    } else {
      await assert.doesNotReject(async () => assert.deepEqual(await create({ ...account, timeouts }), success));
    }
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), ['none', 'missing message'].includes(omission) ? []
      : [['[storage] Telegram dialog count does not match the dialogs received.']]);
    assert.deepEqual(dialogRequests.map(frame => frame.request.limit), [100, 100]);
    assert.equal(dialogRequests[1].request.offsetId, 1);
    assert.equal(sent.length, omission === 'missing message' ? 0 : 1);
  });
}

for (const [code, message, Type, exhausted = false] of [
  [400, 'CHANNELS_TOO_MUCH', errors.RPCError], [403, 'CHAT_WRITE_FORBIDDEN', errors.RPCError],
  [420, 'FLOOD_WAIT_0', errors.FloodWaitError], [420, 'FLOOD_WAIT_1', errors.FloodWaitError],
  [420, 'FLOOD_WAIT_120', errors.FloodWaitError], [420, 'FLOOD_TEST_PHONE_WAIT_120', errors.FloodTestPhoneWaitError],
  [420, 'FLOOD_PREMIUM_WAIT_1', errors.FloodWaitError], [420, 'SLOWMODE_WAIT_1', errors.SlowModeWaitError],
  [400, 'EMAIL_UNCONFIRMED_5', errors.EmailUnconfirmedError],
  [401, 'AUTH_KEY_UNREGISTERED', errors.RPCError], [406, 'AUTH_KEY_DUPLICATED', errors.RPCError],
  [406, 'USER_RESTRICTED', errors.RPCError], [500, 'USER_RESTRICTED', errors.RPCError],
  [406, 'USER_RESTRICTED_EXTRA', errors.RPCError],
  [500, 'INTERNAL', errors.RPCError], [500, 'RPC_CALL_FAIL', Error, true],
  [420, 'MSG_WAIT_FAILED', Error, true],
  [303, 'USER_MIGRATE_3', Error, true], [400, 'CONNECTION_NOT_INITED', errors.RPCError],
]) {
  test(`real GramJS writes once on ${message} (RPC ${code})`, async t => {
    const { sent, opened, dcLookups } = await fixture(t, (socket, frame, writes, record) => {
      record();
      if (writes.length === 1) socket.reply(frame, rpcError(code, message));
      else complete(socket, frame);
    });
    const definitive = [400, 403, 420].includes(code) || (code === 406 && message === 'USER_RESTRICTED');
    const outcome = !exhausted && definitive ? 'definitive_rejection' : 'uncertain';
    await assert.rejects(create({
      ...account, timeouts: { ...timeouts, create: exhausted ? 3000 : timeouts.create },
    }), error => {
      // Keep this predicate free of assertions so the original rejection is
      // reported by assert.rejects if native retries change the error.
      return error.creationOutcome === outcome && error.constructor === Type &&
        (exhausted ? error.message === 'Request was unsuccessful 1 time(s)'
          : error.code === code && createRequestSuffix.test(error.message));
    });
    assert.equal(sent.length, 1);
    assert.equal(opened.length, 1);
    assert.deepEqual(dcLookups, message === 'USER_MIGRATE_3' ? [3] : []);
  });
}

test('GramJS local serialization error with a definitive numeric code was not sent', async t => {
  const local = Object.assign(new Error('serialization failed'), { code: 400 });
  t.mock.method(Api.channels.CreateChannel.prototype, 'getBytes', () => { throw local; });
  const { sent, opened } = await fixture(t, recordSuccess);
  await assert.rejects(create({ ...account, timeouts }), error => {
    assert.equal(error, local);
    assert.equal(error.creationOutcome, 'not_sent');
    return true;
  });
  assert.equal(sent.length, 0);
  assert.equal(opened.length, 1);
});

for (const [code, message, Type] of [
  [400, 'CONNECTION_LAYER_INVALID', errors.RPCError],
  [403, 'CHAT_WRITE_FORBIDDEN', errors.RPCError],
  [406, 'USER_RESTRICTED', errors.RPCError],
  [420, 'FLOOD_WAIT_1', errors.FloodWaitError],
]) {
  test(`GramJS does not treat RPC ${code} from a DC lookup as a CreateChannel rejection`, async t => {
    const { sent, dcLookups } = await fixture(t, (socket, frame, _writes, record) => {
      record();
      socket.reply(frame, rpcError(303, 'USER_MIGRATE_3'));
    }, { onLookup: (socket, frame) => socket.reply(frame, rpcError(code, message)) });
    await assert.rejects(create({ ...account, timeouts }), {
      constructor: Type, code, message: / \(caused by help\.GetConfig\)$/, creationOutcome: 'uncertain',
    });
    assert.deepEqual(dcLookups, [3]);
    assert.equal(sent.length, 1);
  });
}

for (const cut of ['before bytes', 'after bytes', 'after response']) {
  test(`no writes after real GramJS loses its connection ${cut}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, writes, record) => {
      if (cut !== 'before bytes') record();
      if (cut === 'after response' || writes.length > 1) complete(socket, frame);
      else if (cut === 'before bytes') throw new Error('socket write failed after it started');
      else void socket.close();
    }, { onTopic: socket => { void socket.close(); } });
    const pending = create({
      ...account, timeouts: { ...timeouts, create: cut === 'after bytes' ? 1500 : timeouts.create },
    });
    if (cut === 'after response') assert.deepEqual(await pending, success);
    else await assert.rejects(pending, {
      code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain',
    });
    if (cut !== 'after bytes') await delay(1200);
    assert.equal(sent.length, cut === 'before bytes' ? 0 : 1);
    assert.equal(opened.length, 1);
  });
}

test('a bad-message notice or RPC reply after the deadline cannot trigger another write', async t => {
  let reply;
  const { sent, opened } = await fixture(t, (socket, frame, _sent, record) => {
    record();
    reply = () => {
      socket.enqueue(frame, badNotice(frame, 48));
      complete(socket, frame);
    };
  });
  await assert.rejects(create({ ...account, timeouts }), {
    code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain',
  });
  assert.equal(opened[0].closed, true);
  reply();
  await delay(1200);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

test('encryption that finishes after the deadline never reaches the socket', async t => {
  const encrypted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { sent, opened } = await fixture(t, recordSuccess, {
    async beforeWrite() {
      encrypted.resolve();
      await release.promise;
    },
  });
  const pending = create({ ...account, timeouts });
  const failure = assert.rejects(pending, { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'not_sent' });
  await Promise.race([encrypted.promise, pending]);
  await failure;
  assert.equal(opened[0].closed, true);
  release.resolve();
  await delay(1200);
  assert.equal(sent.length, 0);
  assert.equal(opened.length, 1);
});

test('GramJS socket loss during the callback leaves creation not sent', async t => {
  const { opened, writes } = await fixture(t, recordSuccess);
  let beforeCreate;
  await assert.rejects(create({
    ...account, timeouts,
    async beforeSend() {
      await opened[0].close();
      beforeCreate = writes.length;
    },
  }), { creationOutcome: 'not_sent' });
  assert.equal(writes.length, beforeCreate);
  assert.equal(opened.length, 1);
});

for (const closeFailure of ['rejection', 'deadline']) {
  test(`GramJS rejects a queued socket write after sealing despite close ${closeFailure}`, async t => {
    t.mock.method(console, 'warn', () => {});
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    t.after(() => { release.resolve(); cleanup.resolve(); });
    let queuedPacket;
    let rejectedWrite;
    const { sent, writes } = await fixture(t, recordSuccess, {
      async beforeWrite(encodePacket) {
        queuedPacket = encodePacket();
        waiting.resolve(writes.length);
        await release.promise;
      },
      onClose(socket) {
        try { socket.write(queuedPacket); } catch (error) { rejectedWrite = error; }
      },
      onDestroy() {
        if (closeFailure === 'rejection') throw new Error('synthetic close failure');
        return cleanup.promise;
      },
    });
    const pending = create({ ...account, timeouts: { ...timeouts, close: 20 } });
    const failure = assert.rejects(pending, {
      code: 'MASTER_DEADLINE_EXCEEDED',
      message: 'Telegram MASTER create deadline exceeded.',
      creationOutcome: 'not_sent',
    });
    const beforeClose = await Promise.race([waiting.promise, pending.catch(() => undefined)]);
    assert.ok(Number.isInteger(beforeClose));
    await failure;
    assert.equal(rejectedWrite?.message, 'Telegram MASTER connection is closed.');
    assert.equal(writes.length, beforeClose);
    release.resolve();
    cleanup.resolve();
    await delay(25);
    assert.equal(sent.length, 0);
  });
}

for (const [name, serviceId] of [['ACK', ackId], ['ping', pingId]]) {
  test(`GramJS keeps the outcome uncertain when only the ${name} reaches the socket after invoke`, async t => {
    const ackWritten = Promise.withResolvers();
    const serviceWritten = Promise.withResolvers();
    const local = new Error('local failure while resolving CreateChannel');
    const { writes, sent, flushAck, queuePing } = await fixture(t, recordSuccess, {
      onWrite(_socket, frames) {
        if (frames.every(frame => frame.id === ackId)) ackWritten.resolve();
        if (frames.every(frame => frame.id === serviceId)) serviceWritten.resolve();
      },
    });
    let beforeCreate;
    t.mock.method(Api.channels.CreateChannel.prototype, 'resolve', async () => {
      if (serviceId === ackId) flushAck();
      else void queuePing();
      await serviceWritten.promise;
      throw local;
    });
    await assert.rejects(create({
      ...account, timeouts,
      async beforeSend() {
        if (serviceId === pingId) {
          flushAck();
          await ackWritten.promise;
        }
        beforeCreate = writes.length;
      },
    }), error => {
      assert.equal(error, local);
      assert.equal(error.creationOutcome, 'uncertain');
      return true;
    });
    assert.deepEqual(writes.slice(beforeCreate), [[serviceId]]);
    assert.equal(sent.length, 0);
  });
}

test('closing real GramJS during creation never writes later', async t => {
  const { sent, entered, opened, close } = await fixture(t, (_socket, _frame, _sent, record) => record());
  const pending = create({ ...account, timeouts });
  const failure = assert.rejects(pending, { code: 'MASTER_DEADLINE_EXCEEDED', creationOutcome: 'uncertain' });
  await Promise.race([entered, pending]);
  await close();
  await failure;
  await delay(1200);
  assert.equal(sent.length, 1);
  assert.equal(opened.length, 1);
});

for (const cause of ['500', 'reconnection']) {
  test(`canary with native GramJS retry enabled writes twice after ${cause}`, async t => {
    const { sent, opened } = await fixture(t, (socket, frame, writes, record) => {
      record();
      if (writes.length > 1) complete(socket, frame);
      else if (cause === '500') socket.reply(frame, rpcError(500, 'RPC_CALL_FAIL'));
      else void socket.close();
    }, { bare: true });
    assert.deepEqual(await create({ ...account, timeouts: { ...timeouts, create: 3000 } }), success);
    assert.equal(sent.length, 2);
    assert.equal(opened.length, cause === '500' ? 1 : 2);
  });
}
