'use strict';
// Saved copies over real HTTP in loopback, with the catalog and social routers mounted on the same real services as in the
// Cloud, against the throwaway PostgreSQL that `node scripts/run-cloud-tests.mjs --integration` creates for this file (DATABASE_URL).
// Files are seeded as the browser does, on the FAKE Telegram (helpers/catalog-copies-lab.cjs). The session is a Bearer naming the user
// (the session resolver and CSRF are covered with the real Cloud boot in social-routes.test.cjs). Covers: flag off → 404 and
// capabilities.social false; friends → save through a link that allows downloads (201, replay 200, ALREADY_SAVED) → the copy in the
// receiver's library with its source → COPY_SAVED in the author's Inbox with who saved → unfriending leaves the copy playing.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { buildDoors } = require('../catalog/shared-media');
const { insertDoorInTx, shareOwnerRef } = require('../catalog/door-store');
const { tokenHashOf } = require('../catalog/door-tokens');
const { ensureProfileInTx } = require('../catalog/profiles');
const { createLibraryTx } = require('../catalog/library-tx');
const profiles = require('../catalog/social-profiles');
const { createSavedCopies } = require('../catalog/saved-copies');
const { createCatalogRouter } = require('../catalog/routes');
const { buildSocial, createSocialRouter } = require('../social/routes');
const { prepareLab, modules, nativeLibrary, seedBeat, sharing, currentFile, key, linkFor } = require('./helpers/catalog-copies-lab.cjs');
const { testKeyring } = require('./helpers/catalog-file-keys.cjs');
const { catalogLimits } = require('../access-runtime.js');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });

