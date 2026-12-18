'use strict';
// Ola 4 · S3 (compartir y puertas) contra PostgreSQL real aislado (`node scripts/catalog-check.cjs T06`). Cada test crea su DB efímera; beats
// escritos por SQL con la proyección JS (catalog-ola4-lab), sin archivos ni Telegram. El acceso con archivos y claves está en
// catalog-doors.integration.cjs.
//  - PATCH y BULK_PATCH con sharing: published_at del trigger, versión y revisión, evento, perfil al primer PUBLIC, sin efecto → nada.
//  - La carpeta manda (409 FOLDER_CONTROLS_VISIBILITY; en lote, NOT_EXECUTED); papelera → fuera de la carpeta y PRIVATE.
//  - loadFactsMany ≡ N × loadFacts sobre estados al azar (privado, público, papelera, carpetas, retiradas, perfil, puertas, token, miembros).
//  - Las órdenes de puertas publican SHARING_CHANGED en el feed sin subir la revisión (la selección de un Quick Pack sigue viva).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const lab = require('../helpers/catalog-ola4-lab.cjs');
const commands = require('../../catalog/commands.js');
const queries = require('../../catalog/queries.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createFolders } = require('../../catalog/folders.js');
const { createDoorStore, insertDoorInTx, FACTS_MANY_MAX } = require('../../catalog/door-store.js');
const { decideAccess } = require('../../catalog/doors.js');

const { withDb, auth, nativeLibrary, seedBeats, hdr, rejects, sharingOf, revisionOf, lastEvent, KEYS, sha, uuid } = lab;
const cmdOf = (pool) => commands.createCatalogCommands({ pool, authority: auth(pool) });
const foldersOf = (pool) => createFolders({ libraryTx: createLibraryTx({ pool, authority: auth(pool), variant: 'folders' }) });
const beatVersion = async (pool, lib, beatId) => (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0].v;
const profileRow = async (pool, lib) => (await pool.query('SELECT profile_id, handle, profile_door_id FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).rows[0] || null;
const hold = (pool, lib, kind, id) => pool.query('INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id) VALUES ($1, $2, $3, $4)', [`mh-${uuid()}`, lib.userId, kind, id]);

test('S3 PATCH sharing: PUBLIC fija published_at y sube versión y revisión, crea el perfil una vez; sin efecto no sube nada; PRIVATE lo borra', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const cmd = cmdOf(pool);
  const [b0, b1] = await seedBeats(pool, lib, 2);
  const patch = async (beatId, body) => cmd.patchBeat({ ...hdr(lib), beatId, expectedVersion: await beatVersion(pool, lib, beatId), ...body });

  const r0 = await revisionOf(pool, lib);
  const pub = await patch(b0, { sharing: { privacy: 'PUBLIC' } });
  assert.equal(pub.noop, false);
  assert.equal(pub.beat.version, '2', 'sharing alone bumps the beat version');
  assert.equal(pub.beat.sharing.privacy, 'PUBLIC');
  assert.ok(pub.beat.sharing.publishedAt);
  assert.equal(pub.revision, String(Number(r0) + 1));
  const p = await profileRow(pool, lib);
  assert.ok(p, 'the first PUBLIC creates the profile');
  assert.deepEqual(pub.profile, { handle: p.handle, created: true });
  const door = (await pool.query('SELECT kind, mode, rights, state FROM access_doors WHERE owner_user_id = $1 AND door_id = $2', [lib.userId, p.profile_door_id])).rows[0];
  assert.deepEqual(door, { kind: 'PROFILE', mode: 'OPEN', rights: 'LISTEN_DOWNLOAD', state: 'ACTIVE' });
  const ev = await lastEvent(pool, lib);
  assert.deepEqual([ev.kind, JSON.parse(ev.payload_json)], ['BEAT_PATCHED', { fields: [], sharing: true }]);

  // otro beat público: el perfil ya existe (no se crea otro ni se devuelve)
  const pub1 = await patch(b1, { sharing: { privacy: 'PUBLIC', downloadable: true } });
  assert.equal(pub1.beat.sharing.downloadable, true);
  assert.equal((await patch(b1, { sharing: { downloadable: true } })).noop, true);
  assert.equal((await patch(b1, { sharing: { privacy: 'PRIVATE' } })).beat.sharing.downloadable, true);
  assert.equal('profile' in pub1, false);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM access_doors WHERE owner_user_id = $1', [lib.userId])).rows[0].n, 1);

  // sin efecto: ni versión ni revisión ni evento
  const r1 = await revisionOf(pool, lib);
  const same = await patch(b0, { sharing: { privacy: 'PUBLIC' } });
  assert.deepEqual([same.noop, same.beat.version, await revisionOf(pool, lib)], [true, '2', r1]);
  assert.equal(same.beat.sharing.publishedAt, pub.beat.sharing.publishedAt);

  // con patch y sharing: una sola versión más; replay idempotente
  const body = { patch: { rating: 3 }, sharing: { privacy: 'PRIVATE' }, idempotencyKey: 'k-both' };
  const both = await patch(b0, body);
  assert.deepEqual([both.beat.version, both.beat.rating, both.beat.sharing], ['3', 3, { privacy: 'PRIVATE', downloadable: false, publishedAt: null }]);
  assert.equal(JSON.parse((await lastEvent(pool, lib)).payload_json).sharing, true);
  const again = await cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: '2', ...body });
  assert.deepEqual([again.replay, again.beat.version], [true, '3']);
  assert.equal((await sharingOf(pool, lib, b0)).published_at, null);

  // otra vez PUBLIC: fecha nueva (sube arriba de la galería pública)
  const re = await patch(b0, { sharing: { privacy: 'PUBLIC' } });
  assert.ok(Date.parse(re.beat.sharing.publishedAt) >= Date.parse(pub.beat.sharing.publishedAt));
  // entradas inválidas antes de abrir la transacción
  for (const bad of [{ privacy: 'FRIENDS' }, { privacy: 'PUBLIC', downloadable: 1 }, { downloadable: null }, {}, { extra: true }, 'PUBLIC', []]) {
    await rejects(cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: '1', sharing: bad }), 'INPUT_INVALID', 400);
  }
  await rejects(cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: '1' }), 'INPUT_INVALID', 400); // ni patch ni sharing
}));

