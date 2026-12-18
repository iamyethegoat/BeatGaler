'use strict';
// Ola 4 · S8 — el lado público por HTTP contra PostgreSQL real aislado (`node scripts/catalog-check.cjs T06`): el router del catálogo sobre
// los servicios que arma catalog-assembly.assemblePublicSide con las puertas reales (shared-media.buildDoors). Las peticiones entran a la
// aplicación Express en el mismo proceso, sin socket: la política de red de esta suite solo deja salir hacia PostgreSQL (el HTTP por un
// socket de verdad lo prueba catalog-ola4-routes.test.cjs).
// Un dueño publica por HTTP (perfil, beat suelto, carpeta) y un visitante sin sesión lo ve por el @; lo privado y lo retirado responden el
// mismo 404; una cuenta con correo verificado denuncia y el dueño ve su retirada y apela. Sin Telegram ni correo.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createCatalogRouter } = require('../../catalog/routes.js');
const { NOT_FOUND_BODY } = require('../../catalog/public-routes.js');
const { createCatalogQueries } = require('../../catalog/queries.js');
const { createCatalogCommands } = require('../../catalog/commands.js');
const { buildDoors } = require('../../catalog/shared-media.js');
const { createModerationDesk } = require('../../catalog/moderation.js');
const { assemblePublicSide } = require('../../catalog-assembly.js');
const { emailHash } = require('../../email-verification-authority.js');
const { testKeyring, testFileKeys } = require('../helpers/catalog-file-keys.cjs');
const { KEYS, withDb, auth, nativeLibrary, seedBeats } = require('../helpers/catalog-ola4-lab.cjs');

const SESSION = 'a'.repeat(64);
const userOf = (req) => (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || null;
const authenticate = (req, res) => {
  const id = userOf(req);
  if (!id) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return { id };
};
const getActor = (req) => { const id = userOf(req); return id ? { userId: id, sessionHash: SESSION } : null; };

// El Cloud del catálogo con todo real salvo la sesión (el token es el id del usuario) y sin transporte (sin cajones ni gateway).
async function cloud(pool, { doorsEnabled = true } = {}) {
  const authority = auth(pool);
  const keyring = testKeyring();
  const fileKeys = testFileKeys(keyring);
  const queries = createCatalogQueries({ pool, authority, cursorKeys: KEYS });
  const commands = createCatalogCommands({ pool, authority });
  const leases = [];
  const visitorDirect = { session(input) { leases.push(input); return { session_id: 's' }; } };
  const doors = buildDoors({ visitorDirect, enabled: doorsEnabled, pool, authority, fileKeys, keyring, resolveAccess: async () => ({}) });
  const publicSide = assemblePublicSide({ pool, authority, doors, queries });
  const app = express();
  app.use(createCatalogRouter({ authority, queries, commands, doors, publicSide, authenticate, getActor }));
  // Una petición sin socket: el cuerpo llega ya como objeto (lo que dejaría express.json) y la respuesta se recoge de res.end.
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
  // as: el usuario de la sesión (null = visitante sin sesión). lib: su biblioteca, para las cabeceras de una orden.
  const call = async (method, p, { as = null, lib = null, headers = {}, body } = {}) => {
    const order = lib ? { 'idempotency-key': `http-${++orderSeq}`, 'x-catalog-era': lib.era, 'x-catalog-epoch': lib.epoch } : {};
    const res = await inject(method, `/catalog/v1${p}`, { ...(as ? { authorization: `Bearer ${as}` } : {}), ...order, ...headers }, body === undefined ? undefined : JSON.parse(JSON.stringify(body)));
    return { ...res, body: JSON.parse(res.text) };
  };
  return { call, leases, close: async () => {} };
}
let orderSeq = 0; // una clave de orden nunca se repite entre las nubes de una misma base
const verify = (pool, userId) => pool.query('INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, now())', [userId, emailHash(`${userId}@fake.invalid`)]);
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text); return r; };

