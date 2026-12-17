'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSavedCopies } = require('../catalog/saved-copies');
const media = require('../catalog/media');

test('copies only consult the existing copy after a usable PROFILE download', async (t) => {
  const ownerId = 'author';
  const beat = { ownerId, state: 'ACTIVE', profileVisible: true, downloadable: false };
  const door = { ownerId, doorId: 'profile', kind: 'PROFILE', mode: 'OPEN', rights: 'LISTEN_DOWNLOAD',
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
  beat.downloadable = true;
  beat.profileVisible = false;
  await assert.rejects(save(), { code: 'NOT_FOUND' });
  assert.equal(rewrapForHolder.mock.callCount(), 0);
  beat.profileVisible = true;
  await assert.rejects(save(), { code: 'ALREADY_SAVED', detail: { beatId: 'existing' } });
  assert.equal(rewrapForHolder.mock.callCount(), 1);
});