test('S3 la carpeta manda: cambiar la privacidad de un beat en carpeta → 409 FOLDER_CONTROLS_VISIBILITY; la papelera lo saca y lo deja PRIVATE', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const cmd = cmdOf(pool); const folders = foldersOf(pool);
  const [b0, b1, b2] = await seedBeats(pool, lib, 3);
  const f = (await folders.create({ ...hdr(lib), name: 'Live', beatIds: [b0, b1] })).folder;
  const pub = (await folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' })).folder;
  await rejects(cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: await beatVersion(pool, lib, b0), sharing: { privacy: 'PRIVATE' } }), 'FOLDER_CONTROLS_VISIBILITY', 409);
  assert.equal((await sharingOf(pool, lib, b0)).privacy, 'PUBLIC', 'nothing written');
  const same = await cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: await beatVersion(pool, lib, b0), sharing: { privacy: 'PUBLIC' } });
  assert.equal(same.noop, true, 'asking for the folder visibility is a no-op');

  for (const downloadable of [true, false]) {
    const changed = await cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: await beatVersion(pool, lib, b0), sharing: { downloadable } });
    assert.equal(changed.beat.sharing.privacy, 'PUBLIC');
    assert.equal((await pool.query('SELECT downloadable FROM catalog_beat_sharing WHERE owner_user_id=$1 AND beat_id=$2', [lib.userId, b0])).rows[0].downloadable, downloadable);
  }

  // papelera (uno y en lote): sale de la carpeta y pasa a PRIVATE; restaurar no lo vuelve a publicar
  await cmd.trashBeats({ ...hdr(lib), items: [{ beatId: b0, expectedVersion: await beatVersion(pool, lib, b0) }] });
  const t0 = await sharingOf(pool, lib, b0);
  assert.deepEqual([t0.privacy, t0.folder_id, t0.published_at], ['PRIVATE', null, null]);
  await cmd.restoreBeats({ ...hdr(lib), items: [{ beatId: b0, expectedVersion: await beatVersion(pool, lib, b0) }] });
  assert.deepEqual(await sharingOf(pool, lib, b0).then((s) => [s.privacy, s.folder_id]), ['PRIVATE', null]);
  // un beat suelto y público también pasa a PRIVATE en la papelera
  await cmd.patchBeat({ ...hdr(lib), beatId: b2, expectedVersion: await beatVersion(pool, lib, b2), sharing: { privacy: 'PUBLIC' } });
  await cmd.trashBeats({ ...hdr(lib), items: [{ beatId: b2, expectedVersion: await beatVersion(pool, lib, b2) }] });
  assert.equal((await sharingOf(pool, lib, b2)).privacy, 'PRIVATE');
  assert.equal((await folders.list({ userId: lib.userId })).items.find((x) => x.folderId === pub.folderId).beatCount, 1);
}));