test('S8 por HTTP: el dueño publica y un visitante sin sesión lo ve por el @; lo privado y lo retirado dan el mismo 404; denuncia y apelación', () => withDb(async (pool) => {
  const O = await nativeLibrary(pool);
  const V = await nativeLibrary(pool);
  await pool.query("UPDATE users SET username = 'purp#77', username_source = 'beatgaler' WHERE id = $1", [O.userId]);
  await verify(pool, V.userId);
  const [b0, b1, b2, b3] = await seedBeats(pool, O, 4);
  const c = await cloud(pool);
  try {
    const owner = { as: O.userId, lib: O };
    const caps = ok(await c.call('GET', '/context', { as: O.userId })).body.capabilities;
    assert.deepEqual([caps.profile, caps.folders, caps.visibility, caps.reports], [true, true, true, true]);

    // ----- mi perfil: nace con If-None-Match: * y cambia con su ETag -----
    const before = ok(await c.call('GET', '/me/profile', { as: O.userId }));
    assert.equal(before.body.profile, null);
    assert.match(before.body.suggestion, /^purp[0-9]{4}$/);
    const check = ok(await c.call('GET', `/me/profile/handle-check?handle=${before.body.suggestion}`, { as: O.userId }));
    assert.deepEqual(check.body, { handle: before.body.suggestion, available: true });
    const made = ok(await c.call('PUT', '/me/profile', { ...owner, headers: { 'if-none-match': '*' }, body: { handle: 'purp4821', line: 'Producer', colors: ['#112233'] } }), 201);
    assert.deepEqual([made.body.profile.handle, made.body.created, made.headers.get('etag')], ['purp4821', true, 'W/"p-1"']);
    assert.equal((await c.call('PUT', '/me/profile', { ...owner, headers: { 'if-none-match': '*' }, body: {} })).body.code, 'VERSION_CONFLICT');
    const edited = ok(await c.call('PUT', '/me/profile', { ...owner, headers: { 'if-match': made.headers.get('etag') }, body: { line: 'Beats' } }));
    assert.deepEqual([edited.body.profile.line, edited.headers.get('etag')], ['Beats', 'W/"p-2"']);
    const stale = await c.call('PUT', '/me/profile', { ...owner, headers: { 'if-match': 'W/"p-1"' }, body: { line: 'Old' } });
    assert.deepEqual([stale.status, stale.body.code], [409, 'VERSION_CONFLICT']);
    const P = '/public/profiles/purp4821';
    const session = (path = P, as = null) => c.call('POST', path + '/session', { as, body: { visitor: 'A'.repeat(43) } });
    const hidden = await c.call('GET', '/public/profiles/nobody0000');
    assert.deepEqual([hidden.status, hidden.body, hidden.headers.get('cache-control')], [404, NOT_FOUND_BODY, 'no-store']);
    for (const path of [P, '/public/profiles/nobody0000']) assert.equal((await session(path)).text, hidden.text);
    for (const as of [null, O.userId]) {
      const empty = ok(await c.call('GET', P, { as })).body;
      assert.deepEqual(empty, { profile: { handle: 'purp4821', line: 'Beats', colors: ['#112233'], image: null, xVerified: false, publicBeats: 0, publicFolders: 0 }, viewer: { isOwner: as === O.userId } });
    }
    assert.deepEqual(ok(await c.call('GET', P + '/beats')).body, { items: [], nextCursor: null });

    // ----- público: un beat suelto por PATCH sharing y una carpeta pública con dos beats -----
    const beat0 = ok(await c.call('GET', `/beats/${b0}`, { as: O.userId }));
    const shared = ok(await c.call('PATCH', `/beats/${b0}`, { ...owner, headers: { 'if-match': beat0.headers.get('etag') }, body: { expectedVersion: beat0.body.version, sharing: { privacy: 'PUBLIC' } } }));
    assert.equal(shared.body.beat.sharing.privacy, 'PUBLIC');
    const folder = ok(await c.call('POST', '/folders', { ...owner, body: { name: 'Night', beatIds: [b1, b2] } }), 201);
    const folderId = folder.body.folder.folderId;
    assert.deepEqual([folder.body.folder.beatCount, folder.body.folder.visibility, folder.headers.get('etag')], [2, 'PRIVATE', `W/"f-${folder.body.folder.version}"`]);
    assert.equal((await c.call('PATCH', `/folders/${folderId}`, { ...owner, body: { visibility: 'PUBLIC' } })).status, 428, 'without If-Match');
    const opened = ok(await c.call('PATCH', `/folders/${folderId}`, { ...owner, headers: { 'if-match': folder.headers.get('etag') }, body: { visibility: 'PUBLIC' } }));
    assert.equal(opened.body.folder.visibility, 'PUBLIC');
    // La carpeta manda: el beat que está en ella no cambia de visibilidad por su cuenta.
    const beat1 = ok(await c.call('GET', `/beats/${b1}`, { as: O.userId }));
    const refused = await c.call('PATCH', `/beats/${b1}`, { ...owner, body: { expectedVersion: beat1.body.version, sharing: { privacy: 'PRIVATE' } } });
    assert.deepEqual([refused.status, refused.body.code], [409, 'FOLDER_CONTROLS_VISIBILITY']);
    assert.deepEqual(ok(await c.call('GET', '/folders', { as: O.userId })).body.items.map((f) => [f.folderId, f.visibility, f.beatCount]), [[folderId, 'PUBLIC', 2]]);
    const mine = ok(await c.call('GET', '/me/profile', { as: O.userId })).body.profile;
    assert.deepEqual([mine.publicBeats, mine.publicFolders], [3, 1]);

    // ----- el visitante sin sesión -----
    const seen = ok(await c.call('GET', P));
    assert.deepEqual(seen.body, { profile: { handle: 'purp4821', line: 'Beats', colors: ['#112233'], image: null, xVerified: false, publicBeats: 3, publicFolders: 1 }, viewer: { isOwner: false } });
    assert.equal(seen.headers.get('cache-control'), 'no-store');
    assert.equal(ok(await c.call('GET', P, { as: O.userId })).body.viewer.isOwner, true);
    ok(await session());
    ok(await session(P, V.userId));
    assert.equal((await session(P, O.userId)).text, hidden.text);
    const door = (await pool.query('SELECT profile_door_id FROM catalog_public_profiles WHERE user_id = $1', [O.userId])).rows[0];
    assert.deepEqual(c.leases.map(x => x.doorId), [door.profile_door_id, door.profile_door_id]);
    assert.equal(ok(await c.call('GET', '/public/profiles/@PURP4821')).body.profile.handle, 'purp4821', 'the @ as a person types it');
    const loose = ok(await c.call('GET', `${P}/beats`));
    assert.deepEqual([loose.body.items.map((b) => b.beatId), loose.body.nextCursor], [[b0], null], 'only the loose public beat; the folder shows its own');
    for (const downloadable of [true, false]) {
      const current = ok(await c.call('GET', `/beats/${b0}`, { as: O.userId }));
      const changed = ok(await c.call('PATCH', `/beats/${b0}`, { ...owner, headers: { 'if-match': current.headers.get('etag') },
        body: { expectedVersion: current.body.version, sharing: { downloadable } } }));
      assert.equal(changed.body.beat.sharing.downloadable, downloadable);
      assert.equal(changed.body.beat.sharing.publishedAt, shared.body.beat.sharing.publishedAt);
      assert.equal(ok(await c.call('GET', P + '/beats/' + b0)).body.beat.downloadable, downloadable);
      assert.equal(ok(await c.call('GET', P + '/beats')).body.items[0].downloadable, downloadable);
    }
    assert.deepEqual(loose.body.items[0].owner, { handle: 'purp4821' });
    const folders = ok(await c.call('GET', `${P}/folders`));
    assert.deepEqual(folders.body.items.map((f) => [f.folderId, f.name, f.beatCount]), [[folderId, 'Night', 2]]);
    assert.equal(ok(await c.call('GET', `${P}/folders/${folderId}`)).body.folder.beatCount, 2);
    const first = ok(await c.call('GET', `${P}/folders/${folderId}/beats?limit=1`));
    assert.equal(first.body.items.length, 1);
    const second = ok(await c.call('GET', `${P}/folders/${folderId}/beats?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`));
    assert.deepEqual([...first.body.items, ...second.body.items].map((b) => b.beatId).sort(), [b1, b2]);
    const wrong = await c.call('GET', `${P}/beats?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'CURSOR_INVALID'], 'a cursor of another listing');
    assert.equal(ok(await c.call('GET', `${P}/beats/${b0}`)).body.beat.beatId, b0);
    assert.deepEqual(ok(await c.call('GET', `${P}/tags`)).body.tags.map((t) => t.count).reduce((a, n) => a + n, 0), 3);
    // Lo privado no sale por ninguna ruta, y responde como lo que no existe.
    for (const p of [`${P}/beats/${b3}`, `${P}/beats/zzz`, `${P}/folders/fo-00000000-0000-4000-8000-000000000000`]) {
      const r = await c.call('GET', p);
      assert.deepEqual([r.status, r.text], [404, hidden.text], p);
    }
    // Acceso en lote: los beats sin archivo y el privado llegan como null, en el orden pedido; el dueño no entra por aquí.
    const items = [{ beatId: b0, slotKey: 'ARTWORK' }, { beatId: b3, slotKey: 'MASTER' }];
    assert.deepEqual(ok(await c.call('POST', `${P}/access`, { body: { items } }), 201).body, { items: items.map((i) => ({ ...i, access: null })) });
    assert.equal((await c.call('POST', `${P}/access`, { as: O.userId, body: { items } })).status, 404);
    const badSlot = await c.call('POST', `${P}/access`, { body: { items: [{ beatId: b0, slotKey: 'PROJECT' }] } });
    assert.deepEqual([badSlot.status, badSlot.body.code], [400, 'INPUT_INVALID']);

    // ----- denuncia, retirada y apelación -----
    const report = { target: { kind: 'BEAT', handle: 'purp4821', beatId: b0 }, reason: 'COPYRIGHT', details: 'mine', sworn: true };
    assert.equal((await c.call('POST', '/public/reports', { body: report, headers: { 'idempotency-key': 'r-0' } })).status, 401, 'a report needs a session');
    const unverified = await c.call('POST', '/public/reports', { as: O.userId, body: { ...report, target: { kind: 'PROFILE', handle: 'purp4821' } }, headers: { 'idempotency-key': 'r-1' } });
    assert.deepEqual([unverified.status, unverified.body.code], [403, 'EMAIL_NOT_VERIFIED']);
    const invisible = await c.call('POST', '/public/reports', { as: V.userId, body: { ...report, target: { kind: 'BEAT', handle: 'purp4821', beatId: b3 } }, headers: { 'idempotency-key': 'r-2' } });
    assert.deepEqual([invisible.status, invisible.body.code], [404, 'NOT_FOUND'], 'a private beat cannot be reported: the report is no oracle');
    const sent = ok(await c.call('POST', '/public/reports', { as: V.userId, body: report, headers: { 'idempotency-key': 'r-3' } }), 201);
    assert.equal(sent.body.state, 'OPEN');
    assert.equal(ok(await c.call('POST', '/public/reports', { as: V.userId, body: report, headers: { 'idempotency-key': 'r-3' } })).body.reportId, sent.body.reportId, 'replay');
    assert.equal(ok(await c.call('GET', `${P}/beats/${b0}`)).body.beat.beatId, b0, 'nothing is hidden by a report alone (D4)');
    // El propietario actúa con la mesa del operador: el beat deja de salir y el dueño ve su retirada, sin quién denunció.
    await createModerationDesk({ pool }).action({ reportId: sent.body.reportId, moderator: 'owner', note: 'checked', dryRun: false });
    assert.deepEqual([(await c.call('GET', `${P}/beats/${b0}`)).text, ok(await c.call('GET', `${P}/beats`)).body.items], [hidden.text, []]);
    assert.equal(ok(await c.call('GET', `/beats/${b0}`, { as: O.userId })).body.id, b0, 'the owner keeps the beat');
    const holds = ok(await c.call('GET', '/moderation', { as: O.userId })).body.holds;
    assert.deepEqual(holds.map((h) => [h.targetKind, h.targetId, h.reportId, h.appeal]), [['BEAT', b0, sent.body.reportId, null]]);
    assert.doesNotMatch(JSON.stringify(holds), new RegExp(V.userId), 'never who reported');
    assert.deepEqual(ok(await c.call('GET', '/moderation', { as: V.userId })).body, { holds: [] });
    const foreign = await c.call('POST', `/moderation/reports/${sent.body.reportId}/appeal`, { as: V.userId, body: { statement: 'not mine' }, headers: { 'idempotency-key': 'a-0' } });
    assert.equal(foreign.status, 404, 'only the owner of the content appeals');
    const appeal = ok(await c.call('POST', `/moderation/reports/${sent.body.reportId}/appeal`, { as: O.userId, body: { statement: 'I made it' }, headers: { 'idempotency-key': 'a-1' } }), 201);
    assert.equal(appeal.body.state, 'OPEN');
    const twice = await c.call('POST', `/moderation/reports/${sent.body.reportId}/appeal`, { as: O.userId, body: { statement: 'again' }, headers: { 'idempotency-key': 'a-2' } });
    assert.deepEqual([twice.status, twice.body.code], [409, 'APPEAL_EXISTS']);

    // ----- la carpeta deja de ser pública: sus beats salen del perfil; al borrarla quedan privados -----
    ok(await c.call('PATCH', `/folders/${folderId}`, { ...owner, headers: { 'if-match': opened.headers.get('etag') }, body: { visibility: 'PRIVATE' } }));
    assert.equal((await session()).text, hidden.text, 'withdrawn beat and private folder cannot open a session');
    const empty = ok(await c.call('GET', P)).body.profile;
    assert.deepEqual([empty.handle, empty.publicBeats, empty.publicFolders], ['purp4821', 0, 0], 'nothing public is left: the link still opens, empty');
    assert.deepEqual([ok(await c.call('GET', `${P}/beats`)).body.items, ok(await c.call('GET', `${P}/folders`)).body.items], [[], []]);
    ok(await c.call('POST', `/folders/${folderId}/items/remove`, { ...owner, body: { beatIds: [b2] } }));
    ok(await c.call('POST', `/folders/${folderId}/items`, { ...owner, body: { beatIds: [b3] } }));
    const now = ok(await c.call('GET', '/folders', { as: O.userId })).body.items[0];
    assert.equal(now.beatCount, 2);
    assert.deepEqual(ok(await c.call('GET', `/beats?folder=${folderId}`, { as: O.userId })).body.items.map((b) => b.id).sort(), [b1, b3]);
    ok(await c.call('POST', `/folders/${folderId}/delete`, { ...owner, headers: { 'if-match': `W/"f-${now.version}"` }, body: {} }));
    assert.deepEqual(ok(await c.call('GET', '/folders', { as: O.userId })).body.items, []);
  } finally { await c.close(); }
}));

test('S8 por HTTP: con las puertas apagadas el lado público no existe, aunque haya perfil y beats públicos en la base', () => withDb(async (pool) => {
  const O = await nativeLibrary(pool);
  const [b0] = await seedBeats(pool, O, 1);
  const on = await cloud(pool);
  try {
    ok(await on.call('PUT', '/me/profile', { as: O.userId, lib: O, headers: { 'if-none-match': '*' }, body: { handle: 'purp4821' } }), 201);
    const beat = ok(await on.call('GET', `/beats/${b0}`, { as: O.userId }));
    ok(await on.call('PATCH', `/beats/${b0}`, { as: O.userId, lib: O, body: { expectedVersion: beat.body.version, sharing: { privacy: 'PUBLIC' } } }));
    ok(await on.call('GET', '/public/profiles/purp4821'));
  } finally { await on.close(); }
  const off = await cloud(pool, { doorsEnabled: false });
  try {
    for (const [method, p, as] of [['GET', '/public/profiles/purp4821', null], ['GET', '/public/profiles/purp4821/beats', null], ['GET', '/me/profile', O.userId], ['GET', '/folders', O.userId],
      ['GET', '/moderation', O.userId]]) {
      const r = await off.call(method, p, { as });
      assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], `${method} ${p}`);
    }
    const beat = ok(await off.call('GET', `/beats/${b0}`, { as: O.userId }));
    assert.equal((await off.call('PATCH', `/beats/${b0}`, { as: O.userId, lib: O, body: { expectedVersion: beat.body.version, sharing: { privacy: 'PRIVATE' } } })).status, 404);
    ok(await off.call('PATCH', `/beats/${b0}`, { as: O.userId, lib: O, body: { expectedVersion: beat.body.version, patch: { rating: 4 } } }));
    const caps = ok(await off.call('GET', '/context', { as: O.userId })).body.capabilities;
    assert.deepEqual([caps.profile, caps.folders, caps.visibility, caps.reports, caps.sharing], [false, false, false, false, false]);
  } finally { await off.close(); }
}));
