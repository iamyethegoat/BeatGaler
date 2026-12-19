'use strict';
// Ola 8 · «nada público sin perfil» y el lanzamiento (decisiones del dueño, 19-dic) contra el PostgreSQL desechable que
// `node scripts/run-cloud-tests.mjs --integration` crea para este archivo (DATABASE_URL). Bibliotecas nativas y beats escritos por SQL con
// la proyección JS (como helpers/catalog-ola4-lab.cjs), sin archivos ni Telegram.
// Cubre: con BEATGALER_LOOKS_ENABLED, PATCH, BULK_PATCH, la carpeta y meter beats en una carpeta pública responden 409 LOOK_PROFILE_REQUIRED
// sin perfil creado y pasan con él; bandera apagada, nada cambia; /context anuncia looks; la página pública lleva la foto del dueño y se
// oculta sin perfil creado; looks-cli launch cuenta sin escribir y con --apply pasa a privado lo público (sin borrar perfiles).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const authorityMod = require('../catalog/authority');
const codec = require('../catalog/beat-projection');
const { createCatalogCommands } = require('../catalog/commands');
const { createCatalogQueries } = require('../catalog/queries');
const { createFolders } = require('../catalog/folders');
const { createLibraryTx, sharedTx } = require('../catalog/library-tx');
const { buildDoors } = require('../catalog/shared-media');
const { createCatalogRouter } = require('../catalog/routes');
const { assemblePublicSide } = require('../catalog-assembly');
const { loadCatalog } = require('../looks/catalog');
const { createLooks, syncCatalogInTx, looksInTx } = require('../looks/looks');
const { buildLooks } = require('../looks/routes');
const { lookGateOf, hasLookProfileInTx, LOOK_PROFILE_REQUIRED } = require('../looks/public-gate');
const { countLaunch } = require('../looks/launch');
const { createLooksCli } = require('../operator/looks-cli');
const { testKeyring, testFileKeys } = require('./helpers/catalog-file-keys.cjs');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
const ON = { looksEnabled: true };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const auth = () => authorityMod.createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
const looks = createLooks({ pool });
let seq = 0; let k = 0;
const hdr = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch, idempotencyKey: `k-${++k}` });
const rejects = (p, code, status) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); if (status) assert.equal(e.status, status); return true; });

