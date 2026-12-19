'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readCatalogConfig } = require('../../catalog/config');
const { change, archiveCurrentInTx, createHistory } = require('../../catalog/history');
const { expectedVersion, COWORK, HISTORY_PAGE, ERRORS } = require('../../catalog/history-contract');

const historyId = '00000000-0000-4000-8000-000000000001';
const request = { userId: 'owner', era: 'era', epoch: '1', beatId: 'b', historyId, ifMatch: '"8"', idempotencyKey: 'restore' };

test('flags off, permissions and strong preconditions', async () => {
  const catalogConfig = readCatalogConfig({});
  assert.deepEqual([catalogConfig.historyEnabled, catalogConfig.coworkEnabled], [false, false]);
  await assert.rejects(createHistory({ catalogConfig }).restore(request), { status: 404 });
  assert.equal(COWORK.editable.includes('rating'), false);
  assert.deepEqual(HISTORY_PAGE, { default: 20, max: 50 });
  assert.equal(ERRORS.HISTORY_FILE_UNAVAILABLE, 409);
  assert.equal(expectedVersion('"9007199254740993"'), '9007199254740993');
  assert.throws(() => expectedVersion(null), { status: 428 });
  assert.throws(() => expectedVersion('"8"', '9'), { status: 400 });
});

test('batch stores full allowed metadata once per change, ignoring extras, noops and duplicate slots', async () => {
  const doc = { name: 'A', image_crop: null, rating: 2, private: 'internal' };
  const row = { beat_id: 'b', version: '7', legacy_json: JSON.stringify(doc) };
  const changes = [change(row, doc), change(row, { ...doc, name: 'B' }, ['MASTER', 'MASTER'])];
  const calls = [];
  const client = { async query(_, args) { calls.push(args); return { rows: [{ history_id: historyId }] }; } };
  await archiveCurrentInTx(client, { uid: 'owner', gen: 'g', action: 'REPLACE', changes });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ['owner', 'g'], 'invalidate MAIN once for a changed MASTER');
  assert.deepEqual(JSON.parse(calls[0][2]), [{ beat: 'b', version: '7', metadata: { name: 'A', rating: 2, crop: null },
    changed: { fields: ['name'], slots: ['MASTER'] } }]);
  assert.deepEqual(calls[1], ['owner', 'g', [historyId]]);
});

function fake({ intact = true, fail = false, occupied = false } = {}) {
  const events = [];
  const writes = [];
  const reads = [];
  const client = { async query(sql, args) {
    if (sql.startsWith('SELECT request_hash')) return { rows: [] };
    if (sql.startsWith('SELECT catalog_lock_message')) { reads.push('lock'); return { rows: [] }; }
    if (sql.startsWith('SELECT beat_id FROM catalog_beats')) return { rows: occupied ? [{ beat_id: 'other' }] : [] };
    if (sql.startsWith('SELECT b.beat_id')) return { rows: [{ beat_id: 'b', legacy_json: '{"name":"live","rating":1,"sort_order":4}',
      version: '8', metadata_json: '{"name":"prior","rating":3,"sort_order":9}' }] };
    if (sql.startsWith('SELECT slot_key')) reads.push('slots');
    if (sql.startsWith('SELECT slot_key')) return { rows: [
      { slot_key: 'MASTER', old: 'a', target: 'b', intact }, { slot_key: 'ARTWORK', old: 'c', target: null, intact: true },
    ] };
    writes.push({ sql, args });
    if (sql.startsWith('WITH snapshots')) return { rows: [{ history_id: historyId }] };
    if (sql.startsWith('UPDATE catalog_beats')) {
      if (fail) throw Error('write failed');
      return { rows: [{ version: '9' }] };
    }
    return { rows: [] };
  } };
  const libraryTx = { mutate: (uid, headers, apply) => apply({ uid, client, ctx: { generation_id: 'g' },
    publish: async (msg) => { if (msg.events) events.push(...msg.events); return { revision: '42' }; } }) };
  return { events, writes, reads, api: createHistory({ catalogConfig: { historyEnabled: true }, libraryTx }) };
}

test('restore keeps current name on request, preserves order and publishes once', async () => {
  const { api, writes, events, reads } = fake({ occupied: true });
  await assert.rejects(api.restore(request), { code: 'NAME_TAKEN', status: 409 });
  assert.equal(writes.length, 0);
  const result = await api.restore({ ...request, keepCurrentName: true });
  // Los mensajes se bloquean en orden (0092) antes de leer los slots, como archiveEdits.
  assert.deepEqual(reads, ['lock', 'slots']);
  assert.deepEqual(result, { beatId: 'b', version: '9', revision: '42', replay: false,
    changed: { fields: ['rating'], slots: ['ARTWORK', 'MASTER'] } });
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.cause, 'RESTORE');
  const [update] = writes.filter((w) => w.sql.startsWith('UPDATE catalog_beats'));
  assert.deepEqual(JSON.parse(update.args[12]), { name: 'live', rating: 3, sort_order: 4 });
  assert.equal(update.args[11], false);
});

