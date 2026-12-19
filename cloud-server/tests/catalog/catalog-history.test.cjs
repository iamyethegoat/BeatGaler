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
  return { events, writes, reads, client, api: createHistory({ catalogConfig: { historyEnabled: true }, libraryTx }) };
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

// Decisión del propietario (2026-12-19): el colaborador también restaura. El mismo restoreInTx, salvo la puntuación del dueño
// (DELEGATED_KEEPS), con el colaborador como actor de la auditoría.
test('delegated restore: the whole state but the owner rating, with the collaborator as the audited actor', async () => {
  const { restoreInTx, DELEGATED_KEEPS } = require('../../catalog/history');
  assert.deepEqual(DELEGATED_KEEPS, ['rating']);
  const { client, writes, events } = fake();
  const tx = { client, uid: 'owner', ctx: { generation_id: 'g', revision: '41' }, publish: async (msg) => { if (msg.events) events.push(...msg.events); return { revision: '42' }; } };
  const result = await restoreInTx(tx, { beatId: 'b', historyId, version: '8', keepCurrentName: false, actor: 'guest', delegated: true });
  assert.deepEqual(result.changed, { fields: ['name'], slots: ['ARTWORK', 'MASTER'] }, 'the rating is not part of it');
  const [update] = writes.filter((w) => w.sql.startsWith('UPDATE catalog_beats'));
  assert.deepEqual(JSON.parse(update.args[12]), { name: 'prior', rating: 1, sort_order: 4 }, 'name restored, owner rating and the rest kept');
  const [archive] = writes.filter((w) => w.sql.startsWith('WITH snapshots'));
  assert.deepEqual([archive.args[0], archive.args[3], archive.args[4], archive.args[6]], ['owner', 'RESTORE', 'guest', historyId], 'audited as the collaborator');
  assert.equal(events[0].payload.cause, 'RESTORE');
  // The owner's own restore (no actor) still restores the rating and audits the owner.
  const own = fake();
  await restoreInTx({ ...tx, client: own.client }, { beatId: 'b', historyId, version: '8', keepCurrentName: false });
  assert.deepEqual(JSON.parse(own.writes.find((w) => w.sql.startsWith('UPDATE catalog_beats')).args[12]), { name: 'prior', rating: 3, sort_order: 4 });
  assert.equal(own.writes.find((w) => w.sql.startsWith('WITH snapshots')).args[4], 'owner');
});

