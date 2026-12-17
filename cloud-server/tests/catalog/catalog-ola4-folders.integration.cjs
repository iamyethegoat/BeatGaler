'use strict';
// Ola 4 · S1 (migraciones 0070–0073 y backup) y S4 (carpetas, listBeats?folder=, visibilidad en la proyección) contra PostgreSQL real aislado
// (`node scripts/catalog-check.cjs T06`). Cada test crea su DB efímera. Beats escritos por SQL de prueba con la proyección JS; sin Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const queries = require('../../catalog/queries.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createFolders, LIMITS } = require('../../catalog/folders.js');
const backupMod = require('../../catalog/backup.js');
const { db, mig, Pool, KEYS, H, sha, uuid, withDb, activateLab, auth, nativeLibrary, seedBeats, hdr, rejects, sharingOf, revisionOf, lastEvent, ids, rawSharing } = require('../helpers/catalog-ola4-lab.cjs');

const mods = (pool) => {
  const a = auth(pool);
  return { q: queries.createCatalogQueries({ pool, authority: a, cursorKeys: KEYS }), folders: createFolders({ libraryTx: createLibraryTx({ pool, authority: a, variant: 'folders' }) }) };
};

// ---------------------------------------------------------------- S1 ----------------------------------------------------------------

test('S1: 0070–0073 sobre una base en 0055 con datos; una fila PUBLIC previa recibe published_at', () => withDb(async (pool) => {
  const all = mig.listMigrations();
  const upTo55 = all.filter((m) => m.version <= '0055');
  // La base vacía ya se probó al crearla con todas; aquí la cadena se aplica en dos tramos sobre una base con un beat compartido.
  const h = await db.createCatalogTestDb(); const old = new Pool({ ...h.config, max: 2 });
  try {
    await mig.applyMigrations(old, upTo55); await activateLab(old);
    const lib = await nativeLibrary(old);
    await seedBeats(old, lib, 1);
    await old.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, 'b000', 'PUBLIC')", [lib.userId]);
    const up = await mig.applyMigrations(old);
    assert.deepEqual(up.applied, all.filter((m) => m.version > '0055').map((m) => m.version));
    const row = await sharingOf(old, lib, 'b000');
    assert.equal(row.privacy, 'PUBLIC'); assert.ok(row.published_at, 'published_at desde updated_at'); assert.equal(row.folder_id, null);
  } finally { await old.end(); await h.cleanup(); }
  for (const t of ['catalog_public_profiles', 'catalog_requests', 'catalog_folders', 'catalog_profile_images', 'moderation_reports', 'moderation_holds', 'moderation_appeals', 'moderation_events', 'moderation_mail_outbox']) {
    assert.equal((await pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [t])).rows[0].ok, true, t);
  }
  assert.equal((await pool.query('SELECT to_regclass($1) IS NULL AS gone', ['catalog_folder_items'])).rows[0].gone, true, 'sin tabla de pertenencia: un beat, una carpeta');
}));

test('S1: published_at lo pone la base (PUBLIC → ahora, sigue PUBLIC → igual, PRIVATE → null) y el CHECK lo exige aunque falte el trigger', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); await seedBeats(pool, lib, 1);
  await rawSharing(pool, lib, 'b000', 'PUBLIC');
  const first = await sharingOf(pool, lib, 'b000');
  assert.ok(first.published_at);
  await pool.query("UPDATE catalog_beat_sharing SET downloadable = true, version = version + 1 WHERE owner_user_id = $1", [lib.userId]);
  assert.equal((await sharingOf(pool, lib, 'b000')).published_at.getTime(), first.published_at.getTime(), 'sigue PUBLIC: misma fecha');
  await pool.query("UPDATE catalog_beat_sharing SET privacy = 'PRIVATE', published_at = now() WHERE owner_user_id = $1", [lib.userId]);
  const priv = await sharingOf(pool, lib, 'b000');
  assert.equal(priv.published_at, null);
  assert.equal(priv.version, String(Number(first.version) + 2), 'un cambio de privacidad sin versión del escritor sube la versión igualmente');
  await pool.query("UPDATE catalog_beat_sharing SET privacy = 'PUBLIC' WHERE owner_user_id = $1", [lib.userId]);
  assert.ok((await sharingOf(pool, lib, 'b000')).published_at > first.published_at, 'PUBLIC de nuevo lo sube arriba');
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('ALTER TABLE catalog_beat_sharing DISABLE TRIGGER USER');
    await rejects(c.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, 'x1', 'PUBLIC')", [lib.userId]), '23514');
  } finally { await c.query('ROLLBACK'); c.release(); }
}));

