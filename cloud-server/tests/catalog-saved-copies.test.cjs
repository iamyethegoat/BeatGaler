'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSavedCopies } = require('../catalog/saved-copies');
const media = require('../catalog/media');

test('copies only consult the existing copy after a usable PROFILE door', async (t) => {
  const ownerId = 'author';
  const beat = { ownerId, state: 'ACTIVE', profileVisible: false };
  const door = { ownerId, doorId: 'profile', kind: 'PROFILE', mode: 'OPEN',
    state: 'ACTIVE', startsAt: null, expiresAt: null };
  const client = {
    release() {},
    async query(sql) {
      if (sql.includes('FROM catalog_libraries')) return { rows: [{ authority: 'POSTGRES', active_generation_id: 'g' }] };
      if (sql.includes('FROM catalog_beats')) return { rows: [{ version: '1', legacy_json: '{}' }] };
      if (sql.startsWith('SELECT slot_key')) return { rows: [{ slot_key: 'MASTER' }] };
      if (sql.includes('FROM catalog_beat_copies')) return { rows: [{ beat_id: 'existing' }] };
      return { rows: [] };
    },
  };
  t.mock.method(media, 'loadAccessRow', async () => ({ fileId: 'f', slotKey: 'MASTER', key: { keyId: 'k' } }));
  const rewrapForHolder = t.mock.fn(() => ({}));
  const copies = createSavedCopies({
    pool: { connect: async () => client },
    authority: { availability: async () => {}, requireLibraryForMutation: async () => ({ generation_id: 'g', migration_state: 'IDLE' }) },
    fileKeys: { rewrapForHolder }, resolveAccess: async () => ({ maxBeats: 10 }),
    doorStore: { loadFacts: async () => ({ beat, doors: [door] }) }, inbox: { notify: async () => {} },
  });
  const save = () => copies.saveCopy({ userId: 'visitor', ownerId, beatId: 'b', idempotencyKey: 'request' });
  await assert.rejects(save(), { code: 'NOT_FOUND' });
  beat.profileVisible = true;
  beat.profileVisible = false;
  await assert.rejects(save(), { code: 'NOT_FOUND' });
  assert.equal(rewrapForHolder.mock.callCount(), 0);
  beat.profileVisible = true;
  await assert.rejects(save(), { code: 'ALREADY_SAVED', detail: { beatId: 'existing' } });
  assert.equal(rewrapForHolder.mock.callCount(), 1);
});

test('a visitor copy holds the MP3 and its cover; stems and project only through a purchase or a collaboration', async (t) => {
  const ownerId = 'author';
  const beat = { ownerId, state: 'ACTIVE', profileVisible: true };
  const SLOTS = ['ARTWORK', 'FILES:0', 'MASTER', 'PROJECT'];
  let doors = [];
  const client = {
    release() {},
    async query(sql) {
      if (sql.includes('FROM catalog_libraries')) return { rows: [{ authority: 'POSTGRES', active_generation_id: 'g' }] };
      if (sql.includes('FROM catalog_beats')) return { rows: [{ version: '1', legacy_json: '{}' }] };
      if (sql.startsWith('SELECT slot_key')) return { rows: SLOTS.map((slot_key) => ({ slot_key })) };
      if (sql.includes('FROM catalog_beat_copies')) return { rows: [{ beat_id: 'existing' }] };
      return { rows: [] };
    },
  };
  // A stem that could not be served does not stop a copy that does not take it.
  t.mock.method(media, 'loadAccessRow', async (_c, { slotKey }) => ({ fileId: `f-${slotKey}`, slotKey, key: { keyId: `k-${slotKey}` },
    problem: slotKey === 'FILES:0' ? { code: 'ACCESS_DENIED', reason: 'FILE_NOT_VERIFIED' } : null }));
  const copied = [];
  const copies = createSavedCopies({
    pool: { connect: async () => client },
    authority: { availability: async () => {}, requireLibraryForMutation: async () => ({ generation_id: 'g', migration_state: 'IDLE' }) },
    fileKeys: { rewrapForHolder: ({ key }) => { copied.push(key.keyId.slice(2)); return {}; } }, resolveAccess: async () => ({ maxBeats: 10 }),
    doorStore: { loadFacts: async () => ({ beat, doors }) }, inbox: { notify: async () => {} },
    catalogConfig: { historyEnabled: true, coworkEnabled: true },
  });
  const save = async (list, over = {}) => {
    doors = list;
    copied.length = 0;
    await assert.rejects(copies.saveCopy({ userId: 'visitor', ownerId, beatId: 'b', idempotencyKey: 'request', ...over }), { code: 'ALREADY_SAVED' });
    return [...copied].sort();
  };
  const base = { ownerId, state: 'ACTIVE', startsAt: null, expiresAt: null, coversBeat: true, memberMatch: true, friendMatch: true, tokenMatch: true };
  assert.deepEqual(await save([{ ...base, doorId: 'd-p', kind: 'PROFILE', mode: 'OPEN' }]), ['ARTWORK', 'MASTER']);
  assert.deepEqual(await save([{ ...base, doorId: 'd-i', kind: 'INBOX', mode: 'RESTRICTED' }]), ['ARTWORK', 'MASTER']);
  // Through a purchase every file goes, so the stem that cannot be served now stops the copy (404, nothing rewrapped).
  doors = [{ ...base, doorId: 'd-b', kind: 'PURCHASE', mode: 'RESTRICTED' }];
  copied.length = 0;
  await assert.rejects(copies.saveCopy({ userId: 'visitor', ownerId, beatId: 'b', idempotencyKey: 'request' }), { code: 'NOT_FOUND' });
  assert.deepEqual(copied, []);
  t.mock.method(media, 'loadAccessRow', async (_c, { slotKey }) => ({ fileId: `f-${slotKey}`, slotKey, generationId: 'g', key: { keyId: `k-${slotKey}` }, problem: null }));
  assert.deepEqual(await save([{ ...base, doorId: 'd-b', kind: 'PURCHASE', mode: 'RESTRICTED' }]), SLOTS);
  // A collaboration (Ola 6) opens every file of the current beat, only through its grant; without it a COWORK door is no door.
  const cowork = { ...base, doorId: 'd-c', kind: 'COWORK', mode: 'RESTRICTED', grantId: 'grant-1', generationId: 'g' };
  doors = [cowork];
  await assert.rejects(copies.saveCopy({ userId: 'visitor', ownerId, beatId: 'b', idempotencyKey: 'request' }), { code: 'NOT_FOUND' });
  assert.deepEqual(await save([cowork], { grantId: 'grant-1' }), SLOTS);
  assert.deepEqual(await save([{ ...base, doorId: 'd-l', kind: 'LINK', mode: 'OPEN' }]), ['ARTWORK', 'MASTER']);
});
