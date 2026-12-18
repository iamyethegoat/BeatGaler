'use strict';
// Ola 3 · S5 — montaje de packs y enlaces: rutas del dueño en /catalog/v1 (428, 409, 404 y bandera apagada → 404), capabilities.sharing
// y el contrato de los dos manifiestos (catalog/api-manifest.json v19 y catalog/share-api-manifest.json v1) contra las rutas montadas.
// Servidor en 127.0.0.1 (política loopback); sin DB ni Telegram. El montaje antes del resolutor de sesión lo prueba
// tests/share-mount-composition.test.cjs sobre el Cloud compuesto.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createCatalogRouter } = require('../../catalog/routes.js');
const { ROUTES, SHARE_PREFIX } = require('../../catalog/share-routes.js');
const { SHARE_LIMITS } = require('../../catalog/share-limits.js');
const { PUBLIC_LIMITS, NOT_FOUND_BODY } = require('../../catalog/public-routes.js');
const { createShareStore } = require('../../catalog/share-store.js');
const { doorCommands } = require('../../catalog/door-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { selectedBeatIdsInTx } = require('../../catalog/commands.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');
const catalogManifest = require('../../catalog/api-manifest.json');
const shareManifest = require('../../catalog/share-api-manifest.json');

const SESSION = 'a'.repeat(64);
const PACK_ID = 'door-00000000-0000-4000-8000-000000000001';
const LINK_ID = 'door-00000000-0000-4000-8000-000000000002';
const W = { 'idempotency-key': 'k-1', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
const authenticate = (req, res) => {
  if (req.headers.authorization !== 'Bearer tok') { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return { id: 'ua' };
};
const getActor = () => ({ userId: 'ua', sessionHash: SESSION });
const baseServices = { authority: { resolveContext: async () => ({ authority: 'POSTGRES', revision: '1' }) }, queries: {} };

// The owner's store of S2 over a library transaction whose doors are at version 3 (the lock of door-store reads it): an older
// If-Match is a 409 VERSION_CONFLICT from the real check, not from a stub.
function fakeShares(calls) {
  const client = {
    async query(sql, params) {
      if (sql.includes('FROM access_door_requests')) return { rows: [] };
      if (sql.includes('FROM access_doors WHERE owner_user_id = $1 AND door_id = $2 FOR UPDATE')) {
        return { rows: [{ door_id: params[1], kind: params[1] === PACK_ID ? 'PACK' : 'LINK', state: 'ACTIVE', version: '3' }] };
      }
      throw new Error(`unexpected query ${sql.slice(0, 60)}`);
    },
  };
  const libraryTx = { read: async () => assert.fail('no read in these cases'), mutate: async (userId, _h, fn) => fn({ client, uid: userId, ctx: {} }) };
  const real = createShareStore({ libraryTx, doorCommands: doorCommands(libraryTx), tokens: createDoorTokens({ keyring: testKeyring() }),
    resolveAccess: async () => ({ maxPacks: 3, maxPackBeats: 20 }), selections: selectedBeatIdsInTx });
  const record = (name, out) => async (a) => { calls.push([name, a]); return typeof out === 'function' ? out(a) : out; };
  return {
    ...real,
    summary: record('summary', { packs: [], links: [], sharedBeatIds: [], limits: { maxPacks: 3, maxPackBeats: 20, livePacks: 0 } }),
    getPack: record('getPack', (a) => { if (a.packId !== PACK_ID) throw new CatalogQueryError('NOT_FOUND', 404, 'pack not found', {}); return { packId: PACK_ID, version: '7' }; }),
    createPack: record('createPack', { pack: { packId: PACK_ID }, replay: false }),
    linkForBeat: record('linkForBeat', { link: { linkId: LINK_ID }, created: true, replay: false }),
    updatePack: (a) => { calls.push(['updatePack', a]); return real.updatePack(a); },
    updateLink: (a) => { calls.push(['updateLink', a]); return real.updateLink(a); },
  };
}

async function serve(services) {
  const app = express();
  app.use(express.json());
  app.use(createCatalogRouter({ ...baseServices, ...services, authenticate, getActor }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, headers = {}, body) => {
    const res = await fetch(base + p, { method, headers: { authorization: 'Bearer tok', ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { call, close: () => new Promise((r) => server.close(r)) };
}

const OWNER_ROUTES = [['GET', '/shares'], ['POST', '/packs'], ['GET', `/packs/${PACK_ID}`], ['PATCH', `/packs/${PACK_ID}`], ['POST', `/packs/${PACK_ID}/beats`],
  ['POST', `/packs/${PACK_ID}/beats/remove`], ['POST', `/packs/${PACK_ID}/delete`], ['POST', '/beats/b1/link'], ['PATCH', `/links/${LINK_ID}`]];

test('(1) owner routes: the doors flag off answers 404 NOT_FOUND on every one, and /context does not announce sharing', async () => {
  const s = await serve({ doors: null });
  try {
    for (const [method, p] of OWNER_ROUTES) {
      const r = await s.call(method, `/catalog/v1${p}`, W, method === 'GET' ? undefined : {});
      assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], `${method} ${p}`);
    }
    assert.equal((await s.call('GET', '/catalog/v1/context')).body.capabilities.sharing, false);
  } finally { await s.close(); }
});

test('(1) owner routes: 428 without write headers or If-Match, 409 on a stale version, 404 on a foreign pack; ETag and the command input', async () => {
  const calls = [];
  const s = await serve({ doors: { shares: fakeShares(calls), sharePublic: null } });
  try {
    assert.equal((await s.call('GET', '/catalog/v1/shares')).status, 200);
    // Orders without Idempotency-Key / era / epoch: 428 and the store is never called.
    for (const [method, p] of OWNER_ROUTES.filter(([m]) => m !== 'GET')) {
      const r = await s.call(method, `/catalog/v1${p}`, {}, { title: 'x' });
      assert.deepEqual([r.status, r.body.code], [428, 'PRECONDITION_REQUIRED'], `${method} ${p}`);
    }
    assert.deepEqual(calls.map(([n]) => n), ['summary']);
    // A change to an existing pack or link without If-Match: 428 from the store, before any transaction.
    const noMatch = await s.call('PATCH', `/catalog/v1/packs/${PACK_ID}`, W, { title: 'New' });
    assert.deepEqual([noMatch.status, noMatch.body.code], [428, 'PRECONDITION_REQUIRED']);
    assert.equal((await s.call('PATCH', `/catalog/v1/links/${LINK_ID}`, W, { linkOn: false })).status, 428);
    // A stale version: 409 VERSION_CONFLICT with the current version; If-Match travels with or without quotes.
    const stale = await s.call('PATCH', `/catalog/v1/packs/${PACK_ID}`, { ...W, 'if-match': '"2"' }, { title: 'New', linkOn: true });
    assert.deepEqual([stale.status, stale.body.code, stale.body.detail], [409, 'VERSION_CONFLICT', { current_version: '3', expected_version: '2' }]);
    const update = calls.filter(([n]) => n === 'updatePack').at(-1)[1];
    assert.deepEqual(update, { userId: 'ua', idempotencyKey: 'k-1', era: 'era-1', epoch: '1', packId: PACK_ID, expectedVersion: '2', title: 'New', linkOn: true });
    assert.equal((await s.call('PATCH', `/catalog/v1/links/${LINK_ID}`, { ...W, 'if-match': 'W/"2"' }, { allowDownload: true })).status, 400);
    assert.equal((await s.call('PATCH', `/catalog/v1/links/${LINK_ID}`, { ...W, 'if-match': 'W/"2"' }, { linkOn: false })).status, 409);
    assert.equal(calls.filter(([n]) => n === 'updateLink').at(-1)[1].expectedVersion, '2');
    // 404: a pack that is not the owner's, or an id that is not a door.
    assert.equal((await s.call('GET', '/catalog/v1/packs/door-00000000-0000-4000-8000-00000000000f')).status, 404);
    assert.equal((await s.call('PATCH', '/catalog/v1/packs/not-a-door', { ...W, 'if-match': '"1"' }, { title: 'x' })).status, 404);
    // The pack ETag and the bodies the store receives.
    const got = await s.call('GET', `/catalog/v1/packs/${PACK_ID}`);
    assert.deepEqual([got.status, got.headers.get('etag'), got.headers.get('cache-control')], [200, '"7"', 'no-store']);
    const created = await s.call('POST', '/catalog/v1/packs', W, { title: 'Night', beatIds: ['b1', 'b2'], allowDownloads: true, expires: '7d', userId: 'ub' });
    assert.equal(created.status, 201);
    assert.deepEqual(calls.find(([n]) => n === 'createPack')[1], { userId: 'ua', idempotencyKey: 'k-1', era: 'era-1', epoch: '1', title: 'Night', beatIds: ['b1', 'b2'],
      selection: undefined, allowDownloads: true, expires: '7d' }, 'the session names the owner, never the body');
    assert.equal((await s.call('POST', '/catalog/v1/beats/b1/link', W, {})).status, 200);
    assert.deepEqual(calls.find(([n]) => n === 'linkForBeat')[1], { userId: 'ua', idempotencyKey: 'k-1', era: 'era-1', epoch: '1', beatId: 'b1', allowDownload: undefined });
    assert.equal((await s.call('GET', '/catalog/v1/context')).body.capabilities.sharing, false, 'no public share API (no visitor Direct B): the gallery keeps «Coming soon»');
  } finally { await s.close(); }
});

test('/context announces capabilities.sharing only with the owner store and the public share API', async () => {
  for (const [doors, expected] of [[null, false], [{ shares: {}, sharePublic: null }, false], [{ shares: {}, sharePublic: {} }, true]]) {
    const s = await serve({ doors });
    try { assert.equal((await s.call('GET', '/catalog/v1/context')).body.capabilities.sharing, expected); } finally { await s.close(); }
  }
});

// Every HTTP route the full router mounts is in the manifest, and every HTTP entry of the manifest is mounted (module entries and
// variants of a mounted route, "(…)" after the path, are documentation).
test('(2) contract: api-manifest v19 lists exactly the /catalog/v1 routes that are mounted', () => {
  assert.deepEqual([catalogManifest.schema, catalogManifest.version, catalogManifest.prefix], ['beatgaler.catalog-api-manifest', 19, '/catalog/v1']);
  const all = Object.fromEntries(['authority', 'queries', 'commands', 'operations', 'direct', 'drawers', 'doors', 'playback', 'media', 'purge', 'prefixPacks', 'publisherPresets', 'publishPermits', 'publicSide'].map((k) => [k, {}]));
  const router = createCatalogRouter({ ...all, authenticate, getActor });
  const mounted = new Set();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const [method, on] of Object.entries(layer.route.methods)) if (on) mounted.add(`${method.toUpperCase()} ${layer.route.path.slice(catalogManifest.prefix.length)}`);
  }
  const listed = new Set(catalogManifest.endpoints.filter((e) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(e.method) && !/\s/.test(e.path)).map((e) => `${e.method} ${e.path}`));
  assert.deepEqual([...mounted].filter((r) => !listed.has(r)), [], 'mounted but not in the manifest');
  assert.deepEqual([...listed].filter((r) => !mounted.has(r)), [], 'in the manifest but not mounted');
  for (const code of ['PACK_LIMIT', 'PACK_BEATS_LIMIT', 'PACK_EMPTY', 'PACK_EXPIRED']) assert.ok(catalogManifest.errors['409'].includes(code), code);
});

test('(2) contract: the public side of api-manifest v19 — routes with an optional session, the limits in force, the single 404 and its errors', () => {
  const optional = catalogManifest.endpoints.filter((e) => e.session === 'optional').map((e) => `${e.method} ${e.path}`);
  assert.equal(optional.length, 11);
  assert.ok(optional.every((r) => r.includes(' /public/profiles/:handle')), 'only the profile pages are open to a visitor without a session');
  const L = PUBLIC_LIMITS;
  assert.deepEqual(catalogManifest.public.limits, { profilePerMin: L.profile.max, listPerMin: L.list.max, tagsPerMin: L.tags.max, accessPerMin: L.access.max,
    accessItemsPerHour: L.accessItems.max, handleCheckPerMin: L.handleCheck.max, signedFactor: 2 });
  for (const name of ['profile', 'list', 'tags', 'access', 'handleCheck']) assert.equal(L[name].windowMs, 60_000, name);
  assert.equal(L.accessItems.windowMs, 60 * 60_000);
  assert.equal(catalogManifest.public.notFound.split(' en ')[0], JSON.stringify(NOT_FOUND_BODY));
  for (const code of ['FOLDER_CONTROLS_VISIBILITY', 'FOLDER_NAME_TAKEN', 'FOLDER_LIMIT', 'HANDLE_UNAVAILABLE', 'PROFILE_HELD', 'APPEAL_EXISTS', 'APPEAL_WINDOW_CLOSED']) {
    assert.ok(catalogManifest.errors['409'].includes(code), code);
  }
  for (const code of ['RATE_LIMITED', 'REPORT_RATE_LIMITED', 'HANDLE_CHANGE_COOLDOWN']) assert.ok(catalogManifest.errors['429'].includes(code), code);
  assert.doesNotMatch(JSON.stringify(catalogManifest.endpoints.filter((e) => e.task.startsWith('Ola 4'))), /telegram/i, 'the visible contract of the wave never names the provider');
});

test('(2) contract: share-api-manifest v1 lists exactly the /share/v1 routes and the limits in force', () => {
  assert.deepEqual([shareManifest.schema, shareManifest.version, shareManifest.prefix], ['beatgaler.share-api-manifest', 1, SHARE_PREFIX]);
  assert.deepEqual(shareManifest.endpoints.map((e) => `${e.method} ${e.path}`).sort(), ROUTES.map((r) => `POST /${r}`).sort());
  const L = SHARE_LIMITS;
  assert.deepEqual(shareManifest.limits, {
    openPerOriginPerMin: L.open.max, sessionPerOriginPerMin: L.session.max, notFoundPerOriginPer10Min: L.notFound.max, accessItemsPerVisitorPerMin: L.accessVisitor.max,
    accessItemsPerDoorPerMin: L.accessDoor.max, reportsPerVisitorPerHour: L.report.max, countWindowMin: L.playedMs / 60_000, inFlight: L.inFlight,
  });
  assert.equal(L.open.windowMs, 60_000); assert.equal(L.notFound.windowMs, 10 * 60_000); assert.equal(L.report.windowMs, 60 * 60_000);
  assert.equal(shareManifest.common.bodyMaxBytes, require('../../catalog/share-routes.js').BODY_LIMIT_BYTES);
  assert.doesNotMatch(JSON.stringify(shareManifest), /telegram/i, 'the visible contract never names the provider');
});