async function nativeLibrary() {
  const id = `lp${++seq}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, email, username) VALUES ($1, $2, $3)', [id, `${id}@fake.invalid`, `user${seq}x`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${700 + seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth().provisionLibrary({ userId: id })).context;
  return { userId: id, generationId: ctx.generation_id, era: ctx.authority_era, epoch: ctx.authority_epoch };
}
async function seedBeats(lib, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const beat = { id: `b${String(i).padStart(3, '0')}`, name: `Beat ${lib.userId} ${i}`, bpm: String(90 + i), key: 'Am', rating: 0, tags: [`t${i % 2}`] };
    const p = codec.projectBeat(beat); const json = JSON.stringify(beat);
    await pool.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, name, bpm_text, key_text, rating, color, color2, bpm_sort_class, bpm_sort, sort_order, manual_rank,
        has_artwork, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
      VALUES ($1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
    [lib.userId, lib.generationId, beat.id, p.name, p.bpmText, p.keyText, p.rating, p.color, p.color2, p.bpmSortClass, p.bpmSort, p.sortOrder, String((seq * 1000 + i) * 1000),
      p.hasArtwork, json, sha(json), Buffer.byteLength(json, 'utf8'), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay]);
    for (const t of p.tags) await pool.query('INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [lib.userId, lib.generationId, beat.id, t.position, t.label, t.normKey, t.searchKey]);
    out.push(beat.id);
  }
  await pool.query("UPDATE catalog_libraries SET active_count = (SELECT count(*) FROM catalog_beats WHERE user_id = $1 AND state = 'ACTIVE') WHERE user_id = $1", [lib.userId]);
  return out;
}
const beatVersion = async (lib, beatId) => (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0].v;
const privacyOf = async (lib, beatId) => (await pool.query('SELECT privacy FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2', [lib.userId, beatId])).rows[0]?.privacy ?? 'PRIVATE';
const services = (catalogConfig) => {
  const authority = auth();
  return {
    authority,
    cmd: createCatalogCommands({ pool, authority, catalogConfig, lookGate: lookGateOf(catalogConfig) }),
    folders: createFolders({ libraryTx: createLibraryTx({ pool, authority, variant: 'folders' }), lookGate: lookGateOf(catalogConfig) }),
  };
};
const publish = (cmd, lib, beatId) => async () => cmd.patchBeat({ ...hdr(lib), beatId, expectedVersion: await beatVersion(lib, beatId), sharing: { privacy: 'PUBLIC' } });

test.before(async () => {
  await applyMigrations(pool);
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
  await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
    VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
  await sharedTx(pool, 'test', (client) => syncCatalogInTx(client, loadCatalog()));
});
test.after(async () => { await pool.end(); });

test('bandera encendida: sin «Create profile» nada se hace público (PATCH, lote, carpeta, meter en una pública) → 409; con el perfil, sí', async () => {
  const lib = await nativeLibrary();
  const [b0, b1, b2, b3] = await seedBeats(lib, 4);
  const { cmd, folders, authority } = services(ON);
  await rejects((publish(cmd, lib, b0))(), LOOK_PROFILE_REQUIRED, 409);
  assert.equal(await privacyOf(lib, b0), 'PRIVATE', 'nada cambió');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).rows[0].n, 0, 'ni el perfil público nace');
  // PRIVATE y los cambios sin sharing no miran el perfil.
  const priv = await cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: await beatVersion(lib, b0), sharing: { privacy: 'PRIVATE' } });
  assert.equal(priv.noop, true);
  await cmd.patchBeat({ ...hdr(lib), beatId: b0, expectedVersion: await beatVersion(lib, b0), patch: { bpm: '140' } });
  // El lote: se rechaza al crearlo, antes de congelar la selección.
  const q = createCatalogQueries({ pool, authority, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const set = await q.createQuerySet({ userId: lib.userId, query: {}, consumer: { id: 'tab', kind: 'SELECTION' } });
  while ((await q.stepQuerySet({ userId: lib.userId, setId: set.setId, batch: 240 })).status === 'BUILDING');
  const sel = await cmd.createSelection({ ...hdr(lib), setId: set.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab' });
  await rejects(cmd.createOperation({ ...hdr(lib), kind: 'BULK_PATCH', selectionId: sel.selectionId, selectionVersion: '0', sharing: { privacy: 'PUBLIC' } }), LOOK_PROFILE_REQUIRED, 409);
  assert.equal((await cmd.getSelection({ userId: lib.userId, selectionId: sel.selectionId })).status, 'ACTIVE', 'la selección sigue viva');
  // La carpeta: crearla es privado (sin regla); hacerla pública no.
  const f = (await folders.create({ ...hdr(lib), name: 'Night', beatIds: [b1] })).folder;
  await rejects(folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' }), LOOK_PROFILE_REQUIRED, 409);
  // Una carpeta pública de antes de la regla (bandera apagada): meter beats en ella también publica, así que tampoco.
  const off = services({});
  const opened = (await off.folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' })).folder;
  assert.equal(opened.visibility, 'PUBLIC');
  await rejects(folders.addItems({ ...hdr(lib), folderId: f.folderId, beatIds: [b2] }), LOOK_PROFILE_REQUIRED, 409);
  assert.equal(await privacyOf(lib, b2), 'PRIVATE');
  // Un lote que publica, creado con la bandera apagada, no publica al correr con la bandera encendida y sin perfil.
  const set2 = await q.createQuerySet({ userId: lib.userId, query: {}, consumer: { id: 'tab2', kind: 'SELECTION' } });
  while ((await q.stepQuerySet({ userId: lib.userId, setId: set2.setId, batch: 240 })).status === 'BUILDING');
  const sel2 = await cmd.createSelection({ ...hdr(lib), setId: set2.setId, sort: 'manual', defaultSelected: true, consumerId: 'tab2' });
  const op = await off.cmd.createOperation({ ...hdr(lib), kind: 'BULK_PATCH', selectionId: sel2.selectionId, selectionVersion: '0', sharing: { privacy: 'PUBLIC' } });
  let s; do { s = await cmd.stepOperation({ userId: lib.userId, era: lib.era, epoch: lib.epoch, operationId: op.operationId }); } while (['QUEUED', 'RUNNING'].includes(s.status));
  const details = (await pool.query("SELECT beat_id, detail FROM catalog_operation_batch_items WHERE user_id = $1 AND operation_id = $2 AND result = 'NOT_EXECUTED' ORDER BY beat_id", [lib.userId, op.operationId])).rows;
  // Sin perfil, ningún beat del lote se publica (la regla va antes que la de la carpeta).
  assert.deepEqual(details, [{ beat_id: b0, detail: LOOK_PROFILE_REQUIRED }, { beat_id: b1, detail: LOOK_PROFILE_REQUIRED }, { beat_id: b2, detail: LOOK_PROFILE_REQUIRED }, { beat_id: b3, detail: LOOK_PROFILE_REQUIRED }]);
  assert.equal(s.status, 'PARTIAL');
  assert.equal(await privacyOf(lib, b3), 'PRIVATE');
  // Con su perfil creado, todo pasa.
  await looks.start(lib.userId);
  const pub = await (publish(cmd, lib, b0))();
  assert.equal(pub.beat.sharing.privacy, 'PUBLIC');
  const added = await folders.addItems({ ...hdr(lib), folderId: f.folderId, beatIds: [b2] });
  assert.equal(added.added, 1);
  assert.equal(await privacyOf(lib, b2), 'PUBLIC');
});

test('bandera apagada: nada cambia (se publica sin perfil, como antes)', async () => {
  const lib = await nativeLibrary();
  const [b0] = await seedBeats(lib, 1);
  const { cmd, folders } = services({});
  assert.equal((await (publish(cmd, lib, b0))()).beat.sharing.privacy, 'PUBLIC');
  const f = (await folders.create({ ...hdr(lib), name: 'Open', beatIds: [] })).folder;
  assert.equal((await folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' })).folder.visibility, 'PUBLIC');
  assert.equal(await sharedTx(pool, 'test', (client) => hasLookProfileInTx(client, lib.userId)), false);
  assert.equal(lookGateOf({}), null);
});

test('/context anuncia looks solo con /looks/v1 montado; la página pública lleva la foto del dueño y se oculta sin perfil creado', async () => {
  const lib = await nativeLibrary();
  const [b0] = await seedBeats(lib, 1);
  const { cmd, authority } = services({});
  await (publish(cmd, lib, b0))(); // perfil público con un beat, antes de la regla
  const handle = (await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).rows[0].handle;
  const queries = createCatalogQueries({ pool, authority, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const keyring = testKeyring();
  const doors = buildDoors({ visitorDirect: { session: () => ({ session_id: 's' }) }, enabled: true, pool, authority, fileKeys: testFileKeys(keyring), keyring, resolveAccess: async () => ({}) });
  const sideOff = assemblePublicSide({ pool, authority, doors, queries });
  const sideOn = assemblePublicSide({ pool, authority, doors, queries, lookGate: lookGateOf(ON), looks: { looksInTx, hasInTx: hasLookProfileInTx } });
  const before = await sideOff.gallery.profile({ handle });
  assert.equal(before.profile.publicBeats, 1);
  assert.ok(!('look' in before.profile), 'bandera apagada: el perfil como antes');
  await rejects(sideOn.gallery.profile({ handle }), 'NOT_FOUND', 404);
  await rejects(sideOn.gallery.beats({ handle }), 'NOT_FOUND', 404);
  const me = await looks.start(lib.userId);
  const shown = await sideOn.gallery.profile({ handle });
  assert.deepEqual(shown.profile.look, { layers: me.layers });
  assert.deepEqual(shown.profile.look.layers.map((l) => l.slot), ['BACKGROUND', 'SILHOUETTE', 'HAT']);
  assert.equal((await sideOn.gallery.beats({ handle })).items.length, 1);

  // /context: capabilities.looks con el servicio montado.
  const app = express();
  const authenticate = (req, res) => { const m = /^Bearer (\S+)$/.exec(req.get('authorization') || ''); if (!m) { res.status(401).end(); return null; } return { id: m[1] }; };
  const getActor = (_req, user) => ({ userId: user.id, sessionHash: 'a'.repeat(64) });
  app.use('/off', createCatalogRouter({ authority, queries, commands: cmd, authenticate, getActor }));
  app.use('/on', createCatalogRouter({ authority, queries, commands: cmd, looks: buildLooks({ pool }), authenticate, getActor }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const ctx = async (base) => (await (await fetch(`http://127.0.0.1:${server.address().port}${base}/catalog/v1/context`, { headers: { authorization: `Bearer ${lib.userId}` } })).json()).capabilities;
    assert.equal((await ctx('/off')).looks, false);
    assert.equal((await ctx('/on')).looks, true);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('looks-cli launch: sin --apply solo cuenta; con --apply lo público de quien no tiene perfil pasa a privado, sin borrar perfiles', async () => {
  const off = services({});
  const plain = await nativeLibrary(); // sin perfil: lo pierde todo hasta «Create profile»
  const ready = await nativeLibrary(); // ya creó su perfil: no se toca
  const [p0, p1, p2] = await seedBeats(plain, 3);
  const [r0] = await seedBeats(ready, 1);
  await (publish(off.cmd, plain, p0))();
  const f = (await off.folders.create({ ...hdr(plain), name: 'Pub', beatIds: [p1, p2] })).folder;
  await off.folders.update({ ...hdr(plain), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' });
  await looks.start(ready.userId);
  await (publish(off.cmd, ready, r0))();
  // El perfil público (profile_id, @ y puerta; una retirada de moderación se ata al profile_id) no se toca.
  const profileBefore = (await pool.query('SELECT profile_id, handle, profile_door_id, version::text AS v FROM catalog_public_profiles WHERE user_id = $1', [plain.userId])).rows[0];
  const revBefore = (await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [plain.userId])).rows[0].r;
  const beatVBefore = (await pool.query('SELECT version::text AS v FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2', [plain.userId, p1])).rows[0].v;

  const asked = [];
  const cli = createLooksCli({ pool, confirm: async (x) => { asked.push(x); return x.target === 'launch'; } });
  const counted = await countLaunch(pool);
  const dry = await cli.run(['launch']);
  assert.deepEqual([dry.exitCode, dry.result.mode], [0, 'dry-run']);
  assert.deepEqual(dry.result.plan, counted);
  assert.ok(dry.result.plan.publicBeats >= 3 && dry.result.plan.publicFolders >= 1 && dry.result.plan.publicBeatsInFolders >= 2, JSON.stringify(dry.result.plan));
  assert.equal(await privacyOf(plain, p0), 'PUBLIC', 'la simulación no escribe');
  assert.equal(asked.length, 0, 'la simulación no pide confirmar');
  const no = createLooksCli({ pool, confirm: async () => false });
  await assert.rejects(no.run(['launch', '--apply']), (e) => e.code === 'NOT_CONFIRMED');
  assert.equal(await privacyOf(plain, p0), 'PUBLIC');

  const applied = await cli.run(['launch', '--apply']);
  assert.equal(applied.result.mode, 'apply');
  assert.equal(asked.length, 1);
  const r = applied.result.result;
  assert.deepEqual(r.before, counted);
  assert.ok(r.folders >= 1 && r.beats >= 1 && r.libraries >= 1, JSON.stringify(r));
  assert.deepEqual([r.after.publicBeats, r.after.publicFolders, r.after.publicBeatsInFolders], [0, 0, 0]);
  for (const b of [p0, p1, p2]) assert.equal(await privacyOf(plain, b), 'PRIVATE', b);
  assert.equal((await pool.query('SELECT visibility FROM catalog_folders WHERE user_id = $1 AND folder_id = $2', [plain.userId, f.folderId])).rows[0].visibility, 'PRIVATE');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_beat_sharing WHERE owner_user_id = $1 AND published_at IS NOT NULL", [plain.userId])).rows[0].n, 0);
  assert.ok(BigInt((await pool.query('SELECT version::text AS v FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2', [plain.userId, p1])).rows[0].v) > BigInt(beatVBefore), 'la cascada sube la versión del beat');
  assert.equal(await privacyOf(ready, r0), 'PUBLIC', 'quien ya creó su perfil no pierde nada');
  assert.deepEqual((await pool.query('SELECT profile_id, handle, profile_door_id, version::text AS v FROM catalog_public_profiles WHERE user_id = $1', [plain.userId])).rows[0], profileBefore,
    'el perfil público (su @, su puerta, su profile_id) se queda');
  assert.equal((await pool.query('SELECT revision::text AS r FROM catalog_libraries WHERE user_id = $1', [plain.userId])).rows[0].r, String(BigInt(revBefore) + 1n));
  const events = (await pool.query('SELECT kind, payload_json FROM catalog_events WHERE user_id = $1 ORDER BY event_seq DESC LIMIT 2', [plain.userId])).rows;
  assert.deepEqual(events.map((e) => [e.kind, JSON.parse(e.payload_json)]).reverse(), [['SHARING_CHANGED', { all: true }], ['FOLDERS_CHANGED', { folderIds: [f.folderId] }]]);
  const again = await cli.run(['launch', '--apply']);
  assert.deepEqual([again.result.result.folders, again.result.result.beats, again.result.result.libraries], [0, 0, 0], 'idempotente');
  // Después, publicar exige «Create profile» (bandera encendida) y con él vuelve a ser posible.
  const on = services(ON);
  await rejects((publish(on.cmd, plain, p0))(), LOOK_PROFILE_REQUIRED, 409);
  await looks.start(plain.userId);
  assert.equal((await (publish(on.cmd, plain, p0))()).beat.sharing.privacy, 'PUBLIC');
});