test('S1: nombre de carpeta único sin mayúsculas; un beat no entra en la carpeta de otro dueño ni con otra visibilidad; eventos nuevos', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  await seedBeats(pool, A, 1); await seedBeats(pool, B, 1);
  const fA = `fo-${uuid()}`;
  await pool.query("INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, 'Drill Ñandú')", [A.userId, fA]);
  await rejects(pool.query("INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, 'dRILL ñANDÚ')", [A.userId, `fo-${uuid()}`]), '23505');
  await pool.query("INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, 'drill ñandú')", [B.userId, `fo-${uuid()}`]); // otro dueño: libre
  for (const bad of [' lead', 'trail ', '', 'x'.repeat(61), 'a\u0007b']) await rejects(pool.query('INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)', [A.userId, `fo-${uuid()}`, bad]), '23514');
  await rejects(rawSharing(pool, B, 'b000', 'PRIVATE', fA), 'BGN04'); // carpeta ajena
  await rejects(rawSharing(pool, A, 'b000', 'PUBLIC', fA), 'BGN04'); // visibilidad distinta de la carpeta
  await rawSharing(pool, A, 'b000', 'PRIVATE', fA);
  for (const kind of ['SHARING_CHANGED', 'FOLDERS_CHANGED']) {
    await pool.query("INSERT INTO catalog_events(user_id, event_seq, generation_id, revision, kind) VALUES ($1, (SELECT coalesce(max(event_seq), 0) + 1 FROM catalog_events WHERE user_id = $1), $2, 1, $3)", [A.userId, A.generationId, kind]);
  }
  await rejects(pool.query("INSERT INTO catalog_events(user_id, event_seq, generation_id, revision, kind) VALUES ($1, 999, $2, 1, 'NOPE')", [A.userId, A.generationId]), '23514');
}));

