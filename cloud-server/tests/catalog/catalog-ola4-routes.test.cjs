'use strict';
// Ola 4 · S8 — rutas HTTP de perfiles, carpetas, foto, denuncias y galería pública sobre el router del catálogo, en 127.0.0.1 (política
// loopback). Servicios dobles que registran lo que reciben; las precondiciones (If-Match, If-None-Match) las decide el servicio real.
// Sin DB ni Telegram. El contrato del manifiesto contra las rutas montadas está en catalog-share-mount.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createCatalogRouter } = require('../../catalog/routes.js');
const { PUBLIC_LIMITS, NOT_FOUND_BODY, createPublicLimits } = require('../../catalog/public-routes.js');
const { SHARE_LIMITS, createShareLimits } = require('../../catalog/share-limits.js');
const { VISITOR_LOCK_KEY, createDrawers } = require('../../catalog/drawers.js');
const { createVisitorDirect } = require('../../catalog/visitor-direct.js');
const { createProfiles } = require('../../catalog/profiles.js');
const { createFolders } = require('../../catalog/folders.js');
const { CatalogQueryError, notFound } = require('../../catalog/cursor.js');

const SESSION = 'a'.repeat(64);
const FOLDER = 'fo-00000000-0000-4000-8000-000000000001';
const REPORT = 'rp-00000000-0000-4000-8000-000000000001';
const W = { 'idempotency-key': 'k-1', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
const ORDER = { idempotencyKey: 'k-1', era: 'era-1', epoch: '1' };
const USERS = { 'tok-a': 'ua', 'tok-b': 'ub' };
const userOf = (req) => USERS[(/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1]] || null;
const authenticate = (req, res) => {
  const id = userOf(req);
  if (!id) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return { id };
};
// Como identity-authority.actorOf: la sesión que resolvió el resolutor, o null sin ella.
const getActor = (req) => { const id = userOf(req); return id ? { userId: id, sessionHash: SESSION } : null; };

// Dobles: cada servicio registra [nombre, argumento] y responde `out` (valor o función). `fail[nombre]` es el error que lanza.
function fakeSide(calls, { fail = {}, limits } = {}) {
  const svc = (prefix, outs) => Object.fromEntries(Object.entries(outs).map(([name, out]) => [name, async (a) => {
    calls.push([`${prefix}.${name}`, a]);
    if (fail[`${prefix}.${name}`]) throw fail[`${prefix}.${name}`];
    return typeof out === 'function' ? out(a) : out;
  }]));
  const profile = { profileId: 'pf-1', handle: 'purp4821', version: '3' };
  const folder = { folderId: FOLDER, name: 'Drafts', visibility: 'PRIVATE', version: '4' };
  return {
    profiles: svc('profiles', {
      getMine: { profile, suggestion: 'purp4821' },
      putMine: (a) => ({ profile, created: a.ifNoneMatch === '*', replay: a.idempotencyKey === 'k-replay' }),
      checkHandle: (a) => ({ handle: a.handle, available: true }),
    }),
    folders: svc('folders', {
      list: { items: [folder], nextCursor: null },
      create: (a) => ({ folder, replay: a.idempotencyKey === 'k-replay' }),
      update: { folder, replay: false }, remove: { deleted: true, replay: false },
      addItems: { folder, added: 2, replay: false }, removeItems: { folder, removed: 1, replay: false },
    }),
    gallery: svc('gallery', {
      profile: (a) => ({ profile: { handle: 'purp4821' }, viewer: { isOwner: a.viewerId === 'ua' } }),
      beats: { items: [], nextCursor: null }, beat: { beat: { beatId: 'b1' } }, tags: { tags: [] },
      folders: { items: [], nextCursor: null }, folder: { folder: { folderId: FOLDER } }, folderBeats: { items: [], nextCursor: null },
      access: (a) => ({ items: (a.items || []).map((i) => ({ ...i, access: null })) }),
    }),
    moderation: svc('moderation', {
      mine: { holds: [] },
      appeal: (a) => ({ appealId: 'ma-1', state: 'OPEN', replay: a.idempotencyKey === 'k-replay' }),
      report: (a) => ({ reportId: REPORT, state: 'OPEN', replay: a.idempotencyKey === 'k-replay' }),
    }),
    ...(limits ? { limits } : {}),
  };
}

function fakeCommands(calls) {
  return {
    async patchBeat(a) { calls.push(['patch', a]); return { beat: { id: a.beatId, version: '2' } }; },
    async createOperation(a) { calls.push(['operation', a]); return { operationId: 'op-1', created: true }; },
  };
}

async function serve(services) {
  const app = express();
  app.set('trust proxy', 1); // el origen de un visitante es su X-Forwarded-For, como detrás de nginx
  app.use(express.json());
  app.use(createCatalogRouter({ authority: { resolveContext: async () => ({ authority: 'POSTGRES', revision: '1' }) }, queries: {}, ...services, authenticate, getActor }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/catalog/v1`;
  const call = async (method, p, { token = 'tok-a', headers = {}, body, ip } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
      ...(ip ? { 'x-forwarded-for': ip } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: JSON.parse(text) };
  };
  return { call, close: () => new Promise((r) => server.close(r)) };
}
async function withServer(services, fn) {
  const s = await serve(services);
  try { return await fn(s.call); } finally { await s.close(); }
}
const last = (calls, name) => calls.filter(([n]) => n === name).at(-1)?.[1];

const SIGNED_ROUTES = [
  ['GET', '/me/profile'], ['PUT', '/me/profile'], ['GET', '/me/profile/handle-check?handle=purp4821'],
  ['GET', '/folders'], ['POST', '/folders'], ['PATCH', `/folders/${FOLDER}`], ['POST', `/folders/${FOLDER}/delete`], ['POST', `/folders/${FOLDER}/items`],
  ['POST', `/folders/${FOLDER}/items/remove`],
  ['GET', '/moderation'], ['POST', `/moderation/reports/${REPORT}/appeal`], ['POST', '/public/reports'],
];
const P = '/public/profiles/purp4821';
const VISITOR_ROUTES = [
  ['GET', P], ['GET', `${P}/beats`], ['GET', `${P}/beats/b1`], ['GET', `${P}/tags`], ['GET', `${P}/folders`], ['GET', `${P}/folders/${FOLDER}`],
  ['GET', `${P}/folders/${FOLDER}/beats`], ['POST', `${P}/access`],
];

test('doors off: every profile, folder, moderation and public route answers 404; sharing is not accepted; /context announces nothing', async () => {
  const calls = [];
  await withServer({ commands: fakeCommands(calls), publicSide: null }, async (call) => {
    for (const [method, p] of SIGNED_ROUTES) {
      const r = await call(method, p, { headers: W, body: method === 'GET' ? undefined : {} });
      assert.deepEqual([r.status, r.body.code, r.headers.get('cache-control')], [404, 'NOT_FOUND', 'no-store'], `${method} ${p}`);
    }
    for (const [method, p] of [...VISITOR_ROUTES, ...['session', 'session/stop', 'session/report'].map(path => ['POST', P + '/' + path])]) {
      for (const token of [null, 'tok-a']) {
        const r = await call(method, p, { token, body: method === 'GET' ? undefined : { items: [] } });
        assert.deepEqual([r.status, r.body, r.headers.get('cache-control')], [404, NOT_FOUND_BODY, 'no-store'], `${method} ${p}`);
      }
    }
    const patch = await call('PATCH', '/beats/b1', { headers: W, body: { sharing: { privacy: 'PUBLIC' } } });
    assert.deepEqual([patch.status, patch.body.code], [404, 'NOT_FOUND']);
    const bulk = await call('POST', '/operations', { headers: W, body: { kind: 'BULK_PATCH', selectionId: 'sel-1', selectionVersion: '1', sharing: { privacy: 'PUBLIC' } } });
    assert.deepEqual([bulk.status, bulk.body.code], [404, 'NOT_FOUND']);
    assert.deepEqual(calls, [], 'no command ran');
    // Without sharing the same orders work as before, and receive no sharing key.
    assert.equal((await call('PATCH', '/beats/b1', { headers: W, body: { patch: { name: 'x' } } })).status, 200);
    assert.equal('sharing' in last(calls, 'patch'), false);
    const caps = (await call('GET', '/context')).body.capabilities;
    assert.deepEqual([caps.profile, caps.folders, caps.visibility, caps.reports], [false, false, false, false]);
  });
});

test('store on: /context announces capabilities.store', async () => {
  await withServer({ store: {} }, async (call) => {
    assert.equal((await call('GET', '/context')).body.capabilities.store, true);
  });
});

test('doors on: /context announces profile, folders, visibility and reports; PATCH and BULK_PATCH pass sharing to the commands', async () => {
  const calls = [];
  await withServer({ commands: fakeCommands(calls), publicSide: fakeSide(calls) }, async (call) => {
    const caps = (await call('GET', '/context')).body.capabilities;
    assert.deepEqual([caps.profile, caps.folders, caps.visibility, caps.reports], [true, true, true, true]);
    assert.equal('store' in caps, false, 'the store is announced only when it is on');
    const patch = await call('PATCH', '/beats/b1', { headers: { ...W, 'if-match': 'W/"2-1"' }, body: { sharing: { privacy: 'PUBLIC' } } });
    assert.equal(patch.status, 200);
    assert.deepEqual(last(calls, 'patch'), { userId: 'ua', beatId: 'b1', ...ORDER, expectedVersion: undefined, ifMatch: 'W/"2-1"', patch: undefined, sharing: { privacy: 'PUBLIC' } });
    const bulk = await call('POST', '/operations', { headers: W, body: { kind: 'BULK_PATCH', selectionId: 'sel-1', selectionVersion: '1', sharing: { privacy: 'PRIVATE' } } });
    assert.equal(bulk.status, 201);
    assert.deepEqual(last(calls, 'operation').sharing, { privacy: 'PRIVATE' });
  });
});

test('session: the owner routes answer 401 without one and never reach a service; the public ones serve an anonymous visitor and name a signed one', async () => {
  const calls = [];
  await withServer({ publicSide: fakeSide(calls) }, async (call) => {
    for (const [method, p] of SIGNED_ROUTES) {
      const r = await call(method, p, { token: null, headers: W, body: method === 'GET' ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${p}`);
    }
    assert.deepEqual(calls, []);
    for (const [method, p] of VISITOR_ROUTES) {
      const r = await call(method, p, { token: null, body: method === 'GET' ? undefined : { items: [{ beatId: 'b1', slotKey: 'ARTWORK' }] } });
      assert.deepEqual([r.status, r.headers.get('cache-control')], [method === 'POST' ? 201 : 200, 'no-store'], `${method} ${p}`);
    }
    assert.deepEqual(calls.map(([n]) => n), ['gallery.profile', 'gallery.beats', 'gallery.beat', 'gallery.tags', 'gallery.folders', 'gallery.folder', 'gallery.folderBeats', 'gallery.access']);
    assert.deepEqual(last(calls, 'gallery.profile'), { handle: 'purp4821', viewerId: null });
    assert.deepEqual(last(calls, 'gallery.access'), { handle: 'purp4821', viewerId: null, items: [{ beatId: 'b1', slotKey: 'ARTWORK' }] });
    // With a session the viewer is the user of that session, never something the request says.
    const own = await call('GET', `${P}?viewerId=ub`);
    assert.deepEqual([own.body.viewer, last(calls, 'gallery.profile').viewerId], [{ isOwner: true }, 'ua']);
    assert.equal((await call('GET', P, { token: 'tok-b' })).body.viewer.isOwner, false);
    await call('GET', `${P}/beats?cursor=c1&limit=24&tag=Trap&q=moon`, { token: null });
    assert.deepEqual(last(calls, 'gallery.beats'), { handle: 'purp4821', cursor: 'c1', limit: '24', tag: 'Trap', q: 'moon' });
    await call('GET', `${P}/folders/${FOLDER}/beats?cursor=c2&limit=12`, { token: null });
    assert.deepEqual(last(calls, 'gallery.folderBeats'), { handle: 'purp4821', folderId: FOLDER, cursor: 'c2', limit: '12' });
  });
});