test('S3 BULK_PATCH con sharing sobre 120 beats en lotes de 50; los de una carpeta con otra visibilidad quedan NOT_EXECUTED', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const cmd = cmdOf(pool); const folders = foldersOf(pool);
  const q = queries.createCatalogQueries({ pool, authority: auth(pool), cursorKeys: KEYS });
  const beats = await seedBeats(pool, lib, 120);
  await folders.create({ ...hdr(lib), name: 'Kept', beatIds: [beats[7], beats[8]] }); // privada
  const set = await q.createQuerySet({ userId: lib.userId, query: {}, consumer: { id: 'tab', kind: 'SELECTION' } });
  while ((await q.stepQuerySet({ userId: lib.userId, setId: set.setId, batch: 240 })).status === 'BUILDING');
  const sel = await cmd.createSelection({ ...hdr(lib), setId: set.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab' });
  await rejects(cmd.createOperation({ ...hdr(lib), kind: 'BULK_TRASH', selectionId: sel.selectionId, selectionVersion: '0', sharing: { privacy: 'PUBLIC' } }), 'INPUT_INVALID', 400);
  const op = await cmd.createOperation({ ...hdr(lib), kind: 'BULK_PATCH', selectionId: sel.selectionId, selectionVersion: '0', sharing: { privacy: 'PUBLIC' } });
  assert.equal(op.progress.total, 120);
  const steps = [];
  let s;
  do { s = await cmd.stepOperation({ userId: lib.userId, era: lib.era, epoch: lib.epoch, operationId: op.operationId }); steps.push(s.advanced); } while (['QUEUED', 'RUNNING'].includes(s.status));
  assert.deepEqual(steps.filter((n) => n > 0), [50, 50, 20]);
  assert.deepEqual([s.status, s.progress.confirmed, s.progress.notExecuted], ['PARTIAL', 118, 2]);
  const rows = (await pool.query("SELECT privacy, count(*)::int AS n FROM catalog_beat_sharing WHERE owner_user_id = $1 GROUP BY privacy ORDER BY privacy", [lib.userId])).rows;
  assert.deepEqual(rows, [{ privacy: 'PRIVATE', n: 2 }, { privacy: 'PUBLIC', n: 118 }]);
  const detail = (await pool.query("SELECT beat_id, detail FROM catalog_operation_batch_items WHERE user_id = $1 AND operation_id = $2 AND result = 'NOT_EXECUTED' ORDER BY beat_id", [lib.userId, op.operationId])).rows;
  assert.deepEqual(detail, [{ beat_id: beats[7], detail: 'FOLDER_CONTROLS_VISIBILITY' }, { beat_id: beats[8], detail: 'FOLDER_CONTROLS_VISIBILITY' }]);
  assert.equal(await beatVersion(pool, lib, beats[0]), '2', 'sharing alone bumps each beat version');
  assert.ok(await profileRow(pool, lib), 'the first PUBLIC of the batch creates the profile');
  const ev = (await pool.query("SELECT payload_json FROM catalog_events WHERE user_id = $1 AND kind = 'BEAT_PATCHED' AND beat_id = $2", [lib.userId, beats[0]])).rows[0];
  assert.deepEqual(JSON.parse(ev.payload_json), { sharing: true });
}));

