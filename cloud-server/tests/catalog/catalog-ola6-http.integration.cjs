'use strict';
// Ola 6 — historial y Cowork por HTTP contra PostgreSQL real aislado (suite integration de scripts/catalog-check.cjs): el router del
// catálogo sobre los servicios que arma catalog-assembly.assembleOla6 con las puertas reales (shared-media.buildDoors) y el Inbox real.
// Las peticiones entran a la aplicación Express en el mismo proceso, sin socket (la política de red de la suite solo deja PostgreSQL).
// Recorrido: el dueño invita a un amigo → el amigo acepta → lee el beat (ETag) y lo edita con If-Match → una edición con la versión
// vieja falla sin mezclar → el dueño ve el historial con el colaborador como autor → el colaborador lo ve por su permiso y pone sus propias
// estrellas (decisión del propietario, 19-dic-2026) → el dueño restaura → el beat vuelve al estado archivado. Segundo recorrido: el
// colaborador también restaura por su permiso (decisión del propietario, 19-dic-2026), salvo la puntuación del dueño.
// Subidas sembradas como el navegador (Direct B sobre el Telegram FAKE). Etiqueta FAKE: sin proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const lab = require('../helpers/catalog-copies-lab.cjs');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const { createCatalogRouter } = require('../../catalog/routes.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const { buildDoors } = require('../../catalog/shared-media.js');
const { assembleOla6 } = require('../../catalog-assembly.js');
const { createInbox } = require('../../social/inbox.js');
const { catalogLimits } = require('../../access-runtime.js');

const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();

const SESSION = 'a'.repeat(64);
const catalogConfig = Object.freeze({ historyEnabled: true, coworkEnabled: true, socialEnabled: true, doorsEnabled: true });
const userOf = (req) => (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || null;
const authenticate = (req, res) => {
  const id = userOf(req);
  if (!id) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return { id };
};
const getActor = (req) => { const id = userOf(req); return id ? { userId: id, sessionHash: SESSION } : null; };

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 10 });
  try {
    await mig.applyMigrations(pool);
    await lab.prepareLab(pool);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}

// El Cloud del catálogo con todo real salvo la sesión (el token es el id del usuario) y el plan (sin límites comerciales).
function cloud(pool, m, { resolveAccess = async () => catalogLimits(null) } = {}) {
  const keyring = testKeyring();
  const doors = buildDoors({ catalogConfig, enabled: true, pool, authority: m.a, fileKeys: m.fileKeys, keyring, resolveAccess });
  const social = { inbox: createInbox({ pool }) };
  const { history, cowork } = assembleOla6({ pool, authority: m.a, catalogConfig, fileKeys: m.fileKeys, keyring, queries: m.q, doors, social, resolveAccess });
  assert.ok(history && cowork, 'assembled with the flags on');
  // La galería con Cowork encendido (galería mixta y carpeta compartida abierta), como la monta el Cloud.
  const q = queries.createCatalogQueries({ pool, authority: m.a, catalogConfig, resolveAccess, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const app = express();
  app.use(createCatalogRouter({ authority: m.a, queries: q, commands: m.cmd, doors, social, history, cowork, authenticate, getActor }));
  const inject = (method, url, headers, body) => new Promise((resolve, reject) => {
    const req = new http.IncomingMessage(new net.Socket());
    Object.assign(req, { method, url, headers, body });
    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      const sent = res.getHeaders();
      resolve({ status: res.statusCode, headers: { get: (name) => (sent[name] === undefined ? null : String(sent[name])) }, text: Buffer.concat(chunks).toString('utf8') });
      return res;
    };
    app(req, res, reject);
  });
  // as: el usuario de la sesión. lib: la biblioteca cuya era y época lleva la orden (la del dueño también para el colaborador).
  let orderSeq = 0;
  return async (method, p, { as, lib = null, headers = {}, body } = {}) => {
    const order = lib ? { 'idempotency-key': `http-${++orderSeq}`, 'x-catalog-era': lib.era, 'x-catalog-epoch': lib.epoch } : {};
    const res = await inject(method, `/catalog/v1${p}`, { authorization: `Bearer ${as}`, ...order, ...headers }, body === undefined ? undefined : JSON.parse(JSON.stringify(body)));
    return { ...res, body: JSON.parse(res.text) };
  };
}
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text); return r; };

