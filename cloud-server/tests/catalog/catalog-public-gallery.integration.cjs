'use strict';
// Perfiles, @ y galería pública contra PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`). Cada test crea su DB
// efímera. Dobles: insertDoorInTx (escribe la fila de access_doors en la transacción del llamador) e
// issueSharedAccessMany (anota lo que recibe). Sin Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createCursorSigner } = require('../../catalog/cursor.js');
const { createProfiles, resolveHandle } = require('../../catalog/profiles.js');
const { createPublicGallery } = require('../../catalog/public-gallery.js');
const { KEYS, uuid, withDb, auth, nativeLibrary, seedBeats, hdr, rejects, rawSharing } = require('../helpers/catalog-library-lab.cjs');

const insertDoorInTx = async (client, uid, { kind, mode }) => {
  const doorId = `door-${uuid()}`;
  await client.query('INSERT INTO access_doors(owner_user_id, door_id, kind, mode) VALUES ($1, $2, $3, $4)', [uid, doorId, kind, mode]);
  return { doorId, kind, mode };
};
function lab(pool) {
  const libraryTx = createLibraryTx({ pool, authority: auth(pool), variant: 'public-profile' });
  const calls = [];
  const sharedMedia = { issueSharedAccessMany: async (args) => { calls.push(args); return args.items.map((it) => ({ ...it, access: { granted: `${it.beatId}:${it.slotKey}` } })); } };
  return {
    calls,
    profiles: createProfiles({ libraryTx, doorStore: { insertDoorInTx } }),
    gallery: createPublicGallery({ pool, libraryTx, sharedMedia, cursorSigner: createCursorSigner({ keys: KEYS }) }),
  };
}
const setUsername = (pool, lib, username, source) => pool.query('UPDATE users SET username = $2, username_source = $3 WHERE id = $1', [lib.userId, username, source]);
const create = (m, lib, body = {}) => m.profiles.putMine({ ...hdr(lib), ifNoneMatch: '*', ...body });
const hold = (pool, lib, kind, targetId) => pool.query('INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id) VALUES ($1, $2, $3, $4)', [`mh-${uuid()}`, lib.userId, kind, targetId]);
const folderRow = async (pool, lib, visibility, name = `F ${uuid().slice(0, 8)}`) => {
  const id = `fo-${uuid()}`;
  await pool.query('INSERT INTO catalog_folders(user_id, folder_id, name, visibility) VALUES ($1, $2, $3, $4)', [lib.userId, id, name, visibility]);
  return id;
};
const errorOf = async (p) => { try { await p; } catch (e) { return { code: e.code, status: e.status, message: e.message, detail: e.detail }; } return assert.fail('expected a rejection'); };
// Todas las páginas de un listado.
async function allPages(fn, args) {
  const out = []; let cursor; let n = 0;
  do { const page = await fn({ ...args, cursor }); out.push(...page.items); cursor = page.nextCursor; assert.ok(++n < 100, 'paginación sin fin'); } while (cursor);
  return out;
}

// ---------- perfiles y @ ----------

const numberOf = async (pool, lib) => (await pool.query('SELECT member_number AS n FROM users WHERE id = $1', [lib.userId])).rows[0].n;