test('S1: perfil con su puerta PROFILE (OPEN, LISTEN_DOWNLOAD), @ único en minúsculas; foto con tamaño cifrado BGE1; una retirada activa por objetivo; la denuncia sobrevive al denunciante', () => withDb(async (pool) => {
  const A = await nativeLibrary(pool); const R = await nativeLibrary(pool);
  const door = async (lib, kind, mode = 'OPEN', token = null, rights = 'LISTEN_DOWNLOAD') => { const id = `door-${uuid()}`; await pool.query('INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version) VALUES ($1, $2, $3, $4, $5, $6, $7)', [lib.userId, id, kind, mode, rights, token, token && 1]); return id; };
  const profileDoor = await door(A, 'PROFILE'); const linkDoor = await door(A, 'LINK', 'OPEN', sha('t'));
  const profile = (lib, doorId, handle) => pool.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, $3, $4)', [lib.userId, `pf-${uuid()}`, handle, doorId]);
  assert.equal((await pool.query("SELECT download_overrides_beat FROM access_door_kinds WHERE kind = 'PROFILE'")).rows[0].download_overrides_beat, false);
  await rejects(profile(A, await door(A, 'PROFILE', 'OPEN', null, 'LISTEN'), 'purp1234'), 'BGN04');
  await rejects(profile(A, await door(A, 'PROFILE', 'RESTRICTED'), 'purp1234'), 'BGN04');
  await rejects(profile(R, profileDoor, 'purp1234'), 'BGN04');
  await rejects(profile(A, linkDoor, 'purp1234'), 'BGN04');
  for (const bad of ['Purp1234', 'ab', 'a..b', '.ab', 'x'.repeat(21), 'pu rp']) await rejects(profile(A, profileDoor, bad), '23514');
  await profile(A, profileDoor, 'purp1234');
  await rejects(profile(R, await door(R, 'PROFILE'), 'purp1234'), '23505');
  const image = (plain, size) => pool.query(`INSERT INTO catalog_profile_images(user_id, image_id, random_id, bot_id, chat_id, size_bytes, sha256, plain_size, key_id, scheme, wrapped_key, kek_version)
    VALUES ($1, $2, '1', 'Bot20', '-1001', $3, $4, $5, $6, 'BGE1', 'w', 1)`, [A.userId, `pi-${uuid()}`, size, H, plain, uuid()]);
  await rejects(image(1000, 1000), '23514');
  await image(1000, 1016);
  const report = `rp-${uuid()}`;
  await pool.query(`INSERT INTO moderation_reports(report_id, target_kind, target_owner_id, target_id, reason, reporter_user_id, snapshot_json, dedupe_key)
    VALUES ($1, 'BEAT', $2, 'b000', 'COPYRIGHT', $3, '{}', $4)`, [report, A.userId, R.userId, H]);
  await pool.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id, report_id) VALUES ($1, $2, 'BEAT', 'b000', $3)", [`mh-${uuid()}`, A.userId, report]);
  await rejects(pool.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id) VALUES ($1, $2, 'BEAT', 'b000')", [`mh-${uuid()}`, A.userId]), '23505'); // una retirada activa por objetivo
  // Borrar la cuenta de quien denunció no borra la denuncia ni la bloquea: queda sin denunciante.
  await pool.query("INSERT INTO users(id, email) VALUES ('reporter-x', 'rx@fake.invalid')");
  await pool.query("UPDATE moderation_reports SET reporter_user_id = 'reporter-x' WHERE report_id = $1", [report]);
  await pool.query("DELETE FROM users WHERE id = 'reporter-x'");
  assert.deepEqual((await pool.query('SELECT reporter_user_id, state FROM moderation_reports')).rows, [{ reporter_user_id: null, state: 'OPEN' }]);
}));