test('public 404: a hidden profile and the doors off answer the same bytes', async () => {
  const fail = { 'gallery.profile': notFound('public content'), 'gallery.beat': notFound('public content'), 'gallery.access': notFound('public content') };
  const bodies = new Set();
  await withServer({ publicSide: fakeSide([], { fail }) }, async (call) => {
    for (const [method, p] of [['GET', P], ['GET', `${P}/beats/b1`], ['POST', `${P}/access`]]) {
      const r = await call(method, p, { token: null, body: method === 'POST' ? { items: [] } : undefined });
      assert.equal(r.status, 404, p);
      bodies.add(r.text);
    }
  });
  await withServer({ publicSide: null }, async (call) => { bodies.add((await call('GET', P, { token: null })).text); });
  assert.deepEqual([...bodies], [JSON.stringify(NOT_FOUND_BODY)]);
});

test('my profile: ETag, the write headers and the preconditions as they arrive; 201 only when it is created', async () => {
  const calls = [];
  await withServer({ publicSide: fakeSide(calls) }, async (call) => {
    const mine = await call('GET', '/me/profile');
    assert.deepEqual([mine.status, mine.headers.get('etag'), mine.body.suggestion], [200, 'W/"p-3"', 'purp4821']);
    assert.deepEqual(last(calls, 'profiles.getMine'), { userId: 'ua' });
    const missing = await call('PUT', '/me/profile', { headers: { 'if-none-match': '*' }, body: { line: 'hi' } });
    assert.deepEqual([missing.status, missing.body.code], [428, 'PRECONDITION_REQUIRED']);
    assert.equal(last(calls, 'profiles.putMine'), undefined);
    const created = await call('PUT', '/me/profile', { headers: { ...W, 'if-none-match': '*' }, body: { handle: 'purp4821', line: 'hi', colors: ['#112233'], userId: 'ub' } });
    assert.deepEqual([created.status, created.headers.get('etag')], [201, 'W/"p-3"']);
    assert.deepEqual(last(calls, 'profiles.putMine'), { userId: 'ua', ...ORDER, ifMatch: null, ifNoneMatch: '*', handle: 'purp4821', line: 'hi', colors: ['#112233'] });
    const changed = await call('PUT', '/me/profile', { headers: { ...W, 'if-match': 'W/"p-3"' }, body: { line: 'new' } });
    assert.equal(changed.status, 200);
    assert.deepEqual(last(calls, 'profiles.putMine'), { userId: 'ua', ...ORDER, ifMatch: 'W/"p-3"', ifNoneMatch: null, handle: undefined, line: 'new', colors: undefined });
    assert.equal((await call('PUT', '/me/profile', { headers: { ...W, 'idempotency-key': 'k-replay', 'if-none-match': '*' }, body: {} })).status, 200, 'a replayed creation is not a 201');
  });
});