test('el perfil nace con una puerta PROFILE (OPEN); @ de X tal cual, el resto nombre + 4 cifras; idempotencia y If-Match', () => withDb(async (pool) => {
  const m = lab(pool);
  const X = await nativeLibrary(pool); await setUsername(pool, X, 'PurpX', 'x');
  const G = await nativeLibrary(pool); await setUsername(pool, G, 'purp#4821', 'beatgaler');
  const before = await m.profiles.getMine({ userId: G.userId });
  assert.equal(before.profile, null);
  assert.match(before.suggestion, /^purp[0-9]{4}$/);
  assert.equal((await m.profiles.getMine({ userId: X.userId })).suggestion, 'purpx');

  const h = hdr(X);
  const made = await m.profiles.putMine({ ...h, ifNoneMatch: '*', line: '  Producer · Mexico City ', colors: ['#AABBCC'] });
  assert.equal(made.created, true); assert.equal(made.replay, false);
  assert.deepEqual({ handle: made.profile.handle, xVerified: made.profile.xVerified, version: made.profile.version, line: made.profile.line, colors: made.profile.colors },
    { handle: 'purpx', xVerified: true, version: '1', line: 'Producer · Mexico City', colors: ['#aabbcc'] });
  assert.match(made.profile.profileId, /^pf-/);
  assert.deepEqual({ held: made.profile.held, publicBeats: made.profile.publicBeats, publicFolders: made.profile.publicFolders, next: made.profile.handleChangeAvailableAt },
    { held: false, publicBeats: 0, publicFolders: 0, next: null });
  const doors = (await pool.query('SELECT d.kind, d.mode FROM access_doors d JOIN catalog_public_profiles p ON p.user_id = d.owner_user_id AND p.profile_door_id = d.door_id WHERE d.owner_user_id = $1', [X.userId])).rows;
  assert.deepEqual(doors, [{ kind: 'PROFILE', mode: 'OPEN' }]);
  // Repetición idempotente; misma clave con otro cuerpo → 409; crear otra vez → VERSION_CONFLICT; If-Match viejo → VERSION_CONFLICT.
  const again = await m.profiles.putMine({ ...h, ifNoneMatch: '*', line: '  Producer · Mexico City ', colors: ['#AABBCC'] });
  assert.equal(again.replay, true); assert.equal(again.profile.profileId, made.profile.profileId);
  await rejects(m.profiles.putMine({ ...h, ifNoneMatch: '*', line: 'other' }), 'IDEMPOTENCY_MISMATCH', 409);
  await rejects(create(m, X), 'VERSION_CONFLICT', 409);
  await rejects(m.profiles.putMine({ ...hdr(X), ifMatch: 'W/"p-9"', line: 'x' }), 'VERSION_CONFLICT', 409);
  const edited = await m.profiles.putMine({ ...hdr(X), ifMatch: 'W/"p-1"', line: 'Beats' });
  assert.equal(edited.profile.version, '2'); assert.equal(edited.profile.line, 'Beats');
  // El @ que es su usuario de X no se cambia.
  const locked = await errorOf(m.profiles.putMine({ ...hdr(X), ifMatch: 'W/"p-2"', handle: 'other1234' }));
  assert.deepEqual([locked.code, locked.status, locked.detail.reason], ['INPUT_INVALID', 400, 'HANDLE_LOCKED']);
  const same = await m.profiles.putMine({ ...hdr(X), ifMatch: 'W/"p-2"', line: 'Beats' });
  assert.equal(same.profile.version, '2', 'sin cambios no sube la versión');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM access_doors WHERE owner_user_id = $1', [X.userId])).rows[0].n, 1, 'una sola puerta');

  assert.equal(before.suggestion, 'purp4821', 'las 4 cifras son las de la cuenta');
  const g = await create(m, G);
  assert.equal(g.profile.handle, 'purp4821'); assert.equal(g.profile.xVerified, false);
  assert.equal((await m.profiles.getMine({ userId: G.userId })).profile.handle, g.profile.handle);
}));