test('S3 loadFactsMany ≡ N × loadFacts sobre estados al azar; retiradas de beat (toda puerta), carpeta y perfil (solo PROFILE)', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const cmd = cmdOf(pool); const folders = foldersOf(pool);
  const libraryTx = createLibraryTx({ pool, authority: auth(pool), variant: 'doors' });
  const store = createDoorStore({ libraryTx });
  const beats = await seedBeats(pool, A, 30);
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const fPub = (await folders.create({ ...hdr(A), name: 'Pub' })).folder;
  await folders.update({ ...hdr(A), folderId: fPub.folderId, expectedVersion: fPub.version, visibility: 'PUBLIC' }); // crea el perfil
  const fPriv = (await folders.create({ ...hdr(A), name: 'Priv' })).folder;
  for (const b of beats) {
    const pick = rnd(5);
    if (pick === 1) await cmd.patchBeat({ ...hdr(A), beatId: b, expectedVersion: '1', sharing: { privacy: 'PUBLIC' } });
    else if (pick === 2) await folders.addItems({ ...hdr(A), folderId: fPub.folderId, beatIds: [b] });
    else if (pick === 3) await folders.addItems({ ...hdr(A), folderId: fPriv.folderId, beatIds: [b] });
    else if (pick === 4 && rnd(2)) await cmd.trashBeats({ ...hdr(A), items: [{ beatId: b, expectedVersion: '1' }] });
  }
  const token = crypto.randomBytes(24).toString('base64url');
  const active = (await pool.query("SELECT beat_id FROM catalog_beats WHERE user_id = $1 AND state = 'ACTIVE' ORDER BY beat_id", [A.userId])).rows.map((r) => r.beat_id);
  await libraryTx.mutate(A.userId, { era: A.era, epoch: A.epoch }, async ({ client, uid }) => {
    const inbox = await insertDoorInTx(client, uid, { kind: 'INBOX', mode: 'RESTRICTED', rights: 'LISTEN', beatIds: active.slice(0, 6).filter((_, i) => i % 2 === 0) });
    await insertDoorInTx(client, uid, { kind: 'PACK', mode: 'OPEN', rights: 'LISTEN', tokenHash: sha(token), kekVersion: 1, beatIds: active.slice(3, 12) });
    await client.query('INSERT INTO access_door_members(owner_user_id, door_id, member_user_id) VALUES ($1, $2, $3)', [uid, inbox.doorId, V.userId]);
  });
  const p = await profileRow(pool, A);
  const ids = [...beats, 'b-missing'];
  const compare = async (label) => {
    for (const viewerId of [null, V.userId]) {
      for (const doorTokenHash of [null, sha(token)]) {
        const client = await pool.connect();
        try {
          const many = await store.loadFactsMany(client, { ownerId: A.userId, beatIds: ids.slice(0, FACTS_MANY_MAX), viewerId, doorTokenHash });
          for (const id of ids) {
            const one = await store.loadFacts(client, { ownerId: A.userId, beatId: id, viewerId, doorTokenHash });
            assert.deepEqual(many.get(id), one, `${label}: ${id} viewer=${viewerId} token=${Boolean(doorTokenHash)}`);
          }
        } finally { client.release(); }
      }
    }
  };
  await compare('base');
  const public0 = (await pool.query(`SELECT s.beat_id FROM catalog_beat_sharing s JOIN catalog_beats b ON b.user_id = s.owner_user_id AND b.beat_id = s.beat_id
    WHERE s.owner_user_id = $1 AND s.privacy = 'PUBLIC' AND b.state = 'ACTIVE' AND s.folder_id IS NULL ORDER BY 1 LIMIT 1`, [A.userId])).rows[0].beat_id;
  const inPub = (await pool.query(`SELECT s.beat_id FROM catalog_beat_sharing s JOIN catalog_beats b ON b.user_id = s.owner_user_id AND b.beat_id = s.beat_id
    WHERE s.owner_user_id = $1 AND s.folder_id = $2 AND b.state = 'ACTIVE' ORDER BY 1 LIMIT 1`, [A.userId, fPub.folderId])).rows[0].beat_id;
  const listen = async (beatId) => {
    const f = await store.loadFacts(pool, { ownerId: A.userId, beatId, viewerId: null, doorTokenHash: null });
    return f.beat !== null && decideAccess({ viewerId: null, beat: f.beat, doors: f.doors, kinds: f.kinds, purpose: 'LISTEN', now: Date.now() }).allowed;
  };
  assert.deepEqual([await listen(public0), await listen(inPub)], [true, true], 'public beats open by the PROFILE door');
  // retirada de carpeta: sus beats dejan de verse por el perfil; el resto sigue
  await hold(pool, A, 'FOLDER', fPub.folderId);
  assert.deepEqual([await listen(public0), await listen(inPub)], [true, false]);
  await compare('folder held');
  // retirada de beat: ninguna puerta lo ve (beat null)
  await hold(pool, A, 'BEAT', public0);
  assert.equal((await store.loadFacts(pool, { ownerId: A.userId, beatId: public0, viewerId: V.userId, doorTokenHash: sha(token) })).beat, null);
  // retirada de perfil: nada por PROFILE
  await pool.query("UPDATE moderation_holds SET state = 'LIFTED', lifted_at = now() WHERE target_owner_id = $1", [A.userId]);
  await hold(pool, A, 'PROFILE', p.profile_id);
  assert.deepEqual([await listen(public0), await listen(inPub)], [false, false]);
  await compare('profile held');
  // una puerta PROFILE que no es la del perfil no alcanza nada
  await pool.query("UPDATE moderation_holds SET state = 'LIFTED', lifted_at = now() WHERE target_owner_id = $1", [A.userId]);
  await libraryTx.mutate(A.userId, { era: A.era, epoch: A.epoch }, ({ client, uid }) => insertDoorInTx(client, uid, { kind: 'PROFILE', mode: 'OPEN', rights: 'LISTEN_DOWNLOAD' }));
  const facts = await store.loadFacts(pool, { ownerId: A.userId, beatId: public0, viewerId: null, doorTokenHash: null });
  assert.deepEqual(facts.doors.filter((d) => d.kind === 'PROFILE').map((d) => d.doorId), [p.profile_door_id]);
  await assert.rejects(store.loadFactsMany(pool, { ownerId: A.userId, beatIds: Array.from({ length: FACTS_MANY_MAX + 1 }, (_, i) => `b${i}`) }), TypeError);
}));