test.before(async () => { await applyMigrations(pool); await prepareLab(pool); });
test.after(async () => { await pool.end(); });
async function serveCloud(services) {
  const app = express();
  app.use(express.json());
  const authenticate = (req, res) => {
    const found = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    if (!found) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
    return { id: found[1] };
  };
  const getActor = (_req, user) => ({ userId: user.id, sessionHash: 'a'.repeat(64) });
  app.use(createCatalogRouter({ ...services, authenticate, getActor }));
  app.use(createSocialRouter({ social: services.social ?? null, authenticate, getActor }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const call = async (lib, method, route, { headers = {}, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method,
      headers: { authorization: `Bearer ${lib.userId}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { call, close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); } };
}

test('por HTTP: amigos → guardar por un enlace → el autor lo ve en su Inbox → dejan de ser amigos y la copia sigue sonando; bandera apagada → 404', async () => {
  const A = await nativeLibrary(pool); const V = await nativeLibrary(pool);
  await pool.query('UPDATE users SET email = NULL WHERE id = ANY($1::text[])', [[A.userId, V.userId]]); // cuentas sin correo: piden amistad sin verificarlo
  const m = modules(pool);
  const beat = await seedBeat(pool, m, A, 'Haze');
  await sharing(pool, A, beat, 'PRIVATE');
  const base = { authority: m.a, queries: m.q, commands: m.cmd, media: m.media, doors: buildDoors({ enabled: true, pool, authority: m.a, fileKeys: m.fileKeys, keyring: testKeyring(), resolveAccess: async () => catalogLimits(null) }) };
  const social = buildSocial({ pool, doorStore: base.doors.doorStore, profiles });
  const copies = createSavedCopies({ pool, authority: m.a, fileKeys: m.fileKeys, resolveAccess: async () => ({ maxBeats: 20 }), inbox: social.inbox });
  const write = (lib) => ({ 'idempotency-key': key(), 'x-catalog-era': lib.era, 'x-catalog-epoch': lib.epoch });
  const cardOf = async (lib) => ({ userId: lib.userId, handle: `user${lib.userId}`, displayName: `user${lib.userId}`, line: '',
    number: (await pool.query('SELECT member_number AS n FROM users WHERE id = $1', [lib.userId])).rows[0].n });

  // Bandera apagada: ni /social/v1 ni guardar existen, y /context lo dice
  const off = await serveCloud(base);
  try {
    assert.equal((await off.call(V, 'GET', '/catalog/v1/context')).body.capabilities.social, false);
    assert.deepEqual([(await off.call(V, 'GET', '/social/v1/inbox/summary')).status, (await off.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: { ownerId: A.userId, beatId: beat } })).status], [404, 404]);
  } finally { await off.close(); }

  const on = await serveCloud({ ...base, social, copies });
  try {
    assert.equal((await on.call(V, 'GET', '/catalog/v1/context')).body.capabilities.social, true);
    // Amigos: V pide, A acepta
    const asked = await on.call(V, 'POST', '/social/v1/friends/requests', { headers: { 'idempotency-key': key() }, body: { userId: A.userId } });
    assert.deepEqual([asked.status, asked.body.state], [201, 'PENDING']);
    assert.equal((await on.call(A, 'POST', `/social/v1/friends/requests/${asked.body.requestId}/accept`, { headers: { 'idempotency-key': key() } })).status, 200);
    assert.deepEqual((await on.call(V, 'GET', `/social/v1/relationship/${A.userId}`)).body, { relationship: 'FRIEND' });

    // A comparte por un enlace; V lo escucha y lo guarda
    // Los enlaces nacen en share-store (no por POST /doors).
    const door = { body: await linkFor(m, A, beat) };
    const shared = { ownerId: shareOwnerRef(tokenHashOf(door.body.doorToken), A.userId), beatId: beat, doorToken: door.body.doorToken };
    assert.equal((await on.call(V, 'POST', `/catalog/v1/shared/${A.userId}/beats/${beat}/files/MASTER/access`, { body: { doorToken: door.body.doorToken } })).status, 201);
    assert.equal((await on.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: { ownerId: A.userId, beatId: beat } })).status, 404, 'sin una puerta no hay nada que guardar, aunque sean amigos');
    assert.equal((await on.call(V, 'POST', '/catalog/v1/copies', { body: shared })).status, 428);
    const send = () => on.call(A, 'POST', '/catalog/v1/inbox/send', { headers: write(A), body: { beatIds: [beat], toUserIds: [V.userId] } });
    const received = async () => (await on.call(V, 'GET', '/social/v1/inbox')).body.items.filter(n => n.kind === 'BEAT_RECEIVED');
    assert.equal((await send()).status, 201);
    assert.deepEqual((await received()).map(n => n.saved), [false]);
    const headers = write(V);
    const saved = await on.call(V, 'POST', '/catalog/v1/copies', { headers, body: shared });
    assert.deepEqual([saved.status, saved.body.replay, saved.body.copy.via], [201, false, { doorId: door.body.linkId, kind: 'LINK' }]);
    assert.equal((await send()).status, 201);
    assert.deepEqual((await received()).map(n => n.saved), [true, true], 'both Inbox rows see the copy created through the link');
    const again = await on.call(V, 'POST', '/catalog/v1/copies', { headers, body: shared });
    assert.deepEqual([again.status, again.body.replay, again.body.beatId], [200, true, saved.body.beatId]);
    const twice = await on.call(V, 'POST', '/catalog/v1/copies', { headers: write(V), body: shared });
    assert.deepEqual([twice.status, twice.body.code, twice.body.detail], [409, 'ALREADY_SAVED', { beatId: saved.body.beatId }]);

    // La copia está en la biblioteca de V con su procedencia
    const list = await on.call(V, 'GET', '/catalog/v1/beats');
    assert.deepEqual(list.body.items.map((i) => [i.id, i.name, typeof i.copy.savedAt]), [[saved.body.beatId, 'Haze', 'string']]);
    const detail = await on.call(V, 'GET', `/catalog/v1/beats/${saved.body.beatId}`);
    assert.deepEqual([detail.body.copy.sourceBeatId, detail.body.copy.source], [beat, { userId: A.userId, handle: `user${A.userId}` }]);
    await createLibraryTx({ pool, authority: m.a, variant: 'test' }).mutate(A.userId, { era: A.era, epoch: A.epoch },
      ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
    await sharing(pool, A, beat, 'PUBLIC');
    const { rows: [profile] } = await pool.query('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [A.userId]);
    const publicAuthor = await on.call(V, 'GET', `/catalog/v1/beats/${saved.body.beatId}`);
    assert.deepEqual(publicAuthor.body.copy.source, { userId: A.userId, handle: profile.handle });

    // El autor lo ve en su Inbox, con quien guardó
    assert.equal((await on.call(A, 'GET', '/social/v1/inbox/summary')).body.unread, 1);
    const inbox = await on.call(A, 'GET', '/social/v1/inbox');
    assert.deepEqual(inbox.body.items.map((n) => [n.kind, n.count, n.subject, n.actions]), [['COPY_SAVED', 1, { beatId: beat, name: 'Haze', actors: [await cardOf(V)] }, []]]);

    // Dejan de ser amigos: la copia se queda y sigue sonando
    assert.equal((await on.call(V, 'DELETE', `/social/v1/friends/${A.userId}`)).status, 204);
    assert.deepEqual((await on.call(V, 'GET', `/social/v1/relationship/${A.userId}`)).body, { relationship: 'NONE' });
    const fileV = await currentFile(pool, V.userId, saved.body.beatId, 'MASTER');
    const access = await on.call(V, 'POST', `/catalog/v1/files/${fileV}/access`, { headers: { 'x-catalog-epoch': V.epoch } });
    assert.equal(access.status, 201);
    assert.match(access.body.encryption.keyId, /^[0-9a-f-]{36}$/);
    assert.equal((await on.call(A, 'POST', `/catalog/v1/files/${fileV}/access`, { headers: { 'x-catalog-epoch': A.epoch } })).status, 404, 'la copia es de V');
  } finally { await on.close(); }
});