test('S1: backup y restore llevan perfiles, carpetas, peticiones, foto y las tablas moderation_*', () => withDb(async (src) => {
  const A = await nativeLibrary(src); const R = await nativeLibrary(src);
  await seedBeats(src, A, 2);
  const doorId = `door-${uuid()}`;
  await src.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights) VALUES ($1, $2, 'PROFILE', 'OPEN', 'LISTEN_DOWNLOAD')", [A.userId, doorId]);
  await src.query("INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, 'purp1234', $3)", [A.userId, `pf-${uuid()}`, doorId]);
  const fA = `fo-${uuid()}`;
  await src.query("INSERT INTO catalog_folders(user_id, folder_id, name, visibility) VALUES ($1, $2, 'Live', 'PUBLIC')", [A.userId, fA]);
  await rawSharing(src, A, 'b000', 'PUBLIC', fA);
  await src.query('INSERT INTO catalog_requests(user_id, idempotency_key, request_hash, result_json) VALUES ($1, $2, $3, $4)', [A.userId, 'k-1', H, '{}']);
  await src.query(`INSERT INTO catalog_profile_images(user_id, image_id, random_id, bot_id, chat_id, size_bytes, sha256, plain_size, key_id, scheme, wrapped_key, kek_version)
    VALUES ($1, $2, '1', 'Bot20', '-1001', 1016, $3, 1000, $4, 'BGE1', 'w', 1)`, [A.userId, `pi-${uuid()}`, H, uuid()]);
  const report = `rp-${uuid()}`;
  await src.query(`INSERT INTO moderation_reports(report_id, target_kind, target_owner_id, target_id, reason, reporter_user_id, snapshot_json, dedupe_key, state, decided_at, decided_by)
    VALUES ($1, 'BEAT', $2, 'b001', 'SPAM', $3, '{}', $4, 'ACTIONED', now(), 'MODERATOR:purp')`, [report, A.userId, R.userId, H]);
  const hold = `mh-${uuid()}`;
  await src.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id, report_id) VALUES ($1, $2, 'BEAT', 'b001', $3)", [hold, A.userId, report]);
  await src.query("INSERT INTO moderation_appeals(appeal_id, report_id, owner_user_id, statement) VALUES ($1, $2, $3, 'mine')", [`ma-${uuid()}`, report, A.userId]);
  await src.query("INSERT INTO moderation_events(report_id, hold_id, actor, kind) VALUES ($1, $2, 'MODERATOR:purp', 'HELD')", [report, hold]);
  await src.query("INSERT INTO moderation_mail_outbox(kind, report_id, to_user_id) VALUES ('OWNER_DECISION', $1, $2)", [report, A.userId]);
  const TABLES = ['catalog_public_profiles', 'catalog_folders', 'catalog_beat_sharing', 'catalog_requests', 'catalog_profile_images',
    'moderation_reports', 'moderation_holds', 'moderation_appeals', 'moderation_events', 'moderation_mail_outbox'];
  const store = backupMod.createMemoryBackupStore();
  await backupMod.createCatalogBackup({ pool: src }).createBackup({ store, backupId: 'bkO4' });
  const names = JSON.parse(store.files.get('bkO4/manifest.json').toString()).tables.map((t) => t.name);
  for (const t of TABLES) assert.ok(names.includes(t), `${t} entra en el backup`);
  const dump = async (pool) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await pool.query(`SELECT to_jsonb(x)::text AS j FROM ${t} x ORDER BY 1`)).rows.map((r) => r.j)])));
  const want = await dump(src);
  const h = await db.createCatalogTestDb(); const dst = new Pool({ ...h.config, max: 4 });
  try {
    await mig.applyMigrations(dst);
    const r = await backupMod.createCatalogBackup({ pool: dst }).restoreBackup({ store, backupId: 'bkO4' });
    assert.equal(r.status, 'HELD');
    assert.deepEqual(await dump(dst), want, 'mismas filas, columna a columna (published_at y la carpeta incluidos)');
    await dst.query("INSERT INTO moderation_events(report_id, actor, kind) VALUES ($1, 'SYSTEM', 'LIFTED')", [report]); // la secuencia sigue tras restaurar
  } finally { await dst.end(); await h.cleanup(); }
}));

// ---------------------------------------------------------------- S4 ----------------------------------------------------------------

