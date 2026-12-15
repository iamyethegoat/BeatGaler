import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { File } from 'node:buffer';
import ts from 'typescript';

// Execute the checked-in implementations, replacing imports/transport only.
// This is deterministic adapter evidence, not a live Telegram permissions probe.
const CHAT = -1007000000001;
const BOT = '2002';
const CAPTION = 'BEATGALER_LIBRARY_INDEX_V1';
const empty = () => ({ schema: 'beatgaler.telegram.library', version: 2, beats: [], trash: [], deleted: [] });

// `only`: keep just these top-level functions (real helpers the Worker imports, e.g. createWakeup from the protocol).
function executableSource(filename, only = null) {
  const source = fs.readFileSync(filename, 'utf8');
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  assert.equal(ast.parseDiagnostics.length, 0);
  const executable = ast.statements.filter(node => !ts.isImportDeclaration(node) && (!only || (ts.isFunctionDeclaration(node) && only.includes(node.name?.text))))
    .map(node => node.getText(ast)).join('\n').replaceAll('import.meta.env', 'VITE_ENV');
  return ts.transpileModule(executable, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}

function harness() {
  const messages = new Map();
  const calls = [];
  const events = [];
  let pinned = 0;
  let nextId = 100;
  const faults = { pin: false, verifyPin: false, read: false, delete: false };
  const add = (id, bytes, author = BOT, text = '') => {
    const data = Buffer.from(bytes);
    const message = { id, senderId: author, text, media: { type: 'document', fileId: `direct:${id}`, fileSize: data.length, mimeType: 'application/octet-stream', messageId: id }, data };
    messages.set(id, message);
    return message;
  };
  const telegram = {
    async getMe() { calls.push(['getMe', BOT]); return { id: BOT, isBot: true }; },
    async getChat(chatId) { assert.equal(chatId, CHAT); calls.push(['getChat', chatId]); return { id: CHAT }; },
    async resolvePeer(chatId) {
      assert.equal(chatId, CHAT);
      return { _: 'inputPeerChannel', channelId: Number(String(CHAT).slice(4)),
        accessHash: { low: 1, high: 0 } };
    },
    async *iterHistory(chatId) {
      assert.equal(chatId, CHAT);
      for (const message of [...messages.values()].reverse()) yield message;
    },
    async getFullChat(chatId) {
      assert.equal(chatId, CHAT); calls.push(['getFullChat', pinned]);
      if (faults.read) throw new Error('socket timeout');
      return { pinnedMsgId: faults.verifyPin && pinned >= 100 ? 0 : pinned };
    },
    async getMessages(chatId, ids) { assert.equal(chatId, CHAT); calls.push(['getMessages', ...ids]); return ids.map(id => messages.get(id) || null); },
    async sendMedia(chatId, document, options) {
      assert.equal(chatId, CHAT);
      const parts = [];
      if (document.file instanceof File) parts.push(Buffer.from(await document.file.arrayBuffer()));
      else {
        const reader = document.file.getReader();
        while (true) { const item = await reader.read(); if (item.done) break; parts.push(Buffer.from(item.value)); }
      }
      const data = Buffer.concat(parts);
      assert.equal(data.length, document.options.fileSize);
      const message = add(nextId++, data, BOT, document.options.caption || '');
      calls.push(['sendMedia', message.id, BOT, data.length]);
      options.progressCallback?.(data.length);
      return message;
    },
    async pinMessage({ chatId, message }) {
      assert.equal(chatId, CHAT); calls.push(['pin', message]);
      if (faults.pin) throw new Error('CHAT_ADMIN_REQUIRED');
      pinned = message;
    },
    async deleteMessagesById(chatId, ids) {
      assert.equal(chatId, CHAT); calls.push(['delete', ...ids]);
      if (faults.delete) throw new Error('MESSAGE_DELETE_FORBIDDEN');
      for (const id of ids) messages.delete(id);
    },
    async downloadAsBuffer(media) { calls.push(['download', media.messageId]); return messages.get(media.messageId).data; },
    async downloadChunk({ location, offset = 0, limit }) {
      calls.push(['chunk', location.messageId, offset, limit]);
      const source = messages.get(location.messageId).data;
      let alignedOffset = offset;
      let alignedLimit = limit;
      if (alignedOffset % 1024 !== 0) alignedOffset = Math.floor(alignedOffset / 1024) * 1024;
      const stripStart = offset - alignedOffset;
      if (stripStart > 0) alignedLimit += 1024 - stripStart;
      if (alignedLimit % 1024 !== 0) alignedLimit = Math.ceil(alignedLimit / 1024) * 1024;
      const stripEnd = alignedLimit - limit - stripStart;
      let result = source.subarray(alignedOffset, alignedOffset + alignedLimit);
      if (stripStart > 0) result = result.subarray(stripStart);
      if (stripEnd > 0) result = result.subarray(0, -stripEnd);
      return result;
    },
    async *downloadAsIterable(media, options = {}) {
      calls.push(['stream', media.messageId, options.offset || 0]);
      const bytes = messages.get(media.messageId).data;
      for (let offset = options.offset || 0; offset < bytes.length; offset += 4096) {
        if (options.abortSignal?.aborted) return;
        yield bytes.subarray(offset, offset + 4096);
      }
    },
  };
  let context;
  context = vm.createContext({
    Buffer, File, process, console, TextEncoder, TextDecoder, Uint8Array,
    ArrayBuffer, AbortController, DOMException, setTimeout, clearTimeout, performance, crypto: webcrypto,
    InputMedia: { document: (file, options) => ({ file, options }) },
    MemoryStorage: class {},
    playTrace() {}, playTraceSpan() {},
    WEB_PLAYBACK_DATA_LANES: 7, WEB_PLAYBACK_FIRST_CHUNK_BYTES: 65536,
    WEB_PLAYBACK_FIRST_CHUNK_KB: 64, STARTUP_PREFIX_BYTES: 65536,
    WEB_DIRECT_MAX_FILE_BYTES: 1900 * 1024 * 1024,
    // Prefetch byte/routing correctness is asserted here; decoding is covered by
    // the separate real mp3PlayablePrefix and Web playback tests.
    measureMp3PlayablePrefix: () => null,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    fetch() { throw new Error('Data-plane bytes must never use Cloud fetch'); },
    postMessage(event) {
      events.push(event);
      if (event.event === 'download-chunk') queueMicrotask(() => vm.runInContext(`acknowledgeStream(${JSON.stringify(event.requestId)})`, context));
    },
    telegram, CHAT, BOT, VITE_ENV: {}, exports: {},
    MtPeerNotFoundError: class MtPeerNotFoundError extends Error {},
  });
  const protocol = 'src/features/cloud/webTransportWorkerProtocol.ts';
  vm.runInContext(executableSource(protocol, ['createWakeup']), context, { filename: protocol });
  const filename = 'src/features/cloud/webTransport.worker.ts';
  vm.runInContext(executableSource(filename), context, { filename });
  const api = vm.runInContext('client=telegram; chatId=CHAT; expectedBotId=BOT; vaultVerified=true; ({upload,stream,prefetch,prefetchBatch,verifyIdentity,verifyReady})', context);
  return { api, calls, events, messages, faults, add, get pinned() { return pinned; }, set pinned(id) { pinned = id; } };
}

test('Web playback prefix reads avoid mtcute precise EOF truncation and stay resumable', async () => {
  const h = harness(); await h.api.verifyIdentity(); await h.api.verifyReady();
  const bytes = Buffer.alloc(4284, 91);
  const single = h.add(60, bytes, BOT, 'short playback');
  const batch = h.add(61, bytes, BOT, 'short warm playback');

  const prefetched = await h.api.prefetch('single-prefix', { messageId: single.id, mimeType: 'audio/mpeg' });
  assert.equal(Buffer.from(prefetched.prefix).length, 4284);
  assert.deepEqual(Buffer.from(prefetched.prefix), bytes);
  const singleCall = h.calls.find(call => call[0] === 'chunk' && call[1] === single.id);
  assert.deepEqual(singleCall, ['chunk', single.id, 0, 8192]);

  const batchResult = await h.api.prefetchBatch('short-batch', {
    inputs: [{ messageId: batch.id, mimeType: 'audio/mpeg' }],
    maxConcurrency: 1,
  });
  assert.equal(batchResult.results.length, 1);
  assert.equal(batchResult.results[0].ok, true);
  assert.deepEqual(Buffer.from(batchResult.results[0].result.prefix), bytes);
  const batchCall = h.calls.find(call => call[0] === 'chunk' && call[1] === batch.id);
  assert.deepEqual(batchCall, ['chunk', batch.id, 0, 8192]);
  const event = h.events.find(item => item.requestId === 'short-batch' && item.event === 'prefetch-chunk');
  assert.equal(event.progress.chunk.byteLength, 4284);
  assert.equal(event.progress.totalBytes, 4284);
});

test('Web MP3/WAV/artwork/PROJECT upload, export/playback streams and warm prefixes stay on Telegram adapter', async () => {
  const h = harness(); await h.api.verifyIdentity(); await h.api.verifyReady();
  for (const [filename, mime, kind] of [['track.mp3', 'audio/mpeg', 'MASTER'], ['track.wav', 'audio/wav', 'WAV'], ['artwork.png', 'image/png', 'ARTWORK'], ['PROJECT.zip', 'application/zip', 'PROJECT']]) {
    const bytes = Buffer.alloc(20000, 77);
    const result = await h.api.upload(`upload-${kind}`, { file: new File([bytes], filename, { type: mime }), filename, kind, beatId: 'beat-A', threadId: 1 });
    const id = result.telegram_message_id;
    assert.equal(h.messages.get(id).senderId, BOT); assert.deepEqual(h.messages.get(id).data, bytes);
    for (const purpose of ['export', 'playback']) {
      const requestId = `${kind}-${purpose}`;
      await h.api.stream(requestId, { messageId: id, mimeType: mime, purpose });
      const downloaded = Buffer.concat(h.events.filter(event => event.requestId === requestId && event.event === 'download-chunk').map(event => Buffer.from(event.chunk)));
      assert.deepEqual(downloaded, bytes);
    }
    const warm = await h.api.prefetch(`warm-${id}`, { messageId: id, mimeType: mime });
    assert.deepEqual(Buffer.from(warm.prefix), bytes);
  }
});