test('Ola 6 por HTTP: invitar → aceptar → el colaborador edita con If-Match → el dueño ve el historial y restaura', () => withDb(async (pool) => {
  const owner = await lab.nativeLibrary(pool);
  const guest = await lab.nativeLibrary(pool);
  const stranger = await lab.nativeLibrary(pool);
  const m = lab.modules(pool);
  const beatId = await lab.seedBeat(pool, m, owner, 'Night');
  await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES (least($1::text,$2::text),greatest($1::text,$2::text))', [owner.userId, guest.userId]);
  const call = cloud(pool, m);

  const caps = ok(await call('GET', '/context', { as: owner.userId })).body.capabilities;
  assert.deepEqual([caps.history, caps.cowork], [true, true]);
  const start = ok(await call('GET', `/beats/${encodeURIComponent(beatId)}`, { as: owner.userId })).body.version;
  const beatPath = encodeURIComponent(beatId);

  // ----- solo carpetas (decisión del propietario, 19-dic-2026): un beat suelto se rechaza; el beat se comparte por su carpeta -----
  const single = await call('POST', '/cowork/invites', { as: owner.userId, lib: owner, body: { friendId: guest.userId, beatId } });
  assert.deepEqual([single.status, single.body.code, single.body.detail.reason], [400, 'INPUT_INVALID', 'SCOPE_FOLDER_ONLY']);
  assert.equal((await call('POST', '/cowork/links', { as: owner.userId, lib: owner, body: { beatId } })).body.detail.reason, 'SCOPE_FOLDER_ONLY');
  const folderId = `fo-${crypto.randomUUID()}`;
  await pool.query('INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)', [owner.userId, folderId, 'Night folder']);
  await pool.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) VALUES ($1, $2, 'PRIVATE', $3)", [owner.userId, beatId, folderId]);

  // ----- el dueño invita; el cuerpo no elige quién invita -----
  const invited = ok(await call('POST', '/cowork/invites', { as: owner.userId, lib: owner, body: { friendId: guest.userId, folderId, userId: stranger.userId } }), 201);
  const { grantId } = invited.body;
  assert.deepEqual([invited.body.state, invited.body.version], ['PENDING', '1']);
  assert.equal((await pool.query('SELECT user_id FROM catalog_cowork WHERE grant_id = $1', [grantId])).rows[0].user_id, owner.userId);

  // ----- el amigo lo ve, con la era y la época de la biblioteca del dueño, y acepta con If-Match -----
  const [received] = ok(await call('GET', '/cowork?side=received', { as: guest.userId })).body.items;
  assert.deepEqual([received.grantId, received.ownerId, received.era, received.epoch], [grantId, owner.userId, owner.era, owner.epoch]);
  const ownerLib = { era: received.era, epoch: received.epoch };
  assert.equal((await call('POST', `/cowork/${grantId}/accept`, { as: stranger.userId, lib: ownerLib, headers: { 'if-match': '"1"' } })).status, 404, 'not their invitation');
  assert.equal((await call('POST', `/cowork/${grantId}/accept`, { as: guest.userId, lib: ownerLib })).status, 428, 'If-Match is required');
  const accepted = ok(await call('POST', `/cowork/${grantId}/accept`, { as: guest.userId, lib: ownerLib, headers: { 'if-match': '"1"' } }));
  assert.deepEqual([accepted.body.state, accepted.body.version], ['ACTIVE', '2']);

  // ----- la carpeta compartida sale junto a las del amigo y se abre en su galería (GET /beats?shared=only&grant=) -----
  const shared = ok(await call('GET', '/cowork/folders', { as: guest.userId })).body.items;
  assert.deepEqual(shared.map((f) => [f.grantId, f.folderId, f.name, f.beatCount, f.owner.userId]), [[grantId, folderId, 'Night folder', 1, owner.userId]]);
  assert.deepEqual(ok(await call('GET', '/cowork/folders', { as: stranger.userId })).body.items, []);
  const opened = ok(await call('GET', `/beats?shared=only&grant=${grantId}`, { as: guest.userId })).body;
  assert.deepEqual([opened.items.map((b) => [b.id, b.grant.grantId]), opened.totalShared], [[[beatId, grantId]], 1]);
  const plainGallery = ok(await call('GET', '/beats?loose=true', { as: guest.userId })).body;
  assert.equal(plainGallery.items.some((b) => b.owner), false, 'the plain Gallery never shows it loose');

  // ----- el colaborador lee el beat del dueño: su versión como ETag fuerte, la del permiso y sus posiciones -----
  const listed = ok(await call('GET', `/cowork/${grantId}/beats`, { as: guest.userId })).body;
  assert.deepEqual([listed.grantVersion, listed.ownerId, listed.items.map((b) => b.beatId)], ['2', owner.userId, [beatId]]);
  assert.deepEqual(listed.items[0].slots.map((s) => s.slotKey), ['FILES:0', 'MASTER']);
  assert.equal(Object.hasOwn(listed.items[0].metadata, 'rating'), false, 'never the owner rating');
  const read = ok(await call('GET', `/cowork/${grantId}/beats/${beatPath}`, { as: guest.userId }));
  assert.equal(read.headers.get('etag'), `"${start}"`);
  assert.equal(read.body.beat.metadata.name, 'Night');
  assert.equal((await call('GET', `/cowork/${grantId}/beats/${beatPath}`, { as: stranger.userId })).status, 404, 'someone else gets the same 404');

  // ----- el colaborador edita con If-Match; una segunda edición con la versión vieja falla sin mezclar -----
  const edit = (ifMatch, patch) => call('PATCH', `/cowork/${grantId}/beats/${beatPath}`, { as: guest.userId, lib: ownerLib, headers: { 'if-match': ifMatch },
    body: { grantVersion: '2', patch, userId: owner.userId } });
  const patched = ok(await edit(read.headers.get('etag'), { name: 'Night (guest)', tags: ['night'] }));
  const edited = String(BigInt(start) + 1n);
  assert.deepEqual([patched.body.version, patched.body.noop, patched.headers.get('etag')], [edited, false, `"${edited}"`]);
  const stale = await edit(`"${start}"`, { name: 'Lost update' });
  assert.deepEqual([stale.status, stale.body.code], [409, 'VERSION_CONFLICT']);
  assert.equal((await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body.name, 'Night (guest)');
  assert.equal((await edit(`"${edited}"`, { rating: 5 })).status, 400, 'the collaborator never rates');
  const audit = await pool.query('SELECT actor_id FROM catalog_edit_audit WHERE user_id = $1 AND beat_id = $2 ORDER BY to_version', [owner.userId, beatId]);
  assert.deepEqual(audit.rows.map((r) => r.actor_id), [guest.userId], 'the author is the session user, not the body');

  // ----- el dueño ve el historial -----
  const history = ok(await call('GET', `/beats/${beatPath}/history`, { as: owner.userId }));
  assert.equal(history.headers.get('etag'), `"${edited}"`);
  assert.equal(history.body.currentVersion, edited);
  assert.equal(history.body.currentActor, guest.userId, 'the Current row names who made it');
  const [snapshot] = history.body.items;
  assert.deepEqual([history.body.items.length, snapshot.version, snapshot.changed.fields.sort()], [1, start, ['name', 'tags']]);
  const detail = ok(await call('GET', `/beats/${beatPath}/history/${snapshot.historyId}`, { as: owner.userId })).body;
  assert.deepEqual([detail.metadata.name, detail.metadata.tags], ['Night', ['drill']]);

  // ----- decisión del propietario (2026-12-19): el colaborador ve el historial por su permiso; nunca por las rutas del dueño -----
  assert.equal((await call('GET', `/beats/${beatPath}/history`, { as: guest.userId })).status, 404, 'never through the owner routes');
  const hist = `/cowork/${grantId}/beats/${beatPath}/history`;
  const seen = ok(await call('GET', hist, { as: guest.userId, headers: { 'x-catalog-epoch': owner.epoch } }));
  assert.deepEqual([seen.headers.get('etag'), seen.body.currentVersion, seen.body.currentActor], [`"${edited}"`, edited, guest.userId]);
  assert.deepEqual(seen.body.items, history.body.items, 'the same versions the owner sees');
  assert.deepEqual(ok(await call('GET', `${hist}/${snapshot.historyId}`, { as: guest.userId })).body, detail, 'the same details and files');
  // Escuchar o descargar una versión anterior: un acceso como cualquier acceso compartido (sin la época ni la revisión del dueño).
  const access = ok(await call('POST', `${hist}/${snapshot.historyId}/files/MASTER/access`, { as: guest.userId, body: { userId: owner.userId } }), 201).body;
  assert.equal(access.slotKey, 'MASTER');
  assert.ok(access.encryption.parts.length >= 1 && access.encryption.key);
  assert.equal(Object.hasOwn(access, 'epoch') || Object.hasOwn(access, 'revisionLibrary'), false);
  assert.ok(JSON.parse(access.cacheKey).includes(guest.userId), 'its cache key is the collaborator\'s');
  for (const [method, p2] of [['GET', hist], ['GET', `${hist}/${snapshot.historyId}`], ['POST', `${hist}/${snapshot.historyId}/files/MASTER/access`]]) {
    const r = await call(method, p2, { as: stranger.userId, body: method === 'POST' ? {} : undefined });
    assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], `${method} ${p2}: someone else gets the same 404`);
  }
  assert.equal((await call('GET', `/cowork/${grantId}/beats/nope/history`, { as: guest.userId })).status, 404, 'a beat out of the grant');
  // La ruta de restaurar del dueño abre la biblioteca de la sesión (la del colaborador): nunca restaura el beat del dueño.
  const asGuestOwnerRoute = await call('POST', `/beats/${beatPath}/history/${snapshot.historyId}/restore`, { as: guest.userId, lib: guest, headers: { 'if-match': `"${edited}"` }, body: {} });
  assert.equal(asGuestOwnerRoute.status, 404);
  assert.equal(ok(await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body.version, edited, 'nothing restored');

  // ----- estrellas personales: las del colaborador son suyas; nunca cambian la puntuación, la versión ni el historial del dueño -----
  const ownerBeat = ok(await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body;
  const rate = (as, rating) => call('PATCH', `/cowork/${grantId}/beats/${beatPath}/rating`, { as, body: { rating, userId: owner.userId, ownerId: stranger.userId } });
  assert.deepEqual(ok(await rate(guest.userId, 4)).body, { beatId, ownerId: owner.userId, rating: 4 });
  assert.deepEqual(ok(await rate(guest.userId, 4)).body, { beatId, ownerId: owner.userId, rating: 4 }, 'repeating it is the same');
  assert.deepEqual(ok(await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body, ownerBeat, "the owner's beat is untouched");
  assert.equal(ok(await call('GET', `/beats/${beatPath}/history`, { as: owner.userId })).body.items.length, 1, 'no new version');
  assert.equal(ok(await call('GET', `/cowork/${grantId}/beats/${beatPath}`, { as: guest.userId })).body.beat.myRating, 4);
  assert.equal(ok(await call('GET', `/beats?shared=only&grant=${grantId}`, { as: guest.userId })).body.items[0].rating, 4, 'my gallery shows mine');
  assert.equal((await rate(stranger.userId, 2)).status, 404);
  assert.deepEqual([(await rate(guest.userId, 6.5)).status, (await rate(guest.userId, 6.5)).body.detail.reason], [400, 'RATING']);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_personal_ratings WHERE viewer_id = $1', [guest.userId])).rows[0].n, 1);

  // ----- el dueño restaura: If-Match con la versión actual; una restauración con la vieja falla -----
  const restore = (ifMatch) => call('POST', `/beats/${beatPath}/history/${snapshot.historyId}/restore`, { as: owner.userId, lib: owner, headers: { 'if-match': ifMatch }, body: {} });
  const old = await restore(`"${start}"`);
  assert.deepEqual([old.status, old.body.code], [409, 'VERSION_CONFLICT']);
  const restored = ok(await restore(history.headers.get('etag')));
  const after = String(BigInt(edited) + 1n);
  assert.deepEqual([restored.body.version, restored.headers.get('etag')], [after, `"${after}"`]);
  const beat = ok(await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body;
  assert.deepEqual([beat.name, beat.tags, beat.version], ['Night', ['drill'], after]);
  const again = ok(await call('GET', `/beats/${beatPath}/history`, { as: owner.userId })).body;
  assert.deepEqual(again.items.map((i) => i.version), [edited, start], 'the restore archived the collaborator version too');
  assert.equal(again.items[0].actor, guest.userId);
  assert.equal(again.currentActor, owner.userId, 'after the restore, the owner made the current version');

  // ----- el dueño retira el permiso: el colaborador ya no lee ni edita -----
  ok(await call('POST', `/cowork/${grantId}/revoke`, { as: owner.userId, lib: owner, headers: { 'if-match': '"2"' } }));
  assert.equal((await call('GET', `/cowork/${grantId}/beats`, { as: guest.userId })).status, 404);
  assert.equal((await edit(`"${after}"`, { name: 'After revoke' })).status, 404);
  assert.equal((await call('GET', hist, { as: guest.userId })).status, 404, 'nor its history');
  assert.equal((await rate(guest.userId, 3)).status, 404);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_personal_ratings')).rows[0].n, 0, 'closing the grant took the collaborator stars');
}));

// Decisión del propietario (2026-12-19): «si tiene permisos de editar, ¿por qué no tendría permisos de restaurar?». El colaborador restaura
// por su permiso con el mismo camino delegado que su PATCH; el estado archivado vuelve entero salvo la puntuación del dueño.
test('Ola 6 por HTTP: el colaborador restaura por su permiso (todo salvo la puntuación del dueño; mismas negativas que su PATCH)', () => withDb(async (pool) => {
  const owner = await lab.nativeLibrary(pool);
  const guest = await lab.nativeLibrary(pool);
  const guest2 = await lab.nativeLibrary(pool);
  const stranger = await lab.nativeLibrary(pool);
  const m = lab.modules(pool);
  const beatId = await lab.seedBeat(pool, m, owner, 'Night');
  const outId = await lab.seedBeat(pool, m, owner, 'Outside');
  for (const friend of [guest, guest2]) {
    await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES (least($1::text,$2::text),greatest($1::text,$2::text))', [owner.userId, friend.userId]);
  }
  let planOn = true;
  const call = cloud(pool, m, { resolveAccess: async () => (planOn ? catalogLimits(null) : null) });
  // El dueño edita con el historial encendido (cada cambio archiva el estado saliente, como en el Cloud).
  const ownerCmd = commands.createCatalogCommands({ pool, authority: m.a, catalogConfig: { historyEnabled: true } });
  const enc = encodeURIComponent;
  const versionOf = async (id) => ok(await call('GET', `/beats/${enc(id)}`, { as: owner.userId })).body.version;
  const ownerPatch = async (id, patch) => {
    await ownerCmd.patchBeat({ ...lab.hdrOf(owner), idempotencyKey: lab.key(), beatId: id, expectedVersion: await versionOf(id), patch });
    return versionOf(id);
  };

  const folderId = `fo-${crypto.randomUUID()}`;
  await pool.query('INSERT INTO catalog_folders(user_id, folder_id, name) VALUES ($1, $2, $3)', [owner.userId, folderId, 'Night folder']);
  await pool.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) VALUES ($1, $2, 'PRIVATE', $3)", [owner.userId, beatId, folderId]);
  const grantOf = async (friend) => {
    const { grantId } = ok(await call('POST', '/cowork/invites', { as: owner.userId, lib: owner, body: { friendId: friend.userId, folderId } }), 201).body;
    ok(await call('POST', `/cowork/${grantId}/accept`, { as: friend.userId, lib: owner, headers: { 'if-match': '"1"' } }));
    return grantId;
  };
  const grantId = await grantOf(guest);
  const grant2 = await grantOf(guest2);
  const beatPath = enc(beatId);

  // El dueño puntúa (2), el colaborador cambia nombre y tags, el dueño puntúa otra vez (5); fuera de la carpeta, otro beat con historial.
  const rated2 = await ownerPatch(beatId, { rating: 2 });
  ok(await call('PATCH', `/cowork/${grantId}/beats/${beatPath}`, { as: guest.userId, lib: owner, headers: { 'if-match': `"${rated2}"` },
    body: { grantVersion: '2', patch: { name: 'Night (guest)', tags: ['night'] } } }));
  const edited = await versionOf(beatId);
  const rated5 = await ownerPatch(beatId, { rating: 5 });
  await ownerPatch(outId, { name: 'Outside 2' });
  const hist = `/cowork/${grantId}/beats/${beatPath}/history`;
  const seen = ok(await call('GET', hist, { as: guest.userId })).body;
  assert.equal(seen.currentVersion, rated5);
  const target = seen.items.find((i) => i.version === rated2);
  assert.ok(target, 'the state the collaborator edited is in the history');
  const targetDetail = ok(await call('GET', `${hist}/${target.historyId}`, { as: guest.userId })).body;
  assert.deepEqual([targetDetail.metadata.name, targetDetail.metadata.tags, targetDetail.metadata.rating], ['Night', ['drill'], 2]);
  const [outSnapshot] = ok(await call('GET', `/beats/${enc(outId)}/history`, { as: owner.userId })).body.items;
  const sharingRow = () => pool.query('SELECT privacy, folder_id, version::text FROM catalog_beat_sharing WHERE owner_user_id = $1 AND beat_id = $2', [owner.userId, beatId]).then((r) => r.rows);
  const sharingBefore = await sharingRow();

  const restore = (as, { historyId = target.historyId, beat = beatPath, grant = grantId, ifMatch = `"${rated5}"`, grantVersion = '2', key = null, body = {} } = {}) =>
    call('POST', `/cowork/${grant}/beats/${beat}/history/${historyId}/restore`, { as, lib: owner,
      headers: { 'if-match': ifMatch, ...(key ? { 'idempotency-key': key } : {}) }, body: { grantVersion, ...body, userId: owner.userId, actorId: owner.userId } });
  const refused = async (r, why) => assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], why);

  // ----- negativas: nada cambia -----
  const stale = await restore(guest.userId, { ifMatch: `"${edited}"` });
  assert.deepEqual([stale.status, stale.body.code, stale.body.detail.current_version], [409, 'VERSION_CONFLICT', rated5], 'If-Match of an older version');
  const oldGrant = await restore(guest.userId, { grantVersion: '1' });
  assert.deepEqual([oldGrant.status, oldGrant.body.code], [409, 'VERSION_CONFLICT'], 'the grant changed');
  await refused(await restore(stranger.userId), 'someone else');
  await refused(await restore(guest.userId, { beat: enc(outId), historyId: outSnapshot.historyId, ifMatch: `"${await versionOf(outId)}"` }), 'a beat out of the grant');
  await refused(await restore(guest.userId, { historyId: outSnapshot.historyId }), 'a version of another beat');
  planOn = false;
  await refused(await restore(guest.userId), "the owner's plan is gone (never revealed as such)");
  planOn = true;
  assert.equal(await versionOf(beatId), rated5, 'nothing restored by a refusal');

  // ----- el colaborador restaura: versión nueva, todo el estado salvo la puntuación del dueño -----
  const done = ok(await restore(guest.userId, { key: 'cw-restore-1' }));
  const after = String(BigInt(rated5) + 1n);
  assert.deepEqual([done.body.version, done.body.replay, done.headers.get('etag')], [after, false, `"${after}"`]);
  assert.deepEqual(done.body.changed, { fields: ['name', 'tags'], slots: [] }, 'the owner rating is not part of it');
  const beat = ok(await call('GET', `/beats/${beatPath}`, { as: owner.userId })).body;
  assert.deepEqual([beat.name, beat.tags, beat.rating, beat.version], ['Night', ['drill'], 5, after], 'restored, with the owner rating kept');
  assert.deepEqual(await sharingRow(), sharingBefore, 'sharing, visibility and folder untouched');
  // La misma orden otra vez: el mismo resultado, sin otra versión. La misma clave con otra orden: 409.
  const replay = ok(await restore(guest.userId, { key: 'cw-restore-1' }));
  assert.deepEqual([replay.body.version, replay.body.replay], [after, true]);
  assert.equal(await versionOf(beatId), after);
  const mismatch = await restore(guest.userId, { key: 'cw-restore-1', body: { keepCurrentName: true } });
  assert.deepEqual([mismatch.status, mismatch.body.code], [409, 'IDEMPOTENCY_MISMATCH']);

  // ----- el historial y la auditoría nombran al colaborador -----
  const ownerView = ok(await call('GET', `/beats/${beatPath}/history`, { as: owner.userId })).body;
  assert.deepEqual([ownerView.currentVersion, ownerView.currentActor], [after, guest.userId], 'the owner sees who restored');
  assert.deepEqual([ownerView.items[0].version, ownerView.items[0].actor], [rated5, owner.userId], 'the replaced version stays, by its author');
  assert.equal(ok(await call('GET', hist, { as: guest.userId })).body.currentActor, guest.userId);
  const audit = (await pool.query(`SELECT actor_id, action, restored_from::text FROM catalog_edit_audit WHERE user_id = $1 AND beat_id = $2
    ORDER BY to_version DESC LIMIT 1`, [owner.userId, beatId])).rows[0];
  assert.deepEqual(audit, { actor_id: guest.userId, action: 'RESTORE', restored_from: target.historyId });

  // ----- un permiso cerrado o sin amistad: el mismo 404 -----
  ok(await call('POST', `/cowork/${grantId}/leave`, { as: guest.userId, lib: owner, headers: { 'if-match': '"2"' } }));
  await refused(await restore(guest.userId, { ifMatch: `"${after}"` }), 'a closed grant');
  await pool.query('DELETE FROM social_friendships WHERE user_a = least($1::text,$2::text) AND user_b = greatest($1::text,$2::text)', [owner.userId, guest2.userId]);
  await refused(await restore(guest2.userId, { grant: grant2, ifMatch: `"${after}"` }), 'no longer friends');
  assert.equal(await versionOf(beatId), after);
}));