test('@ tomado (otro perfil o el username de otra cuenta), reservado o sin las 4 cifras de la cuenta; checkHandle; cambio cada 30 días sin reserva del viejo; retirada', () => withDb(async (pool) => {
  const m = lab(pool);
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool); const R = await nativeLibrary(pool);
  // A y B tienen las mismas 4 cifras (las de su nombre de usuario), así uno puede pedir el @ que deja el otro; C tiene otras.
  await setUsername(pool, A, 'aaa#1234', 'beatgaler'); await setUsername(pool, B, 'bbb#1234', 'beatgaler');
  const C = await nativeLibrary(pool); await setUsername(pool, C, 'ccc#0042', 'beatgaler');
  await setUsername(pool, R, 'Taken1234', 'beatgaler');
  for (const handle of ['first0042', 'first9999']) {
    const digits = await errorOf(create(m, A, { handle }));
    assert.deepEqual([digits.code, digits.status, digits.detail.reason], ['INPUT_INVALID', 400, 'HANDLE_DIGITS'], handle);
  }
  assert.equal((await m.profiles.getMine({ userId: A.userId })).profile, null, 'un @ con otras cifras no crea el perfil');
  await rejects(create(m, A, { handle: 'taken1234' }), 'HANDLE_UNAVAILABLE', 409);
  await rejects(create(m, A, { handle: 'purp' }), 'INPUT_INVALID', 400);
  assert.deepEqual(await m.profiles.checkHandle({ userId: B.userId, handle: '@Taken1234' }), { handle: 'taken1234', available: false });
  await rejects(m.profiles.checkHandle({ userId: B.userId, handle: 'purp' }), 'INPUT_INVALID', 400);
  const X = await nativeLibrary(pool); await setUsername(pool, X, 'admin', 'x');
  await rejects(create(m, X, { handle: 'admin' }), 'HANDLE_UNAVAILABLE', 409); // reservado: igual que tomado
  assert.notEqual((await create(m, X)).profile.handle, 'admin');

  const a = await create(m, A, { handle: 'first1234' });
  assert.equal(a.profile.handle, 'first1234');
  assert.deepEqual(await m.profiles.checkHandle({ userId: A.userId, handle: 'first1234' }), { handle: 'first1234', available: true }, 'el suyo cuenta como libre');
  assert.deepEqual(await m.profiles.checkHandle({ userId: B.userId, handle: 'first1234' }), { handle: 'first1234', available: false });
  await rejects(create(m, B, { handle: 'FIRST1234' }), 'HANDLE_UNAVAILABLE', 409);

  // Las 4 cifras no cambian nunca: ni al cambiar de nombre, ni para tomar el @ libre de otro.
  const digits = await errorOf(m.profiles.putMine({ ...hdr(A), ifMatch: 'W/"p-1"', handle: 'second0042' }));
  assert.deepEqual([digits.code, digits.detail.reason], ['INPUT_INVALID', 'HANDLE_DIGITS']);
  await rejects(m.profiles.checkHandle({ userId: C.userId, handle: 'free1234' }), 'INPUT_INVALID', 400);
  assert.deepEqual(await m.profiles.checkHandle({ userId: C.userId, handle: 'free0042' }), { handle: 'free0042', available: true });
  assert.equal((await m.profiles.getMine({ userId: A.userId })).profile.handle, 'first1234');
  // Primer cambio libre; el viejo queda libre al momento (sin reserva de 90 días) y el siguiente cambio espera 30 días.
  const changed = await m.profiles.putMine({ ...hdr(A), ifMatch: 'W/"p-1"', handle: 'second1234' });
  assert.equal(changed.profile.handle, 'second1234'); assert.equal(changed.profile.version, '2');
  assert.ok(Date.parse(changed.profile.handleChangeAvailableAt) > Date.now() + 29 * 86400e3);
  assert.equal((await resolveHandle(pool, 'first1234')).handle, 'second1234', 'el @ que dejó sigue llevando a él (0129)');
  assert.equal((await create(m, B, { handle: 'first1234' })).profile.handle, 'first1234', 'otro usuario toma el @ viejo al momento');
  assert.equal((await pool.query("SELECT catalog_handle_owner('first1234') AS u")).rows[0].u, B.userId, 'y entonces lleva a quien lo tiene ahora');
  const cool = await errorOf(m.profiles.putMine({ ...hdr(A), ifMatch: 'W/"p-2"', handle: 'third1234' }));
  assert.equal(cool.code, 'HANDLE_CHANGE_COOLDOWN'); assert.equal(cool.status, 429);
  assert.equal(cool.detail.retryAt, changed.profile.handleChangeAvailableAt);
  assert.equal((await m.profiles.putMine({ ...hdr(A), ifMatch: 'W/"p-2"', line: 'only line' })).profile.version, '3', 'la línea no espera');
  await pool.query("UPDATE catalog_public_profiles SET handle_changed_at = now() - interval '31 days' WHERE user_id = $1", [A.userId]);
  assert.equal((await m.profiles.putMine({ ...hdr(A), ifMatch: 'W/"p-3"', handle: 'third1234' })).profile.handle, 'third1234');

  // Con una retirada PROFILE activa no se cambia el @.
  await pool.query("UPDATE catalog_public_profiles SET handle_changed_at = NULL WHERE user_id = $1", [B.userId]);
  const bp = (await m.profiles.getMine({ userId: B.userId })).profile;
  await hold(pool, B, 'PROFILE', bp.profileId);
  assert.equal((await m.profiles.getMine({ userId: B.userId })).profile.held, true);
  await rejects(m.profiles.putMine({ ...hdr(B), ifMatch: `W/"p-${bp.version}"`, handle: 'fourth1234' }), 'PROFILE_HELD', 409);
}));