// The real services decide the precondition before any transaction: the library transaction of these fails the test if it is reached.
const noTx = { read: async () => assert.fail('no read'), mutate: async () => assert.fail('no transaction') };

test('my profile and folders over the real services: no precondition → 428, a malformed or double one → 400', async () => {
  const profiles = createProfiles({ libraryTx: noTx, doorStore: { insertDoorInTx: async () => assert.fail('no door') } });
  const folders = createFolders({ libraryTx: noTx });
  await withServer({ publicSide: { ...fakeSide([]), profiles, folders } }, async (call) => {
    const put = (headers) => call('PUT', '/me/profile', { headers: { ...W, ...headers }, body: { line: 'hi' } });
    assert.deepEqual([(await put({})).status, (await put({})).body.code], [428, 'PRECONDITION_REQUIRED']);
    for (const headers of [{ 'if-match': '"3"' }, { 'if-none-match': 'W/"p-3"' }, { 'if-match': 'W/"p-3"', 'if-none-match': '*' }]) {
      const r = await put(headers);
      assert.deepEqual([r.status, r.body.code, r.body.detail.reason], [400, 'INPUT_INVALID', 'PRECONDITION'], JSON.stringify(headers));
    }
    const patch = (headers, body = { name: 'Next' }) => call('PATCH', `/folders/${FOLDER}`, { headers: { ...W, ...headers }, body });
    assert.deepEqual([(await patch({})).status, (await patch({})).body.code], [428, 'PRECONDITION_REQUIRED']);
    assert.equal((await call('POST', `/folders/${FOLDER}/delete`, { headers: W, body: {} })).status, 428);
    const bad = await patch({ 'if-match': 'W/"p-3"' });
    assert.deepEqual([bad.status, bad.body.detail.reason], [400, 'EXPECTED_VERSION']);
    const check = await call('GET', '/me/profile/handle-check?handle=a');
    assert.deepEqual([check.status, check.body.detail.reason], [400, 'HANDLE_FORMAT']);
  });
});