test('S4: crear, renombrar y borrar carpetas sin tocar los beats; nombre tomado; If-Match; idempotencia; FOLDERS_CHANGED y revisión + 1', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const m = mods(pool);
  const beats = await seedBeats(pool, lib, 3);
  const beatVersions = async () => (await pool.query('SELECT beat_id, version::text AS v FROM catalog_beats WHERE user_id = $1 ORDER BY beat_id', [lib.userId])).rows;
  const before = await beatVersions();
  const r0 = await revisionOf(pool, lib);
  const h1 = hdr(lib);
  const made = await m.folders.create({ ...h1, name: '  Drilĺ ', beatIds: [beats[0], beats[1]] });
  assert.equal(made.replay, false);
  assert.equal(made.folder.name, 'Drilĺ'.normalize('NFC'));
  assert.deepEqual([made.folder.visibility, made.folder.version, made.folder.beatCount], ['PRIVATE', '1', 2]);
  assert.deepEqual(made.folder.covers.map((c) => c.beatId), [beats[0], beats[1]]);
  assert.equal(made.folder.covers[0].artwork, null);
  assert.equal(await revisionOf(pool, lib), String(Number(r0) + 1));
  const ev = await lastEvent(pool, lib);
  assert.deepEqual([ev.kind, JSON.parse(ev.payload_json)], ['FOLDERS_CHANGED', { folderIds: [made.folder.folderId] }]);
  const again = await m.folders.create({ ...h1, name: '  Drilĺ ', beatIds: [beats[1], beats[0]] });
  assert.deepEqual([again.replay, again.folder.folderId], [true, made.folder.folderId], 'misma clave y mismo contenido: el mismo resultado');
  await rejects(m.folders.create({ ...h1, name: 'Other' }), 'IDEMPOTENCY_MISMATCH', 409);
  await rejects(m.folders.create({ ...hdr(lib), name: 'DRILĹ' }), 'FOLDER_NAME_TAKEN', 409);
  for (const bad of ['', '   ', 'x'.repeat(61), 'a‮b', 'a​b', 7]) await rejects(m.folders.create({ ...hdr(lib), name: bad }), 'INPUT_INVALID', 400);

  const id = made.folder.folderId;
  await rejects(m.folders.update({ ...hdr(lib), folderId: id, name: 'Trap' }), 'PRECONDITION_REQUIRED', 428);
  await rejects(m.folders.update({ ...hdr(lib), folderId: id, expectedVersion: '9', name: 'Trap' }), 'VERSION_CONFLICT', 409);
  const renamed = await m.folders.update({ ...hdr(lib), folderId: id, expectedVersion: '1', name: 'Trap' });
  assert.deepEqual([renamed.folder.name, renamed.folder.version], ['Trap', '2']);
  const r1 = await revisionOf(pool, lib);
  const same = await m.folders.update({ ...hdr(lib), folderId: id, expectedVersion: '2', name: 'Trap' });
  assert.equal(same.folder.version, '2'); assert.equal(await revisionOf(pool, lib), r1, 'sin cambios: ni versión ni revisión');
  const other = await m.folders.create({ ...hdr(lib), name: 'Other' });
  await rejects(m.folders.update({ ...hdr(lib), folderId: other.folder.folderId, expectedVersion: '1', name: 'trap' }), 'FOLDER_NAME_TAKEN', 409);

  const listed = await m.folders.list({ userId: lib.userId });
  assert.deepEqual(listed.items.map((f) => f.name), ['Other', 'Trap'], 'la más nueva primero');
  assert.equal(listed.nextCursor, null);

  await rejects(m.folders.remove({ ...hdr(lib), folderId: id, expectedVersion: '1' }), 'VERSION_CONFLICT', 409);
  const gone = await m.folders.remove({ ...hdr(lib), folderId: id, expectedVersion: '2' });
  assert.equal(gone.deleted, true);
  assert.deepEqual(await beatVersions(), before, 'los beats no se tocan');
  assert.deepEqual(await sharingOf(pool, lib, beats[0]).then((s) => [s.privacy, s.folder_id]), ['PRIVATE', null]);
  await rejects(m.folders.remove({ ...hdr(lib), folderId: id, expectedVersion: '2' }), 'NOT_FOUND', 404);
  await rejects(m.folders.update({ ...hdr(lib), folderId: 'nope', expectedVersion: '1', name: 'x' }), 'INPUT_INVALID', 400);
}));