test('collaborator restore: flags off 404 before anything, inputs validated before any SQL', async () => {
  const { createCoworkEdits } = require('../../catalog/cowork-edits');
  const pool = { query: async () => assert.fail('no SQL') };
  const libraryTx = { mutate: async () => assert.fail('no transaction') };
  const valid = { userId: 'guest', era: 'era', epoch: '1', idempotencyKey: 'k', grantId: '00000000-0000-4000-8000-0000000000a1', grantVersion: '2', beatId: 'b', historyId, ifMatch: '"8"' };
  for (const catalogConfig of [{}, { historyEnabled: true }, { coworkEnabled: true }]) {
    await assert.rejects(createCoworkEdits({ pool, libraryTx, catalogConfig }).restoreVersion(valid), { status: 404 });
  }
  const edits = createCoworkEdits({ pool, libraryTx, catalogConfig: { historyEnabled: true, coworkEnabled: true } });
  for (const [change, reason] of [[{ historyId: 'nope' }, 'HISTORY_ID'], [{ beatId: '' }, 'BEAT_ID'], [{ grantVersion: '0' }, 'GRANT_VERSION'],
    [{ keepCurrentName: false }, 'RESTORE'], [{ ifMatch: 'W/"8"' }, 'IF_MATCH_MISMATCH'], [{ idempotencyKey: '' }, 'IDEMPOTENCY_KEY'], [{ actorId: 'owner' }, 'COWORK_RESTORE']]) {
    await assert.rejects(edits.restoreVersion({ ...valid, ...change }), (e) => e.status === 400 && e.detail.reason === reason, reason);
  }
  await assert.rejects(edits.restoreVersion({ ...valid, ifMatch: null }), { status: 428 });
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

// Decisión del propietario (2026-12-19): el colaborador ve el historial (sin restaurar) por su permiso. El dueño sale del permiso, nunca de la
// petición; el alcance es el de cowork-access.scopeSql; cualquier negativa es el mismo 404 de Cowork; el cursor es suyo y de ese permiso.
test('guest history: owner from the grant, grant scope in the owner snapshot, the same 404, its own cursor', async () => {
  const G = '00000000-0000-4000-8000-0000000000a1';
  const ON = { historyEnabled: true, coworkEnabled: true };
  const statements = [];
  let inScope = true;
  const archived = { history_id: historyId, beat_version: '7', archived_at: new Date(), actor: 'owner', changed_json: '{"fields":["name"],"slots":[]}' };
  const client = { query: async (sql, params) => {
    statements.push([sql, params]);
    if (sql.includes('FROM catalog_cowork c') && sql.includes('b.beat_id=$4')) return { rows: inScope ? [{}] : [], rowCount: inScope ? 1 : 0 };
    if (sql.includes('FROM catalog_beats')) return { rows: [{ version: '8' }] };
    if (sql.includes('FROM catalog_edit_audit')) return { rows: [{ actor: 'guest' }] };
    if (sql.includes('FROM catalog_beat_history')) return { rows: [archived, { ...archived, beat_version: '6' }] };
    throw Error(sql);
  } };
  const opened = [];
  const libraryTx = { read: (uid, fn) => { opened.push(uid); return fn({ uid, client, ctx: { active_generation_id: 'g', authority_era: 'e', authority_epoch: '1' } }); } };
  const grantRows = [];
  const pool = { query: async (sql, params) => { grantRows.push([sql, params]); return { rows: params[0] === G && params[1] === 'guest' ? [{ user_id: 'owner' }] : [] }; } };
  let plan = {};
  const cursorSigner = createCursorSigner({ keys: [{ kid: 'k', secret: Buffer.alloc(32, 1) }] });
  const api = createHistoryMedia({ media: require('../../catalog/media'), libraryTx, catalogConfig: ON, cursorSigner, fileKeys: null,
    guest: { pool, resolveAccess: async () => plan } });
  const input = { userId: 'guest', grantId: G, beatId: 'b', epoch: null };

  const page = await api.listHistory({ ...input, limit: 1 });
  assert.deepEqual([page.currentVersion, page.items.length, opened], ['8', 1, ['owner']], 'read in the OWNER snapshot');
  assert.match(grantRows[0][0], /FROM catalog_cowork WHERE grant_id=\$1 AND\s+guest_id=\$2/);
  const scope = statements.find(([sql]) => sql.includes('FROM catalog_cowork c'));
  assert.deepEqual(scope[1], ['owner', 'guest', G, 'b'], 'the grant scope: owner, collaborator, grant, beat');
  for (const fact of [/d\.kind='COWORK'/, /social_friendships/, /social_blocks/, /b\.state='ACTIVE'/, /catalog_beat_sharing/]) assert.match(scope[0], fact);
  // The cursor is the collaborator's and that grant's: the owner's own list can't take it (and the other way round).
  const owner = createHistoryMedia({ media: require('../../catalog/media'), libraryTx, catalogConfig: ON, cursorSigner });
  await assert.rejects(owner.listHistory({ userId: 'owner', beatId: 'b', cursor: page.next, limit: 1 }), { status: 400 });
  // Every refusal is the same 404: another person's grant, no plan, out of scope, a flag off.
  const same = { status: 404, code: 'NOT_FOUND', message: 'NOT_FOUND: cowork is not accessible' };
  await assert.rejects(api.listHistory({ ...input, userId: 'other' }), same);
  plan = null; await assert.rejects(api.getHistory({ ...input, historyId }), same); plan = {};
  inScope = false; await assert.rejects(api.listHistory(input), same); inScope = true;
  await assert.rejects(createHistoryMedia({ libraryTx, catalogConfig: { historyEnabled: true }, guest: { pool, resolveAccess: async () => ({}) } }).listHistory(input), same);
  await assert.rejects(api.listHistory({ ...input, grantId: 'not-a-grant' }), same);
  // No restore here: the guest variant has none.
  assert.equal('restore' in api, false);
});

const { createCoworkRatings, myRatingSql } = require('../../catalog/cowork-ratings');
test('personal stars: grant-scoped, absolute (idempotent), 0 clears, never the beat; any refusal is the same 404', async () => {
  const G = '00000000-0000-4000-8000-0000000000a1';
  const ON = { historyEnabled: true, coworkEnabled: true };
  assert.equal(createCoworkRatings({ catalogConfig: { historyEnabled: true } }), null, 'without Cowork there is no service');
  const writes = [];
  let active = true; let inScope = true;
  const client = { query: async (sql, params) => {
    if (/FROM catalog_cowork WHERE grant_id = \$1/.test(sql)) { assert.match(sql, /FOR SHARE/); return { rowCount: active ? 1 : 0, rows: active ? [{}] : [] }; }
    if (sql.includes('FROM catalog_cowork c')) return { rows: inScope ? [{ generation_id: 'g' }] : [] };
    writes.push([sql, params]); return { rowCount: 1, rows: [] };
  } };
  const opened = [];
  const libraryTx = { deriveWrite: (uid, fn) => { opened.push(uid); return fn({ uid, client, ctx: { active_generation_id: 'g' } }); } };
  const pool = { query: async (_sql, params) => ({ rows: params[1] === 'guest' ? [{ user_id: 'owner' }] : [] }) };
  const ratings = createCoworkRatings({ pool, libraryTx, catalogConfig: ON, resolveAccess: async () => ({}) });
  const input = { userId: 'guest', grantId: G, beatId: 'b', rating: 4 };
  assert.deepEqual(await ratings.rateBeat(input), { beatId: 'b', ownerId: 'owner', rating: 4 });
  assert.deepEqual(await ratings.rateBeat(input), { beatId: 'b', ownerId: 'owner', rating: 4 }, 'repeating it is the same');
  assert.deepEqual(opened, ['owner', 'owner'], 'a short transaction in the owner library');
  assert.match(writes[0][0], /^INSERT INTO catalog_personal_ratings/);
  assert.deepEqual(writes[0][1], ['guest', 'owner', 'g', 'b', G, 4]);
  for (const [sql] of writes) assert.equal(/catalog_beats|catalog_edit_audit|catalog_beat_history|catalog_events/.test(sql), false, 'never the beat, its history or audit');
  await ratings.rateBeat({ ...input, rating: 0 });
  assert.match(writes.at(-1)[0], /^DELETE FROM catalog_personal_ratings WHERE viewer_id = \$1 AND owner_id = \$2/);
  for (const bad of [{ rating: 6.5 }, { rating: -1 }, { rating: 256 }, { rating: '3' }, { beatId: '' }, { ownerId: 'x' }]) {
    await assert.rejects(ratings.rateBeat({ ...input, ...bad }), { status: 400 }, JSON.stringify(bad));
  }
  const same = { status: 404, code: 'NOT_FOUND' };
  await assert.rejects(ratings.rateBeat({ ...input, userId: 'other' }), same);
  active = false; await assert.rejects(ratings.rateBeat(input), same); active = true;
  inScope = false; await assert.rejects(ratings.rateBeat(input), same); inScope = true;
  await assert.rejects(createCoworkRatings({ pool, libraryTx, catalogConfig: ON, resolveAccess: async () => null }).rateBeat(input), same);
  // What the reads join: only the viewer's own row, keyed by the beat's owner.
  assert.match(myRatingSql('$2'), /pr\.viewer_id = \$2\s+AND pr\.owner_id = b\.user_id AND pr\.generation_id = b\.generation_id AND pr\.beat_id = b\.beat_id/);
});