test('folders: 201 with ETag on creation, If-Match `W/"f-<v>"` as the expected version, and the orders as the store receives them', async () => {
  const calls = [];
  await withServer({ publicSide: fakeSide(calls) }, async (call) => {
    assert.deepEqual((await call('GET', '/folders')).body.items.map((f) => f.folderId), [FOLDER]);
    for (const [method, p] of SIGNED_ROUTES.filter(([m, p2]) => m !== 'GET' && p2.includes('/folders'))) {
      const r = await call(method, p, { body: { name: 'x' } });
      assert.deepEqual([r.status, r.body.code], [428, 'PRECONDITION_REQUIRED'], `${method} ${p}`);
    }
    const created = await call('POST', '/folders', { headers: W, body: { name: 'Drafts', beatIds: ['b1'] } });
    assert.deepEqual([created.status, created.headers.get('etag')], [201, 'W/"f-4"']);
    assert.deepEqual(last(calls, 'folders.create'), { userId: 'ua', ...ORDER, name: 'Drafts', beatIds: ['b1'] });
    assert.equal((await call('POST', '/folders', { headers: { ...W, 'idempotency-key': 'k-replay' }, body: { name: 'Drafts' } })).status, 200);
    for (const ifMatch of ['W/"f-4"', '"f-4"', '4']) {
      await call('PATCH', `/folders/${FOLDER}`, { headers: { ...W, 'if-match': ifMatch }, body: { visibility: 'PUBLIC' } });
      assert.deepEqual(last(calls, 'folders.update'), { userId: 'ua', ...ORDER, folderId: FOLDER, expectedVersion: '4', name: undefined, visibility: 'PUBLIC' }, ifMatch);
    }
    await call('PATCH', `/folders/${FOLDER}`, { headers: W, body: { name: 'Next', expectedVersion: '7' } });
    assert.equal(last(calls, 'folders.update').expectedVersion, '7', 'without If-Match, the version of the body');
    await call('POST', `/folders/${FOLDER}/delete`, { headers: { ...W, 'if-match': 'W/"f-4"' }, body: {} });
    assert.deepEqual(last(calls, 'folders.remove'), { userId: 'ua', ...ORDER, folderId: FOLDER, expectedVersion: '4' });
    const added = await call('POST', `/folders/${FOLDER}/items`, { headers: W, body: { beatIds: ['b1', 'b2'] } });
    assert.deepEqual([added.status, added.body.added, added.headers.get('etag')], [200, 2, 'W/"f-4"']);
    assert.deepEqual(last(calls, 'folders.addItems'), { userId: 'ua', ...ORDER, folderId: FOLDER, beatIds: ['b1', 'b2'] });
    await call('POST', `/folders/${FOLDER}/items/remove`, { headers: W, body: { beatIds: ['b2'] } });
    assert.deepEqual(last(calls, 'folders.removeItems'), { userId: 'ua', ...ORDER, folderId: FOLDER, beatIds: ['b2'] });
  });
});