test('dos altas simultáneas del mismo @ en PostgreSQL → gana una', () => withDb(async (pool) => {
  const m = lab(pool);
  const libs = [];
  // Las tres cuentas tienen las mismas 4 cifras: las tres pueden pedir «same1234».
  for (let i = 0; i < 3; i++) { libs.push(await nativeLibrary(pool)); await setUsername(pool, libs[i], `race${i}#1234`, 'beatgaler'); }
  const results = await Promise.allSettled(libs.map((lib) => create(m, lib, { handle: 'same1234' })));
  const won = results.filter((r) => r.status === 'fulfilled');
  assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.reason?.code ?? 'ok')));
  for (const r of results.filter((x) => x.status === 'rejected')) assert.equal(r.reason.code, 'HANDLE_UNAVAILABLE');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_public_profiles WHERE handle = 'same1234'")).rows[0].n, 1);
}));

// ---------- galería pública ----------

test('orden estable con una publicación nueva entre páginas; carpetas y sus beats; cursor de otro perfil; acceso solo a lo público; 404 idéntico', () => withDb(async (pool) => {
  const m = lab(pool);
  const A = await nativeLibrary(pool); const B = await nativeLibrary(pool);
  const ids = await seedBeats(pool, A, 8, { prefix: 'a' });
  await pool.query("UPDATE catalog_beats SET rating_display = 4 WHERE user_id = $1 AND generation_id = $2 AND beat_id IN ('a004', 'a006')", [A.userId, A.generationId]);
  await seedBeats(pool, B, 1, { prefix: 'z' });
  const handle = (await create(m, A)).profile.handle;
  const hb = (await create(m, B)).profile.handle;
  const empty = await m.gallery.profile({ handle });
  assert.equal(empty.profile.handle, handle);
  assert.equal(empty.profile.publicBeats, 0);
  assert.equal(empty.profile.publicFolders, 0);

  for (const id of ids.slice(0, 5)) await rawSharing(pool, A, id, 'PUBLIC'); // a000 … a004, cada uno en su sentencia (published_at crece)
  const pf = await folderRow(pool, A, 'PUBLIC', 'Live');
  await rawSharing(pool, A, ids[5], 'PUBLIC', pf); await rawSharing(pool, A, ids[6], 'PUBLIC', pf);
  await rawSharing(pool, A, ids[7], 'PRIVATE');
  await folderRow(pool, A, 'PUBLIC', 'Empty'); // pública sin beats: no sale
  await rawSharing(pool, B, 'z000', 'PUBLIC');

  const prof = await m.gallery.profile({ handle: `@${handle.toUpperCase()}`, viewerId: B.userId });
  assert.deepEqual(prof.profile, { handle, number: await numberOf(pool, A), line: '', colors: [], xVerified: false, publicBeats: 7, publicFolders: 1 });
  assert.deepEqual(prof.viewer, { isOwner: false });
  assert.equal((await m.gallery.profile({ handle, viewerId: A.userId })).viewer.isOwner, true);

  const p1 = await m.gallery.beats({ handle, limit: 2 });
  assert.deepEqual(p1.items.map((b) => b.beatId), ['a004', 'a003']);
  assert.deepEqual(Object.keys(p1.items[0]).sort(), ['artwork', 'beatId', 'bpm', 'color', 'color2', 'key', 'name', 'owner', 'price', 'publishedOn', 'tags']);
  assert.ok(p1.items.every((b) => !('rating' in b)), 'las estrellas son personales: nunca en lo público');
  assert.deepEqual(p1.items[0].owner, { handle }); assert.match(p1.items[0].publishedOn, /^\d{4}-\d{2}-\d{2}$/);
  await rawSharing(pool, A, ids[7], 'PUBLIC'); // nueva publicación entre páginas: sale arriba, no en las siguientes
  const rest = [];
  for (let c = p1.nextCursor; c;) { const p = await m.gallery.beats({ handle, limit: 2, cursor: c }); rest.push(...p.items.map((b) => b.beatId)); c = p.nextCursor; }
  assert.deepEqual(rest, ['a002', 'a001', 'a000']);
  assert.deepEqual((await m.gallery.beats({ handle })).items.map((b) => b.beatId), ['a007', 'a004', 'a003', 'a002', 'a001', 'a000'], 'los de carpeta no están sueltos');
  await rejects(m.gallery.beats({ handle, limit: 3, cursor: p1.nextCursor }), 'CURSOR_INVALID', 400); // otra petición
  await rejects(m.gallery.beats({ handle: hb, limit: 2, cursor: p1.nextCursor }), 'CURSOR_INVALID', 400); // otro perfil
  await rejects(m.gallery.beats({ handle, limit: 2, tag: 't0', cursor: p1.nextCursor }), 'CURSOR_INVALID', 400);

  const tagged = await m.gallery.beats({ handle, tag: ' T1 ' });
  assert.deepEqual(tagged.items.map((b) => b.beatId), ['a007', 'a005', 'a003', 'a001'], 'con tag: también los de carpetas');
  // Buscador del perfil (q): nombre, tonalidad, BPM o tag, en todos los públicos (también los de carpeta); el cursor lleva la búsqueda.
  assert.deepEqual((await m.gallery.beats({ handle, q: ' Beat 006 ' })).items.map((b) => b.beatId), ['a006'], 'q: también los de carpetas');
  assert.deepEqual((await m.gallery.beats({ handle, q: '96' })).items.map((b) => b.beatId), ['a006'], 'q por BPM');
  assert.deepEqual((await m.gallery.beats({ handle, q: 'T1', tag: 't1' })).items.map((b) => b.beatId), ['a007', 'a005', 'a003', 'a001'], 'q y tag juntos');
  assert.deepEqual((await m.gallery.beats({ handle, q: 'beat 00%' })).items, [], 'los comodines de LIKE son texto');
  assert.deepEqual((await m.gallery.beats({ handle: hb, q: 'beat 006' })).items, [], 'solo los beats de ese perfil');
  const q1 = await m.gallery.beats({ handle, q: 'beat', limit: 3 });
  assert.deepEqual(q1.items.map((b) => b.beatId), ['a007', 'a006', 'a005']);
  assert.deepEqual((await m.gallery.beats({ handle, q: 'beat', limit: 3, cursor: q1.nextCursor })).items.map((b) => b.beatId), ['a004', 'a003', 'a002']);
  await rejects(m.gallery.beats({ handle, q: 'other', limit: 3, cursor: q1.nextCursor }), 'CURSOR_INVALID', 400);
  await rejects(m.gallery.beats({ handle, q: 'x'.repeat(101) }), 'INPUT_INVALID', 400);
  assert.deepEqual((await m.gallery.tags({ handle })).tags, [{ label: 't0', count: 4 }, { label: 't1', count: 4 }]);

  const folders = await m.gallery.folders({ handle });
  assert.deepEqual(folders, { items: [{ folderId: pf, name: 'Live', beatCount: 2, coverBeatIds: ['a006', 'a005'] }], nextCursor: null });
  assert.deepEqual((await m.gallery.folder({ handle, folderId: pf })).folder.beatCount, 2);
  assert.deepEqual((await m.gallery.folderBeats({ handle, folderId: pf, limit: 1 })).items.map((b) => b.beatId), ['a006']);
  const fp = await m.gallery.folderBeats({ handle, folderId: pf, limit: 1 });
  assert.equal('rating' in fp.items[0], false);
  assert.deepEqual((await m.gallery.folderBeats({ handle, folderId: pf, limit: 1, cursor: fp.nextCursor })).items.map((b) => b.beatId), ['a005']);
  await rejects(m.gallery.beats({ handle, limit: 1, cursor: fp.nextCursor }), 'CURSOR_INVALID', 400);
  const detail = (await m.gallery.beat({ handle, beatId: 'a006' })).beat;
  assert.equal(detail.beatId, 'a006');
  assert.equal('rating' in detail, false);

  // Acceso: solo los que salen llegan a sharedMedia; el dueño no entra por aquí.
  const acc = await m.gallery.access({ handle, viewerId: B.userId, items: [{ beatId: 'a004', slotKey: 'MASTER' }, { beatId: 'z000', slotKey: 'ARTWORK' }, { beatId: 'nope', slotKey: 'ARTWORK' }] });
  assert.deepEqual(acc.items.map((x) => x.access && x.access.granted), ['a004:MASTER', null, null]);
  assert.deepEqual(m.calls.at(-1), { viewerId: B.userId, ownerId: A.userId, items: [{ beatId: 'a004', slotKey: 'MASTER' }], doorToken: null });
  await rejects(m.gallery.access({ handle, viewerId: A.userId, items: [{ beatId: 'a004', slotKey: 'ARTWORK' }] }), 'NOT_FOUND', 404);

  // 404 idéntico: desconocido, reservado y retirado; un @ viejo tampoco resuelve (sin historial).
  const ref = await errorOf(m.gallery.profile({ handle: 'nobody1234' }));
  assert.equal(ref.status, 404);
  assert.deepEqual(await errorOf(m.gallery.profile({ handle: 'gallery' })), ref);
  await hold(pool, A, 'PROFILE', (await m.profiles.getMine({ userId: A.userId })).profile.profileId);
  for (const call of [() => m.gallery.profile({ handle }), () => m.gallery.beats({ handle }), () => m.gallery.tags({ handle }), () => m.gallery.folders({ handle }),
    () => m.gallery.beat({ handle, beatId: 'a004' }), () => m.gallery.folder({ handle, folderId: pf }), () => m.gallery.folderBeats({ handle, folderId: pf }),
    () => m.gallery.access({ handle, viewerId: B.userId, items: [{ beatId: 'a004', slotKey: 'ARTWORK' }] })]) {
    assert.deepEqual(await errorOf(call()), ref);
  }
  assert.equal(await resolveHandle(pool, handle), null);
  assert.equal((await m.profiles.getMine({ userId: A.userId })).profile.publicBeats, 0, 'el dueño ve lo mismo que un visitante');
}));