test('S4: límites (200 carpetas, lotes de 500), añadir idempotente, quitar, mover entre carpetas y 404 sin añadir nada', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const m = mods(pool);
  const beats = await seedBeats(pool, lib, 4);
  await seedBeats(pool, lib, 1, { prefix: 't', state: 'TRASH' });
  const A = (await m.folders.create({ ...hdr(lib), name: 'A' })).folder.folderId;
  const B = (await m.folders.create({ ...hdr(lib), name: 'B' })).folder.folderId;
  await rejects(m.folders.addItems({ ...hdr(lib), folderId: A, beatIds: Array.from({ length: LIMITS.FOLDER_BATCH_MAX + 1 }, (_, i) => `x${i}`) }), 'INPUT_INVALID', 400);
  await rejects(m.folders.addItems({ ...hdr(lib), folderId: A, beatIds: [] }), 'INPUT_INVALID', 400);
  await rejects(m.folders.addItems({ ...hdr(lib), folderId: A, beatIds: [beats[0], 'missing'] }), 'NOT_FOUND', 404);
  await rejects(m.folders.addItems({ ...hdr(lib), folderId: A, beatIds: ['t000'] }), 'NOT_FOUND', 404); // en la papelera
  assert.equal(await sharingOf(pool, lib, beats[0]), null, '404: nada añadido');
  await rejects(m.folders.addItems({ ...hdr(lib), folderId: `fo-${uuid()}`, beatIds: [beats[0]] }), 'NOT_FOUND', 404);

  const h = hdr(lib);
  const add = await m.folders.addItems({ ...h, folderId: A, beatIds: [beats[0], beats[1], beats[0]] });
  assert.deepEqual([add.added, add.folder.beatCount, add.replay], [2, 2, false]);
  assert.deepEqual((await m.folders.addItems({ ...h, folderId: A, beatIds: [beats[1], beats[0]] })).replay, true);
  const r0 = await revisionOf(pool, lib);
  const again = await m.folders.addItems({ ...hdr(lib), folderId: A, beatIds: [beats[0]] });
  assert.equal(again.added, 0); assert.equal(await revisionOf(pool, lib), r0, 'ya estaba: sin cambio');

  const moved = await m.folders.addItems({ ...hdr(lib), folderId: B, beatIds: [beats[1]] });
  assert.equal(moved.added, 1);
  assert.equal((await sharingOf(pool, lib, beats[1])).folder_id, B, 'un beat, una carpeta: se mueve');
  assert.deepEqual(JSON.parse((await lastEvent(pool, lib)).payload_json), { folderIds: [A, B].sort() }, 'el aviso nombra también la carpeta de la que sale');
  assert.equal((await m.folders.list({ userId: lib.userId })).items.find((f) => f.folderId === A).beatCount, 1);

  const rm = await m.folders.removeItems({ ...hdr(lib), folderId: A, beatIds: [beats[0], beats[2]] });
  assert.deepEqual([rm.removed, rm.folder.beatCount], [1, 0]);
  assert.equal((await sharingOf(pool, lib, beats[0])).folder_id, null);

  // 200 carpetas por biblioteca (las 198 que faltan, por SQL)
  await pool.query("INSERT INTO catalog_folders(user_id, folder_id, name) SELECT $1, 'fo-' || gen_random_uuid(), 'F' || g FROM generate_series(1, 198) g", [lib.userId]);
  await rejects(m.folders.create({ ...hdr(lib), name: 'one more' }), 'FOLDER_LIMIT', 409);
}));