test('moderation: holds of the owner, one appeal and a report need a session and an Idempotency-Key; a service wait becomes Retry-After', async () => {
  const calls = [];
  const fail = {};
  await withServer({ publicSide: fakeSide(calls, { fail }) }, async (call) => {
    assert.deepEqual([(await call('GET', '/moderation')).body, last(calls, 'moderation.mine')], [{ holds: [] }, { userId: 'ua' }]);
    const K = { 'idempotency-key': 'k-1' };
    const noKey = await call('POST', `/moderation/reports/${REPORT}/appeal`, { body: { statement: 'mine' } });
    assert.deepEqual([noKey.status, noKey.body.code], [428, 'PRECONDITION_REQUIRED']);
    const appeal = await call('POST', `/moderation/reports/${REPORT}/appeal`, { headers: K, body: { statement: 'mine', evidence: [] } });
    assert.deepEqual([appeal.status, appeal.body.appealId], [201, 'ma-1']);
    assert.deepEqual(last(calls, 'moderation.appeal'), { userId: 'ua', idempotencyKey: 'k-1', reportId: REPORT, statement: 'mine', evidence: [] });
    assert.equal((await call('POST', `/moderation/reports/${REPORT}/appeal`, { headers: { 'idempotency-key': 'k-replay' }, body: { statement: 'mine' } })).status, 200);

    const report = { target: { kind: 'BEAT', handle: 'purp4821', beatId: 'b1' }, reason: 'COPYRIGHT', details: 'mine', evidence: [], sworn: true, reporterId: 'ub' };
    assert.equal((await call('POST', '/public/reports', { body: report })).status, 428);
    assert.equal(last(calls, 'moderation.report'), undefined);
    const sent = await call('POST', '/public/reports', { headers: K, body: report });
    assert.deepEqual([sent.status, sent.body.reportId], [201, REPORT]);
    assert.deepEqual(last(calls, 'moderation.report'), { reporterId: 'ua', idempotencyKey: 'k-1', target: report.target, reason: 'COPYRIGHT', details: 'mine', evidence: [], sworn: true },
      'the session names who reports, never the body');
    assert.equal((await call('POST', '/public/reports', { headers: { 'idempotency-key': 'k-replay' }, body: report })).status, 200);
    // The daily limit of the service: 429 with Retry-After in seconds.
    fail['moderation.report'] = new CatalogQueryError('REPORT_RATE_LIMITED', 429, 'too many reports today', { retryAfterMs: 119_500 });
    const limited = await call('POST', '/public/reports', { headers: K, body: report });
    assert.deepEqual([limited.status, limited.body.code, limited.headers.get('retry-after')], [429, 'REPORT_RATE_LIMITED', '120']);
    // The cool-down of the handle names a date: Retry-After counts down to it.
    fail['profiles.putMine'] = new CatalogQueryError('HANDLE_CHANGE_COOLDOWN', 429, 'cooling', { retryAt: new Date(Date.now() + 3_600_000).toISOString() });
    const cooling = await call('PUT', '/me/profile', { headers: { ...W, 'if-match': 'W/"p-3"' }, body: { handle: 'next4821' } });
    assert.equal(cooling.status, 429);
    assert.ok(Number(cooling.headers.get('retry-after')) > 3500 && Number(cooling.headers.get('retry-after')) <= 3600, cooling.headers.get('retry-after'));
  });
});