test('S3 las órdenes de puertas publican SHARING_CHANGED sin subir la revisión; una repetición o una orden sin cambio, no', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  const [b0] = await seedBeats(pool, A, 1);
  const store = createDoorStore({ libraryTx: createLibraryTx({ pool, authority: auth(pool), variant: 'doors' }) });
  const shared = async () => Number((await pool.query("SELECT count(*) AS n FROM catalog_events WHERE user_id = $1 AND kind = 'SHARING_CHANGED'", [A.userId])).rows[0].n);
  const r0 = await revisionOf(pool, A);
  const body = { ...hdr(A), kind: 'INBOX', mode: 'RESTRICTED', rights: 'LISTEN', beatIds: [b0] };
  const made = await store.createDoor(body);
  const ev = await lastEvent(pool, A);
  assert.deepEqual([ev.kind, ev.revision, JSON.parse(ev.payload_json), await revisionOf(pool, A)], ['SHARING_CHANGED', r0, { all: true }, r0]);
  assert.equal((await store.createDoor(body)).replay, true);
  assert.equal(await shared(), 1, 'a replay publishes nothing');
  const added = await store.addMember({ ...hdr(A), doorId: made.door.doorId, memberUserId: V.userId, expectedVersion: '1' });
  assert.equal(await shared(), 2);
  await store.addMember({ ...hdr(A), doorId: made.door.doorId, memberUserId: V.userId, expectedVersion: added.door.version }); // ya es miembro: sin cambio
  assert.equal(await shared(), 2, 'no change, no event');
  await store.revokeDoor({ ...hdr(A), doorId: made.door.doorId, expectedVersion: added.door.version });
  assert.deepEqual([await shared(), await revisionOf(pool, A)], [3, r0], 'the revision never moves');
}));