test('S4: la carpeta manda la visibilidad de todos sus beats, en SQL y en la misma sentencia; salir de ella (sacarlo o borrarla) deja el beat PRIVATE; moverlo toma la de la otra', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const m = mods(pool);
  const beats = await seedBeats(pool, lib, 4);
  await rawSharing(pool, lib, beats[3], 'PUBLIC'); // suelto y público
  const f = (await m.folders.create({ ...hdr(lib), name: 'Live', beatIds: [beats[0], beats[1]] })).folder;
  const pub = await m.folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: f.version, visibility: 'PUBLIC' });
  for (const b of [beats[0], beats[1]]) { const s = await sharingOf(pool, lib, b); assert.equal(s.privacy, 'PUBLIC'); assert.ok(s.published_at); }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).rows[0].n, 1, 'hacerla pública crea el perfil (D11)');
  const joined = await m.folders.addItems({ ...hdr(lib), folderId: f.folderId, beatIds: [beats[2], beats[3]] });
  assert.equal(joined.added, 2);
  assert.equal((await sharingOf(pool, lib, beats[2])).privacy, 'PUBLIC', 'entra en una carpeta pública: público');
  // La regla también para cualquier otro escritor: un beat de la carpeta no puede ser PRIVATE suelto en ella → 409
  const tx = createLibraryTx({ pool, authority: auth(pool), variant: 'test' });
  await rejects(tx.mutate(lib.userId, { era: lib.era, epoch: lib.epoch }, ({ client }) => client.query("UPDATE catalog_beat_sharing SET privacy = 'PRIVATE' WHERE owner_user_id = $1 AND beat_id = $2", [lib.userId, beats[0]])),
    'CATALOG_NATIVE_RULE', 409);
  const priv = await m.folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: pub.folder.version, visibility: 'PRIVATE' });
  assert.equal(priv.folder.visibility, 'PRIVATE');
  const all = (await pool.query('SELECT privacy, published_at FROM catalog_beat_sharing WHERE owner_user_id = $1 AND folder_id = $2', [lib.userId, f.folderId])).rows;
  assert.equal(all.length, 4);
  assert.ok(all.every((s) => s.privacy === 'PRIVATE' && s.published_at === null), 'privada: todos privados, también el que era público suelto');
  await m.folders.update({ ...hdr(lib), folderId: f.folderId, expectedVersion: priv.folder.version, visibility: 'PUBLIC' });
  const before0 = await sharingOf(pool, lib, beats[0]);
  await m.folders.removeItems({ ...hdr(lib), folderId: f.folderId, beatIds: [beats[0]] });
  const out0 = await sharingOf(pool, lib, beats[0]);
  assert.deepEqual([out0.privacy, out0.folder_id, out0.published_at], ['PRIVATE', null, null], 'sale de una carpeta pública: privado (seguridad primero)');
  assert.ok(Number(out0.version) > Number(before0.version));
  // Moverlo a otra carpeta toma la visibilidad de la nueva
  const other = (await m.folders.create({ ...hdr(lib), name: 'Drafts' })).folder;
  await m.folders.addItems({ ...hdr(lib), folderId: other.folderId, beatIds: [beats[1]] });
  assert.deepEqual(await sharingOf(pool, lib, beats[1]).then((s) => [s.privacy, s.folder_id]), ['PRIVATE', other.folderId], 'movido a una privada: privado');
  await m.folders.addItems({ ...hdr(lib), folderId: f.folderId, beatIds: [beats[1]] });
  assert.deepEqual(await sharingOf(pool, lib, beats[1]).then((s) => [s.privacy, s.folder_id]), ['PUBLIC', f.folderId], 'movido a una pública: público');
  const cur = (await m.folders.list({ userId: lib.userId })).items.find((x) => x.folderId === f.folderId);
  await m.folders.remove({ ...hdr(lib), folderId: f.folderId, expectedVersion: cur.version });
  const rest = (await pool.query('SELECT privacy, folder_id, published_at FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])', [lib.userId, [beats[1], beats[2], beats[3]]])).rows;
  assert.equal(rest.length, 3);
  assert.ok(rest.every((s) => s.privacy === 'PRIVATE' && s.folder_id === null && s.published_at === null), 'borrar una carpeta pública deja sus beats privados');
}));