// The counting is what is tested: the same rules with small numbers (the real ones are thousands of requests).
const FEW = Object.fromEntries(Object.entries(PUBLIC_LIMITS).map(([name, rule]) => [name, { ...rule, max: { profile: 20, accessItems: 400 }[name] ?? 10 }]));

test('limits: 429 RATE_LIMITED with Retry-After per origin, twice as much with a session, a new window later; a refused request reaches no service', async () => {
  const calls = [];
  const clock = { t: 1_800_000_000_000 };
  const side = fakeSide(calls, { limits: createPublicLimits({ limits: FEW, now: () => clock.t }) });
  const hit = async (call, n, method, p, options) => { let r; for (let i = 0; i < n; i++) r = await call(method, p, options); return r; };
  await withServer({ publicSide: side }, async (call) => {
    const anon = { token: null, ip: '203.0.113.7' };
    assert.equal((await hit(call, FEW.profile.max, 'GET', P, anon)).status, 200);
    clock.t += 20_000;
    const served = calls.length;
    const refused = await call('GET', P, anon);
    assert.deepEqual([refused.status, refused.body.code, refused.headers.get('retry-after'), refused.headers.get('cache-control')], [429, 'RATE_LIMITED', '40', 'no-store']);
    assert.deepEqual(refused.body.detail, { retryAfterMs: 40_000 });
    assert.equal(calls.length, served, 'the gallery was not asked');
    assert.equal((await call('GET', `${P}/beats/b1`, anon)).status, 429, 'one beat counts with the profile');
    assert.equal((await call('GET', `${P}/beats`, anon)).status, 200, 'the lists have their own count');
    assert.equal((await call('GET', P, { token: null, ip: '203.0.113.8' })).status, 200, 'another origin is not affected');
    // A session counts by account, with twice the room, wherever it comes from.
    assert.equal((await hit(call, FEW.profile.max * 2, 'GET', P, { ip: '203.0.113.7' })).status, 200);
    assert.equal((await call('GET', P, { ip: '198.51.100.1' })).status, 429);
    assert.equal((await call('GET', P, { token: 'tok-b', ip: '203.0.113.7' })).status, 200);
    clock.t += 40_000;
    assert.equal((await call('GET', P, anon)).status, 200, 'the next window');

    assert.equal((await hit(call, FEW.tags.max, 'GET', `${P}/tags`, anon)).status, 200);
    assert.equal((await call('GET', `${P}/tags`, anon)).status, 429);
    assert.equal((await hit(call, FEW.handleCheck.max, 'GET', '/me/profile/handle-check?handle=purp4821')).status, 200);
    const check = await call('GET', '/me/profile/handle-check?handle=purp4821');
    assert.deepEqual([check.status, check.body.code, check.headers.get('retry-after')], [429, 'RATE_LIMITED', '60']);
    assert.equal((await call('GET', '/me/profile/handle-check?handle=purp4821', { token: 'tok-b' })).status, 200, 'per account');
  });
});

test('limits: the files of the batch access count per hour, whatever the number of requests', async () => {
  const calls = [];
  const clock = { t: 1_800_000_000_000 };
  const side = fakeSide(calls, { limits: createPublicLimits({ limits: FEW, now: () => clock.t }) });
  const items = Array.from({ length: 48 }, (_, i) => ({ beatId: `b${i}`, slotKey: 'ARTWORK' }));
  await withServer({ publicSide: side }, async (call) => {
    const anon = { token: null, ip: '203.0.113.9', body: { items } };
    const full = Math.floor(FEW.accessItems.max / items.length);
    for (let i = 0; i < full; i++) assert.equal((await call('POST', `${P}/access`, anon)).status, 201, `request ${i}`);
    const refused = await call('POST', `${P}/access`, anon);
    assert.deepEqual([refused.status, refused.body.code, refused.headers.get('retry-after')], [429, 'RATE_LIMITED', '3600']);
    assert.equal(calls.filter(([n]) => n === 'gallery.access').length, full);
    assert.equal((await call('POST', `${P}/access`, { ...anon, body: { items: items.slice(0, 8) } })).status, 201, 'what is left of the hour still fits a smaller batch');
    clock.t += 60 * 60_000;
    assert.equal((await call('POST', `${P}/access`, anon)).status, 201, 'the next hour');
  });
});