// Prueba de propiedades. Estados al azar (privado, público, papelera, purgado, retirada de beat, de carpeta o de perfil, carpeta pública o
// privada, @ cambiado) y, en CADA lectura pública, nada de un beat que no sale: ni id, ni nombre, ni tag, ni recuento, ni portada, ni acceso.
// El modelo esperado se calcula aquí, sin el predicado: quitar cualquier parte del predicado hace fallar la prueba.
test('propiedades — ninguna lectura pública deja ver un beat que no sale', () => withDb(async (pool) => {
  const m = lab(pool);
  let seed = 0x5eed;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const viewer = await nativeLibrary(pool);
  let visibleRounds = 0;
  for (let round = 0; round < 6; round++) {
    const lib = await nativeLibrary(pool);
    const prefix = `r${round}x`;
    const N = 12;
    const ids = await seedBeats(pool, lib, N, { prefix });
    const trashIds = await seedBeats(pool, lib, 2, { prefix: `${prefix}t`, state: 'TRASH' });
    for (const id of ids) await pool.query("INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1, $2, $3, 1, $4, $4, $4)", [lib.userId, lib.generationId, id, `own-${id}`]);
    let handle = (await create(m, lib)).profile.handle;
    const folders = [];
    for (let i = 0; i < 3; i++) folders.push({ id: await folderRow(pool, lib, rnd(2) ? 'PUBLIC' : 'PRIVATE'), held: false });
    const beats = new Map();
    for (const id of ids) {
      const kind = rnd(5); // 0 sin fila, 1 privado suelto, 2 público suelto, 3-4 en carpeta (con su visibilidad)
      const f = kind >= 3 ? folders[rnd(folders.length)] : null;
      const privacy = f ? (await pool.query('SELECT visibility FROM catalog_folders WHERE folder_id = $1', [f.id])).rows[0].visibility : kind === 2 ? 'PUBLIC' : 'PRIVATE';
      if (kind !== 0) await rawSharing(pool, lib, id, privacy, f ? f.id : null);
      beats.set(id, { active: true, privacy: kind === 0 ? 'PRIVATE' : privacy, folder: f, held: false });
    }
    for (const id of trashIds) { await rawSharing(pool, lib, id, 'PUBLIC'); beats.set(id, { active: false, privacy: 'PUBLIC', folder: null, held: false }); }
    const orphan = `${prefix}gone`; // purgado: fila de compartir PUBLIC sin beat
    await rawSharing(pool, lib, orphan, 'PUBLIC'); beats.set(orphan, { active: false, privacy: 'PUBLIC', folder: null, held: false });
    for (let i = 0; i < 2; i++) { const id = ids[rnd(N)]; if (!beats.get(id).held) { await hold(pool, lib, 'BEAT', id); beats.get(id).held = true; } }
    if (rnd(2)) { const f = folders[rnd(folders.length)]; await hold(pool, lib, 'FOLDER', f.id); f.held = true; }
    const profileHeld = round === 4;
    if (profileHeld) await hold(pool, lib, 'PROFILE', (await m.profiles.getMine({ userId: lib.userId })).profile.profileId);
    let oldHandle = null;
    if (round % 2 === 1) { // @ cambiado: el viejo deja de resolver al momento
      oldHandle = handle;
      const p = (await m.profiles.getMine({ userId: lib.userId })).profile;
      if (!p.held) handle = (await m.profiles.putMine({ ...hdr(lib), ifMatch: `W/"p-${p.version}"`, handle: `moved${round}${handle.slice(-4)}` })).profile.handle;
      else oldHandle = null;
    }

    // Modelo esperado, sin SQL de visibilidad.
    const out = (id) => { const b = beats.get(id); return b.active && b.privacy === 'PUBLIC' && !b.held && !(b.folder && b.folder.held) && !profileHeld; };
    const visible = [...beats.keys()].filter(out);
    const hiddenIds = [...beats.keys()].filter((id) => !out(id));
    const visibleFolders = folders.filter((f) => !f.held && !profileHeld && visible.some((id) => beats.get(id).folder === f));
    const discoverable = visible.length > 0;
    const people = require('../../catalog/social-profiles');
    const query = { q: handle, after: null, limit: 60, excludeIds: [] };
    const discovered = (await people.searchDiscoverable(pool, query)).cards.find(c => c.userId === lib.userId);
    assert.equal(!!discovered, discoverable);
    if (discovered) assert.deepEqual((await people.loadUserCards(pool, [lib.userId])).get(lib.userId), discovered);
    assert.ok(!(await people.searchDiscoverable(pool, { ...query, excludeIds: [lib.userId] })).cards.some(c => c.userId === lib.userId));
    const ordered = async (list) => (list.length ? (await pool.query(`SELECT beat_id FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])
      ORDER BY published_at DESC, beat_id COLLATE "C" DESC`, [lib.userId, list])).rows.map((r) => r.beat_id) : []);

    const seen = [];
    const record = (x) => { seen.push(JSON.stringify(x)); return x; };
    if (oldHandle) assert.equal((await errorOf(m.gallery.profile({ handle: oldHandle }))).status, 404);
    if (profileHeld) {
      for (const call of [() => m.gallery.profile({ handle }), () => m.gallery.beats({ handle }), () => m.gallery.tags({ handle }), () => m.gallery.folders({ handle }),
        () => m.gallery.access({ handle, viewerId: viewer.userId, items: [{ beatId: ids[0], slotKey: 'ARTWORK' }] })]) assert.equal((await errorOf(call())).status, 404, `round ${round}`);
      continue;
    }
    if (discoverable) visibleRounds++;
    const prof = record(await m.gallery.profile({ handle }));
    assert.equal(prof.profile.publicBeats, visible.length, `round ${round}`);
    assert.equal(prof.profile.publicFolders, visibleFolders.length, `round ${round}`);
    const loose = record(await allPages(m.gallery.beats, { handle, limit: 5 })).map((b) => b.beatId);
    assert.deepEqual(loose, await ordered(visible.filter((id) => !beats.get(id).folder)), `round ${round} sueltos`);
    const tags = record(await m.gallery.tags({ handle })).tags;
    assert.deepEqual(tags.filter((t) => t.label.startsWith('own-')).map((t) => t.label.slice(4)).sort(), [...visible].filter((id) => ids.includes(id)).sort(), `round ${round} tags`);
    assert.equal(tags.filter((t) => /^t[01]$/.test(t.label)).reduce((s, t) => s + t.count, 0), visible.filter((id) => ids.includes(id)).length);
    for (const id of [...beats.keys()]) {
      if (out(id)) {
        assert.equal(record(await m.gallery.beat({ handle, beatId: id })).beat.beatId, id);
        assert.deepEqual(record(await m.gallery.beats({ handle, tag: `own-${id}` })).items.map((b) => b.beatId), ids.includes(id) ? [id] : []);
      } else {
        assert.equal((await errorOf(m.gallery.beat({ handle, beatId: id }))).status, 404, `round ${round} beat ${id}`);
        if (ids.includes(id)) assert.deepEqual((await m.gallery.beats({ handle, tag: `own-${id}` })).items, []);
      }
    }
    const fl = record(await m.gallery.folders({ handle })).items;
    assert.deepEqual(fl.map((f) => f.folderId).sort(), visibleFolders.map((f) => f.id).sort(), `round ${round} carpetas`);
    for (const f of folders) {
      const inside = await ordered(visible.filter((id) => beats.get(id).folder === f));
      if (visibleFolders.includes(f)) {
        const dto = record(await m.gallery.folder({ handle, folderId: f.id })).folder;
        assert.equal(dto.beatCount, inside.length);
        assert.deepEqual(dto.coverBeatIds, inside.slice(0, 12), "hasta 12 candidatas en el orden del dueño");
        assert.deepEqual(record(await allPages(m.gallery.folderBeats, { handle, folderId: f.id, limit: 2 })).map((b) => b.beatId), inside);
      } else {
        assert.equal((await errorOf(m.gallery.folder({ handle, folderId: f.id }))).status, 404);
        assert.equal((await errorOf(m.gallery.folderBeats({ handle, folderId: f.id }))).status, 404);
      }
    }
    const asked = [...beats.keys()].slice(0, 48).map((beatId) => ({ beatId, slotKey: 'ARTWORK' }));
    const calls = m.calls.length;
    const acc = await m.gallery.access({ handle, viewerId: viewer.userId, items: asked });
    record(acc.items.filter((x) => x.access)); // la respuesta repite lo pedido; lo que no sale vuelve con access null
    assert.deepEqual(acc.items.filter((x) => x.access).map((x) => x.beatId).sort(), visible.slice().sort());
    assert.deepEqual((m.calls[calls]?.items ?? []).map((x) => x.beatId).sort(), visible.slice().sort(), 'a S3 solo llega lo que sale');
    // Ningún dato de un beat que no sale en ninguna respuesta, ni el id del dueño.
    const text = seen.join('\n');
    for (const id of hiddenIds) {
      assert.ok(!text.includes(`"${id}"`), `round ${round}: ${id} aparece`);
      assert.ok(!text.includes(`own-${id}`), `round ${round}: tag de ${id} aparece`);
      if (ids.includes(id)) assert.ok(!text.includes(`${prefix.toUpperCase()} beat ${id.slice(-3)}`), `round ${round}: nombre de ${id} aparece`);
    }
    assert.ok(!text.includes(`"${lib.userId}"`), 'nunca el id del dueño');
  }
  assert.ok(visibleRounds >= 3, `la semilla deja perfiles visibles que comprobar (${visibleRounds})`);
}));