test('S4: listBeats folder= con cursores en los dos sentidos, loose=true, visibility=, carpeta ajena 404; itemDto visibility/shared y getBeat.folder', () => withDb(async (pool) => {
  const lib = await nativeLibrary(pool); const other = await nativeLibrary(pool); const m = mods(pool);
  const beats = await seedBeats(pool, lib, 8);
  const inFolder = [beats[1], beats[2], beats[4], beats[5], beats[7]];
  const f = (await m.folders.create({ ...hdr(lib), name: 'Set', beatIds: inFolder })).folder;
  const foreign = (await m.folders.create({ ...hdr(other), name: 'Theirs' })).folder;
  await rawSharing(pool, lib, beats[0], 'PUBLIC');

  const page = (query) => m.q.listBeats({ userId: lib.userId, query });
  const p1 = await page({ folder: f.folderId, sort: 'name', limit: '2' });
  assert.deepEqual(ids(p1), [beats[1], beats[2]]);
  const p2 = await page({ folder: f.folderId, sort: 'name', limit: '2', cursor: p1.nextCursor });
  assert.deepEqual(ids(p2), [beats[4], beats[5]]);
  const p3 = await page({ folder: f.folderId, sort: 'name', limit: '2', cursor: p2.nextCursor });
  assert.deepEqual([ids(p3), p3.nextCursor], [[beats[7]], null]);
  const back = await page({ folder: f.folderId, sort: 'name', limit: '2', cursor: p3.previousCursor });
  assert.deepEqual(ids(back), [beats[4], beats[5]]);
  const desc = await page({ folder: f.folderId, sort: 'name', order: 'desc', limit: '10', includeTotal: 'true' });
  assert.deepEqual([ids(desc), desc.totalMatched], [[...inFolder].reverse(), 5]);
  await rejects(page({ folder: f.folderId, sort: 'name', limit: '2', cursor: p1.nextCursor, loose: 'true' }), 'INPUT_INVALID', 400);
  await rejects(page({ sort: 'name', limit: '2', cursor: p1.nextCursor }), 'CURSOR_INVALID', 400); // el cursor está ligado a la carpeta

  assert.deepEqual(ids(await page({ loose: 'true', sort: 'name' })), [beats[0], beats[3], beats[6]]);
  assert.deepEqual(ids(await page({ visibility: 'PUBLIC', sort: 'name' })), [beats[0]]);
  assert.deepEqual(ids(await page({ visibility: 'PRIVATE', loose: 'true', sort: 'name' })), [beats[3], beats[6]]);
  await rejects(page({ folder: foreign.folderId }), 'NOT_FOUND', 404);
  await rejects(page({ folder: `fo-${uuid()}` }), 'NOT_FOUND', 404);
  await rejects(page({ folder: 'x' }), 'INPUT_INVALID', 400);
  await rejects(page({ visibility: 'public' }), 'INPUT_INVALID', 400);

  // Punto amarillo: una puerta ACTIVE y vigente; una revocada o caducada no cuenta.
  const door = async (beatId, expiresAt = null) => {
    const d = `door-${uuid()}`;
    await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version, expires_at) VALUES ($1, $2, 'LINK', 'OPEN', 'LISTEN', $3, 1, $4)", [lib.userId, d, sha(d), expiresAt]);
    await pool.query('INSERT INTO access_door_beats(owner_user_id, door_id, beat_id) VALUES ($1, $2, $3)', [lib.userId, d, beatId]);
  };
  await door(beats[3]); await door(beats[6], new Date(Date.now() - 60_000));
  const all = await page({ sort: 'name', limit: '20' });
  const by = Object.fromEntries(all.items.map((i) => [i.id, i]));
  assert.deepEqual([by[beats[0]].visibility, by[beats[3]].visibility], ['PUBLIC', 'PRIVATE']);
  assert.deepEqual([by[beats[3]].shared, by[beats[6]].shared, by[beats[0]].shared], [true, false, false]);
  assert.equal(by[beats[0]].price, null);
  const one = await m.q.getBeat({ userId: lib.userId, beatId: beats[1] });
  assert.deepEqual(one.folder, { folderId: f.folderId, name: 'Set' });
  assert.equal((await m.q.getBeat({ userId: lib.userId, beatId: beats[0] })).folder, null);

  // Selección de todo lo que cumple el filtro: el conjunto de consulta respeta la carpeta.
  const set = await m.q.createQuerySet({ userId: lib.userId, query: { folder: f.folderId }, consumer: { id: 'sel-1', kind: 'SELECTION' } });
  let step; do { step = await m.q.stepQuerySet({ userId: lib.userId, setId: set.setId }); } while (step.status === 'BUILDING');
  assert.deepEqual([step.status, step.memberCount], ['READY', 5]);
}));