test('PROFILE sessions share visitor hashes and quotas, and hide missing doors', async () => {
  const seen = [];
  const share = require('../../catalog/share-public').createSharePublic({
    pool: { query() {} }, doorStore: { resolveToken() {} }, sharedMedia: { issueSharedAccessMany() {} },
    libraryTx: { read() {}, deriveWrite() {} }, keyring: require('../helpers/catalog-file-keys.cjs').testKeyring(),
    limits: createShareLimits({ limits: { ...SHARE_LIMITS, session: { max: 30, windowMs: 60_000 } } }),
    visitorDirect: {
      session(input) { seen.push(input); return { session_id: 's' }; },
      reportFlood(input) { seen.push(input); return { accepted: true }; },
      stop(input) { seen.push(input); return { released: true }; },
    },
  });
  const sessions = share.sessionsFor(({ handle }) => {
    if (handle !== 'purp4821') throw notFound('profile');
    return 'profile-door';
  });
  await withServer({ publicSide: { sessions } }, async call => {
    const visitor = 'A'.repeat(43);
    const post = (path, extra = {}) => call('POST', path, { token: null, body: { visitor, ...extra } });
    assert.deepEqual((await post(P + '/session')).body, { session_id: 's' });
    assert.equal(seen[0].doorId, 'profile-door');
    assert.match(seen[0].originHash, /^[a-f0-9]{64}$/);
    assert.equal(seen[0].visitorHash, require('node:crypto').createHash('sha256').update('bg-visitor:v1|' + visitor).digest('hex'));
    assert.deepEqual((await post(P + '/session/report', { sessionId: 's', code: 'FLOOD_WAIT', retryAfterMs: 6000 })).body, { accepted: true });
    assert.deepEqual((await post(P + '/session/stop', { sessionId: 's' })).body, { released: true });
    assert.ok(seen.every(x => x.visitorHash === seen[0].visitorHash && !('visitor' in x)));
    assert.deepEqual((await post('/public/profiles/missing/session')).body, NOT_FOUND_BODY);
    for (let i = 2; i < 30; i++) assert.equal((await post(P + '/session')).status, 200);
    const limited = await post(P + '/session');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });
});

// PostgreSQL de mentira para una avalancha: `size` conexiones, una vuelta del bucle por sentencia, un cerrojo de transacción de verdad (el que espera ocupa su
// conexión y vence al segundo, como statement_timeout) y los arriendos en memoria. Mide cuánto espera por una conexión quien no es visitante.
function rushDb({ size = 10, bots = 4 } = {}) {
  const leases = []; const queue = []; let free = size;
  const lock = { held: false, waiting: [] };
  const sleep = () => new Promise((r) => setImmediate(r));
  const live = (where) => leases.filter((l) => l.live && where(l)).length;
  const takeLock = () => new Promise((resolve, reject) => {
    if (!lock.held) { lock.held = true; resolve(); return; }
    const w = { resolve };
    const timer = setTimeout(() => { lock.waiting.splice(lock.waiting.indexOf(w), 1); reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })); }, 1000);
    w.resolve = () => { clearTimeout(timer); resolve(); };
    lock.waiting.push(w);
  });
  function client() {
    let mine = false;
    return {
      async query(sql, p) {
        await sleep();
        if (sql === 'COMMIT' || sql === 'ROLLBACK') { if (mine) { mine = false; const next = lock.waiting.shift(); if (next) next.resolve(); else lock.held = false; } return { rows: [], rowCount: 0 }; }
        if (sql.includes('pg_advisory_xact_lock')) { assert.deepEqual(p, [VISITOR_LOCK_KEY]); await takeLock(); mine = true; return { rows: [], rowCount: 1 }; }
        const one = (row) => ({ rows: [row], rowCount: 1 });
        if (sql.includes('AS user_live')) return one({ session_id: null, user_live: live((l) => l.user_id === p[0]), door_live: live((l) => l.door === p[4]), origin_live: live((l) => l.origin === p[5]) });
        if (sql.includes('WITH cand AS')) {
          const all = Array.from({ length: bots }, (_, i) => ({ id: `Bot9${i}`, n: live((l) => l.bot_id === `Bot9${i}`) })).sort((a, b) => a.n - b.n);
          return one({ families: 1, open_drawers: 1, eligible: bots, id: all[0].n < p[1] ? all[0].id : null, family_id: 'A' });
        }
        if (sql.startsWith('INSERT INTO direct_session_leases')) {
          const l = { session_id: p[0], user_id: p[1], web_session_hash: p[2], bot_id: p[3], family_id: p[4], status: 'RESERVED', replaces: null, created_at: p[6], expires_at: p[7], renewals: 0, door: p[8], origin: p[9], live: true, eligible: true };
          leases.push(l); return one(l);
        }
        const l = leases.find((x) => x.session_id === p?.[0]);
        if (sql.includes("SET status = 'RELEASED'")) { l.live = false; return { rows: [], rowCount: 1 }; }
        if (l) { if (sql.startsWith('UPDATE')) Object.assign(l, { status: 'ACTIVE', expires_at: p[2] }); return one(l); }
        if (sql.includes('d.chat_id')) return one({ chat_id: '-1001', state: 'OPEN' });
        return { rows: [], rowCount: 0 };
      },
      release() { const next = queue.shift(); if (next) next(); else free += 1; },
    };
  }
  const connect = () => new Promise((resolve, reject) => {
    if (free > 0) { free -= 1; resolve(client()); return; }
    const mine = () => { clearTimeout(timer); resolve(client()); };
    const timer = setTimeout(() => { queue.splice(queue.indexOf(mine), 1); reject(new Error('timeout exceeded when trying to connect')); }, 5000);
    queue.push(mine);
  });
  return { leases, live, pool: { connect, query() { throw new Error('unused'); } } };
}