test('conflict and unavailable part fail before writing, failed projection never publishes', async () => {
  const broken = fake({ intact: false });
  await assert.rejects(broken.api.restore({ ...request, ifMatch: '"7"' }), { code: 'VERSION_CONFLICT' });
  await assert.rejects(broken.api.restore(request), { code: 'HISTORY_FILE_UNAVAILABLE' });
  assert.equal(broken.writes.length, 0);
  const failure = fake({ fail: true });
  await assert.rejects(failure.api.restore({ ...request, keepCurrentName: true }), /write failed/);
  assert.deepEqual(failure.events, []);
});

test('downgrade only changes existing limits, history and cowork have no plan quota', async () => {
  const { catalogLimits } = require('../../access-runtime');
  const { PLAN_DEFINITIONS } = require('../../plan-definitions');
  const flags = { BEATGALER_HISTORY_ENABLED: 'true', BEATGALER_COWORK_ENABLED: 'true',
    BEATGALER_SOCIAL_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' };
  const config = readCatalogConfig(flags);
  for (const flag of Object.keys(flags)) assert.equal(readCatalogConfig({ ...flags, [flag]: 'false' }).coworkEnabled, false);
  const known = new Set(['max_beats', 'youtube_uploads_per_day', 'youtube_uploads_per_month', 'max_quick_packs', 'max_quick_pack_beats']);
  const limits = [];
  for (const plan of ['highest_paid', 'paid_entry', 'free']) {
    const quotas = new Proxy(PLAN_DEFINITIONS[plan].quotas, { get(target, field) {
      assert.ok(known.has(field), field);
      return target[field];
    } });
    limits.push(catalogLimits({ quotas }).maxBeats);
    assert.deepEqual([config.historyEnabled, config.coworkEnabled], [true, true]);
    const { api } = fake();
    assert.equal((await api.restore({ ...request, keepCurrentName: true })).version, '9');
  }
  assert.deepEqual(limits, [5000, 100, 20]);
});

const { createHistoryMedia } = require('../../catalog/history-media');
const { createCursorSigner } = require('../../catalog/cursor');

test('private history validates complete multipart ciphertext, owner key and scoped pagination', async () => {
  const part = { size_bytes:'20', plain_size:'4', object_id:'obj', object_status:'PRESENT',
    document_id:'33', chat_id:'-1', message_id:'7' };
  const parts = [{ ...part, part_index:0 }, { ...part, part_index:1, message_id:'8' }];
  const file = { file_id:'f', beat_id:'b', beat_state:'ACTIVE', slot_key:'MASTER', status:'RETIRED', size_bytes:'40' };
  const key = { state:'ACTIVE', key_id:'key' };
  const archived = { history_id:historyId, beat_version:'7', archived_at:new Date(), actor:null, changed_json:'{"fields":[],"slots":[]}' };
  const client = { query: async sql => {
    if (sql.includes('FROM catalog_beats')) return { rows:[{ version:'8' }] };
    if (sql.includes('FROM catalog_edit_audit')) return { rows:[{ actor:'guest' }] };
    if (sql.includes('FROM catalog_beat_history')) return { rows:[archived, { ...archived, beat_version:'6' }] };
    if (sql.includes('FROM catalog_history_files')) return { rows:[file] };
    if (sql.includes('FROM catalog_file_parts')) return { rows:parts };
    if (sql.includes('FROM catalog_file_keys')) return { rows:[key] };
    throw Error(sql);
  } };
  const raw = Buffer.alloc(32, 42);
  const libraryTx = { read:(uid, fn) => fn({ uid, client, ctx:{ active_generation_id:'g', authority_epoch:'1' } }) };
  const cursorSigner = createCursorSigner({ keys:[{ kid:'k', secret:Buffer.alloc(32, 1) }] });
  const api = createHistoryMedia({ media: require('../../catalog/media'), libraryTx, catalogConfig:{ historyEnabled:true }, cursorSigner,
    fileKeys:{ unwrapKeyRow:() => raw } });
  const input = { ...request, slotKey:'MASTER' };
  await assert.rejects(createHistoryMedia({}).issueHistoryAccess(input), { status:404 });
  const first = await api.listHistory({ ...request, limit:1 });
  assert.equal(first.items.length, 1);
  assert.equal(first.currentActor, 'guest', 'who made the version shown as Current');
  await assert.rejects(api.listHistory({ ...request, userId:'other', cursor:first.next }), { status:400 });
  const dto = await api.issueHistoryAccess(input);
  assert.equal(dto.encryption.parts.length, 2);
  assert.equal(dto.plainSize, 8);
  assert.deepEqual(raw, Buffer.alloc(32));
  const denied = () => assert.rejects(api.issueHistoryAccess(input), { code:'HISTORY_FILE_UNAVAILABLE' });
  key.state='DESTROYED'; await denied(); key.state='ACTIVE';
  parts[1].document_id=null; await denied(); parts[1].document_id='33';
  parts[1].part_index=2; await denied(); parts.pop(); await denied();
});