test('rush: 300 visitors of one profile at once, 100 of them behind one IP, all get in and keep the rest of the app served; leaving frees the place', async (t) => {
  const db = rushDb();
  const visitorDirect = createVisitorDirect({ drawers: createDrawers({ pool: db.pool, principal: 'VISITOR' }),
    sessionSource: async ({ botId }) => ({ transport_id: botId }), bindBuilder: async (s) => ({ ...s, temp_auth: {} }) });
  const share = require('../../catalog/share-public').createSharePublic({
    pool: db.pool, doorStore: { resolveToken() {} }, sharedMedia: { issueSharedAccessMany() {} }, libraryTx: { read() {}, deriveWrite() {} },
    keyring: require('../helpers/catalog-file-keys.cjs').testKeyring(), visitorDirect,
  });
  const sessions = share.sessionsFor(() => 'door-00000000-0000-4000-8000-000000000001');
  await withServer({ publicSide: { ...fakeSide([]), sessions } }, async (call) => {
    const items = Array.from({ length: 24 }, (_, i) => ({ beatId: `b${i}`, slotKey: 'ARTWORK' }));
    const seen = {}; const waits = [];
    // 100 requests in the air at most: one test process is both ends of every socket. The 300 visits overlap all the same.
    let air = 0; const line = [];
    const over = async (fn) => {
      if (air >= 100) await new Promise((r) => line.push(r)); else air += 1;
      try { return await fn(); } finally { if (line.length) line.shift()(); else air -= 1; }
    };
    const visit = async (n, ip) => {
      const as = { token: null, ip };
      const visitor = `v${n}`.padEnd(43, 'A');
      const ok = async (method, path, body) => { const r = await over(() => call(method, path, { ...as, ...(body ? { body } : {}) })); seen[r.status] = (seen[r.status] || 0) + 1; return r.body; };
      await ok('GET', P);
      const lease = ok('POST', `${P}/session`, { visitor });
      await ok('GET', `${P}/beats`);
      await ok('POST', `${P}/access`, { items });
      const { session_id: sessionId } = await lease;
      await ok('POST', `${P}/session`, { visitor, sessionId, tempAuthMetadata: { expiresAt: Math.floor(Date.now() / 1000) + 600 } });
      return () => ok('POST', `${P}/session/stop`, { visitor, sessionId });
    };
    // Mientras tanto, otra parte de la aplicación pide una conexión cada 20 ms.
    let rushing = true;
    const app = (async () => { while (rushing) { const at = performance.now(); (await db.pool.connect()).release(); waits.push(performance.now() - at); await new Promise((r) => setTimeout(r, 20)); } })();
    const at = performance.now();
    const leave = await Promise.all(Array.from({ length: 300 }, (_, i) => visit(i, i < 100 ? '203.0.113.7' : `198.51.${100 + (i >> 8)}.${i & 255}`))).finally(() => { rushing = false; });
    const took = performance.now() - at;
    await app;
    assert.deepEqual(Object.keys(seen), ['200', '201'], 'nobody was refused');
    assert.equal(db.live(() => true), 300);
    for (let b = 0; b < 4; b++) assert.equal(db.live((l) => l.bot_id === `Bot9${b}`), 75, 'spread over the bots');
    const worst = Math.max(...waits);
    t.diagnostic(`300 visits in ${Math.round(took)} ms; worst wait of the app for a connection ${Math.round(worst)} ms`);
    assert.ok(worst < 1000, `the rest of the app waited ${worst} ms`);
    await Promise.all(leave.map((out) => out()));
    assert.equal(db.live(() => true), 0);
  });
});
