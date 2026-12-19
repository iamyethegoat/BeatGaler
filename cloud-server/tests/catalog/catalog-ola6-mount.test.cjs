'use strict';
// Ola 6 — montaje del historial y de Cowork en /catalog/v1: con sus banderas apagadas (servicios null) cada ruta responde 404 NOT_FOUND
// antes de mirar cabeceras, cuerpo o SQL; encendidas, cada ruta llega a su servicio con el actor y la sesión web de la sesión, los campos
// del cuerpo elegidos uno a uno, las cabeceras de orden (428 sin ellas) e If-Match tal cual. A quien no es el dueño, PLAN_REQUIRED se le
// responde como el mismo 404. Con los servicios reales sobre dobles de SQL: el cuerpo nunca elige el actor ni el dueño.
// Servidor en 127.0.0.1 (política loopback); sin DB ni Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createCatalogRouter } = require('../../catalog/routes.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { createCoworkEdits } = require('../../catalog/cowork-edits.js');
const { createCoworkReads } = require('../../catalog/cowork-reads.js');
const { createCowork } = require('../../catalog/cowork.js');
const { createHistory } = require('../../catalog/history.js');
const catalogManifest = require('../../catalog/api-manifest.json');

const SESSION = 'a'.repeat(64);
const G = '00000000-0000-4000-8000-0000000000a1';
const H = '00000000-0000-4000-8000-0000000000b1';
const W = { 'idempotency-key': 'k-1', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
const ON = { historyEnabled: true, coworkEnabled: true };
// Lo que un cliente malicioso intentaría colar en cualquier cuerpo.
const HOSTILE = { userId: 'ub', actorId: 'ub', ownerId: 'ub', viewerId: 'ub', webSessionHash: 'b'.repeat(64), uid: 'ub', grantId: 'evil', beatId: 'evil', operationId: 'evil' };
const authenticate = (req, res) => {
  if (req.headers.authorization !== 'Bearer tok') { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return { id: 'ua' };
};
const getActor = () => ({ userId: 'ua', sessionHash: SESSION });
const baseServices = { authority: { resolveContext: async () => ({ authority: 'POSTGRES', revision: '1' }) }, queries: {} };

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

const OP = `/cowork/${G}/operations/top-1`;
const PART = `${OP}/parts/m0`;
// [method, path, servicio llamado, ¿cabeceras de orden?]: 'write' = Idempotency-Key + era/época, 'era' = era/época, null = lectura.
const ROUTES = [
  ['GET', '/beats/b1/history', 'listHistory', null],
  ['GET', `/beats/b1/history/${H}`, 'getHistory', null],
  ['POST', `/beats/b1/history/${H}/files/MASTER/access`, 'issueHistoryAccess', null],
  ['POST', `/beats/b1/history/${H}/restore`, 'restore', 'write'],
  ['GET', '/cowork?side=received', 'list', null],
  ['GET', '/cowork/folders', 'listFolders', null],
  ['POST', '/cowork/invites', 'invite', 'write'],
  ['POST', '/cowork/links', 'inviteLink', 'write'],
  ['POST', '/cowork/links/preview', 'previewLink', null],
  ['POST', '/cowork/links/accept', 'acceptLink', 'write'],
  ...['accept', 'decline', 'leave', 'revoke', 'cancel'].map((op) => ['POST', `/cowork/${G}/${op}`, op, 'write']),
  ['GET', `/cowork/${G}/beats`, 'listBeats', null],
  ['GET', `/cowork/${G}/beats/b1`, 'getBeat', null],
  ['PATCH', `/cowork/${G}/beats/b1`, 'patchBeat', 'write'],
  // Decisiones del propietario (2026-12-19): el colaborador lee y restaura el historial por su permiso y pone sus propias estrellas.
  ['GET', `/cowork/${G}/beats/b1/history`, 'guestListHistory', null],
  ['GET', `/cowork/${G}/beats/b1/history/${H}`, 'guestGetHistory', null],
  ['POST', `/cowork/${G}/beats/b1/history/${H}/files/MASTER/access`, 'guestIssueHistoryAccess', null],
  ['POST', `/cowork/${G}/beats/b1/history/${H}/restore`, 'restoreVersion', 'write'],
  ['PATCH', `/cowork/${G}/beats/b1/rating`, 'rateBeat', null],
  ['POST', `/cowork/${G}/operations`, 'createOperation', 'write'],
  ['GET', OP, 'getOperation', 'era'],
  ['POST', `${OP}/cancel`, 'cancelOperation', 'era'],
  ['POST', `${OP}/commit`, 'commitOperation', 'era'],
  ['POST', `${PART}/send-ticket`, 'issueSendTicket', 'era'],
  ['POST', `${PART}/send-report`, 'reportSend', 'era'],
  ['PUT', `${PART}/direct-receipt`, 'submitReceipt', 'era'],
];

// Dobles que anotan [servicio, entrada] y devuelven lo mínimo de la forma real. `fail(name)` → error que lanzar en lugar de responder.
function fakes(calls, fail = () => null) {
  const record = (name, out) => async (input) => {
    calls.push([name, input]);
    const error = fail(name);
    if (error) throw error;
    return typeof out === 'function' ? out(input) : out;
  };
  const grant = (state) => ({ grantId: G, state, version: '2', replay: false });
  return {
    history: {
      listHistory: record('listHistory', { currentVersion: '8', items: [], next: null }),
      getHistory: record('getHistory', { historyId: H, files: [] }),
      issueHistoryAccess: record('issueHistoryAccess', { fileId: 'f1' }),
      restore: record('restore', { beatId: 'b1', version: '9', revision: '3', changed: { fields: ['name'], slots: [] }, replay: false }),
    },
    cowork: {
      grants: {
        list: record('list', { items: [], next: null }),
        invite: record('invite', (a) => ({ ...grant('PENDING'), version: '1', replay: a.idempotencyKey === 'k-again' })),
        inviteLink: record('inviteLink', { ...grant('PENDING'), path: '/collab#token' }),
        previewLink: record('previewLink', { state: 'PENDING', grantId: null }),
        acceptLink: record('acceptLink', grant('ACTIVE')),
        accept: record('accept', grant('ACTIVE')), decline: record('decline', grant('CLOSED')), leave: record('leave', grant('CLOSED')),
        revoke: record('revoke', grant('CLOSED')), cancel: record('cancel', grant('CLOSED')),
      },
      reads: {
        listBeats: record('listBeats', { grantId: G, grantVersion: '2', items: [], next: null }),
        getBeat: record('getBeat', { grantId: G, grantVersion: '2', beat: { beatId: 'b1', version: '12', etag: '"12"' } }),
        listFolders: record('listFolders', { items: [] }),
      },
      edits: {
        patchBeat: record('patchBeat', { beatId: 'b1', version: '13', revision: '4', noop: false, replay: false }),
        restoreVersion: record('restoreVersion', { beatId: 'b1', version: '14', revision: '5', changed: { fields: ['tags'], slots: [] }, replay: false }),
      },
      history: {
        listHistory: record('guestListHistory', { currentVersion: '8', items: [], next: null }),
        getHistory: record('guestGetHistory', { historyId: H, files: [] }),
        issueHistoryAccess: record('guestIssueHistoryAccess', { fileId: 'f1' }),
      },
      ratings: { rateBeat: record('rateBeat', (a) => ({ beatId: a.beatId, ownerId: 'uo', rating: a.rating })) },
    },
    operations: { cowork: {
      createOperation: record('createOperation', { operationId: 'top-1', created: true }),
      getOperation: record('getOperation', { operationId: 'top-1' }),
      cancelOperation: record('cancelOperation', { operationId: 'top-1', status: 'CANCELED' }),
      commitOperation: record('commitOperation', { status: 202, operation: { operationId: 'top-1', status: 'VERIFYING' } }),
    } },
    direct: { cowork: {
      issueSendTicket: record('issueSendTicket', { operationId: 'top-1', partKey: 'm0', attempt: 1 }),
      reportSend: record('reportSend', { state: 'REJECTED' }),
      submitReceipt: record('submitReceipt', { operationId: 'top-1', partKey: 'm0' }),
    } },
    doors: { sharedMedia: { issueSharedAccess: record('issueSharedAccess', { fileId: 'f1' }) } },
    copies: { saveCopy: record('saveCopy', { beatId: 'b-copy', replay: false }) },
  };
}

test('the manifest lists exactly these Ola 6 routes', () => {
  const listed = catalogManifest.endpoints.filter((e) => e.task.startsWith('Ola 6')).map((e) => `${e.method} ${e.path}`).sort();
  const norm = (p) => p.split('?')[0].replace(G, ':grantId').replace(H, ':historyId').replace('/top-1', '/:id').replace('/parts/m0', '/parts/:partKey')
    .replace(":grantId/beats/b1", ":grantId/beats/:beatId").replace('/beats/b1/history', '/beats/:id/history').replace('/beats/b1', '/beats/:beatId').replace('/files/MASTER', '/files/:slotKey');
  assert.deepEqual(ROUTES.map(([m, p]) => `${m} ${norm(p)}`).sort(), listed);
  assert.equal(catalogManifest.version, 25);
});

test('the manifest documents the mixed gallery (Ola 6): shared=only, owner/grant, totalShared and the SHARED pseudo-facet', () => {
  const of = (method, path) => catalogManifest.endpoints.find((e) => e.method === method && e.path === path);
  const beats = of('GET', '/beats');
  assert.match(beats.query.shared, /^only/);
  assert.match(beats.query.shared, /SHARED_SCOPE/);
  assert.match(beats.item, /owner\?, grant\?}$/);
  assert.match(beats.response, /totalShared\?}$/);
  for (const field of ['owner{userId, handle, displayName}', 'grant{grantId, grantVersion, era, epoch}', 'MI puntuación personal', 'nunca la del dueño', 'CURSOR_STALE', 'idéntica']) assert.ok(beats.cowork.includes(field), field);
  // Decisión del propietario (2026-12-19): el colaborador también restaura por su permiso, salvo la puntuación del dueño.
  assert.match(of('POST', '/cowork/:grantId/beats/:beatId/history/:historyId/restore').notes, /salvo la puntuación del dueño/);
  assert.match(of('PATCH', '/cowork/:grantId/beats/:beatId/rating').notes, /nunca cambia la puntuación del dueño/i);
  const facets = of('GET', '/facets');
  assert.match(facets.response, /sharedFacet\?}$/);
  assert.ok(facets.cowork.includes("{key:'SHARED', label:'Shared', count, fixed:true}"));
  assert.ok(of('GET', '/facets/active').cowork);
  // Decisión del propietario (2026-12-19): solo carpetas; la carpeta compartida abierta es shared=only&grant=.
  assert.match(beats.query.grant, /shared=only/);
  for (const path of ['/cowork/invites', '/cowork/links']) assert.ok(of('POST', path).errors.some((e) => e.includes('SCOPE_FOLDER_ONLY')), path);
  assert.match(of('GET', '/cowork/folders').response, /owner \{userId, handle, displayName\}/);
});

test('flags off: every Ola 6 route answers 404 NOT_FOUND before headers or body, and /context announces neither', async () => {
  const calls = [];
  const f = fakes(calls);
  for (const services of [
    { history: null, cowork: null, operations: f.operations, direct: f.direct },
    // Solo historial: Cowork sigue apagado.
    { history: f.history, cowork: null, operations: f.operations, direct: f.direct },
  ]) {
    const s = await serve(services);
    try {
      for (const [method, p, name] of ROUTES) {
        if (services.history && f.history[name]) continue;
        const r = await s.call(method, `/catalog/v1${p}`, {}, method === 'GET' ? undefined : { ...HOSTILE });
        assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], `${method} ${p}`);
      }
      const caps = (await s.call('GET', '/catalog/v1/context')).body.capabilities;
      assert.deepEqual([caps.history, caps.cowork], [Boolean(services.history), false]);
    } finally { await s.close(); }
  }
  assert.deepEqual(calls, [], 'nothing is called while the flags are off');
  // With the doors and copies on but Cowork off, asking as a collaborator ({grantId}) is the same 404 and reaches nothing.
  const s = await serve({ doors: f.doors, copies: f.copies, cowork: null });
  try {
    for (const [p, body] of [['/shared/uo/beats/b1/files/MASTER/access', { grantId: G }], ['/copies', { ownerId: 'uo', beatId: 'b1', grantId: G }]]) {
      const r = await s.call('POST', `/catalog/v1${p}`, W, body);
      assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], p);
    }
    assert.deepEqual(calls, []);
  } finally { await s.close(); }
});

test('flags on: every route reaches its service with the session actor; orders need their headers; ETags are strong', async () => {
  const calls = [];
  const f = fakes(calls);
  const s = await serve({ ...f, cowork: f.cowork, history: f.history });
  try {
    const caps = (await s.call('GET', '/catalog/v1/context')).body.capabilities;
    assert.deepEqual([caps.history, caps.cowork], [true, true]);
    // Without their order headers, orders are 428 and reach nothing.
    for (const [method, p, , headers] of ROUTES.filter(([, , , h]) => h)) {
      const r = await s.call(method, `/catalog/v1${p}`, { 'if-match': '"12"' }, method === 'GET' ? undefined : {});
      assert.deepEqual([r.status, r.body.code], [428, 'PRECONDITION_REQUIRED'], `${method} ${p} (${headers})`);
    }
    assert.deepEqual(calls, []);
    // Every route is mounted: it reaches its own service, as the session's user, whatever the body says.
    for (const [method, p, name] of ROUTES) {
      const r = await s.call(method, `/catalog/v1${p}`, { ...W, 'if-match': '"12"' }, method === 'GET' ? undefined : { ...HOSTILE });
      assert.ok(r.status < 400, `${method} ${p} → ${r.status} ${JSON.stringify(r.body)}`);
      const [called, input] = calls.at(-1);
      assert.equal(called, name, `${method} ${p}`);
      assert.equal(input.userId, 'ua', `${method} ${p}: the actor comes from the session`);
      for (const k of ['actorId', 'ownerId', 'viewerId', 'uid']) assert.equal(Object.hasOwn(input, k), false, `${method} ${p}: ${k}`);
      if (Object.hasOwn(input, 'webSessionHash')) assert.equal(input.webSessionHash, SESSION, `${method} ${p}: the web session comes from the session`);
      if (p.includes(G)) assert.equal(input.grantId, G, `${method} ${p}: the grant comes from the path`);
      if (Object.hasOwn(input, 'beatId') && p.includes('/b1')) assert.equal(input.beatId, 'b1', `${method} ${p}: the beat comes from the path`);
      if (Object.hasOwn(input, 'operationId')) assert.equal(input.operationId, 'top-1', `${method} ${p}`);
    }
    const inputOf = (name) => calls.findLast(([n]) => n === name)[1];
    const order = { idempotencyKey: 'k-1', era: 'era-1', epoch: '1' };
    // The exact inputs of the orders: named body fields only, If-Match as sent.
    const body = { ...HOSTILE, keepCurrentName: true, friendId: 'uf', folderId: null, token: 't'.repeat(22), grantVersion: '2', patch: { tags: ['night'] },
      kind: 'REPLACE', parts: [], keys: [], metadata: { name: 'N' }, sessionId: 's1', attempt: 1, outcome: 'REJECTED', receipt: { messageId: 5 } };
    const send = (method, p) => s.call(method, `/catalog/v1${p}`, { ...W, 'if-match': '"12"' }, { ...body, beatId: 'b1' });
    const restored = await send('POST', `/beats/b1/history/${H}/restore`);
    assert.deepEqual([restored.status, restored.headers.get('etag')], [200, '"9"']);
    assert.deepEqual(inputOf('restore'), { userId: 'ua', ...order, beatId: 'b1', historyId: H, ifMatch: '"12"', keepCurrentName: true });
    const invited = await send('POST', '/cowork/invites');
    assert.equal(invited.status, 201);
    assert.deepEqual(inputOf('invite'), { userId: 'ua', ...order, friendId: 'uf', beatId: 'b1', folderId: null });
    assert.equal((await s.call('POST', '/catalog/v1/cowork/invites', { ...W, 'idempotency-key': 'k-again' }, { friendId: 'uf', beatId: 'b1' })).status, 200, 'a replay answers 200');
    await send('POST', '/cowork/links/accept');
    assert.deepEqual(inputOf('acceptLink'), { userId: 'ua', ...order, token: 't'.repeat(22) }, '/cowork/links/accept is not /cowork/:grantId/accept');
    await send('POST', `/cowork/${G}/revoke`);
    assert.deepEqual(inputOf('revoke'), { userId: 'ua', ...order, grantId: G, ifMatch: '"12"' });
    const patched = await send('PATCH', `/cowork/${G}/beats/b1`);
    assert.deepEqual([patched.status, patched.headers.get('etag')], [200, '"13"']);
    assert.deepEqual(inputOf('patchBeat'), { userId: 'ua', ...order, grantId: G, grantVersion: '2', beatId: 'b1', ifMatch: '"12"', patch: { tags: ['night'] } });
    const created = await send('POST', `/cowork/${G}/operations`);
    assert.equal(created.status, 201);
    assert.deepEqual(inputOf('createOperation'), { userId: 'ua', ...order, grantId: G, grantVersion: '2', ifMatch: '"12"',
      intent: { kind: 'REPLACE', parts: [], keys: [], metadata: { name: 'N' }, beatId: 'b1' } }, 'the intent holds only REPLACE fields');
    const committed = await send('POST', `${OP}/commit`);
    assert.deepEqual([committed.status, committed.body.status], [202, 'VERIFYING']);
    assert.deepEqual(inputOf('commitOperation'), { userId: 'ua', era: 'era-1', epoch: '1', grantId: G, operationId: 'top-1' });
    const ticket = await send('POST', `${PART}/send-ticket`);
    assert.equal(ticket.status, 201);
    assert.deepEqual(inputOf('issueSendTicket'), { userId: 'ua', era: 'era-1', epoch: '1', grantId: G, operationId: 'top-1', partKey: 'm0', webSessionHash: SESSION, sessionId: 's1' });
    await send('POST', `${PART}/send-report`);
    assert.deepEqual(inputOf('reportSend'), { userId: 'ua', era: 'era-1', epoch: '1', grantId: G, operationId: 'top-1', partKey: 'm0', attempt: 1, outcome: 'REJECTED', code: null, retryAfterMs: null });
    await send('PUT', `${PART}/direct-receipt`);
    assert.deepEqual(inputOf('submitReceipt'), { userId: 'ua', era: 'era-1', epoch: '1', grantId: G, operationId: 'top-1', partKey: 'm0', attempt: 1, receipt: { messageId: 5 } });
    // Reads: query values, the epoch header and the strong ETag of the version If-Match needs.
    const listed = await s.call('GET', '/catalog/v1/beats/b1/history?limit=5&cursor=c1', { 'x-catalog-epoch': '1' });
    assert.deepEqual([listed.status, listed.headers.get('etag')], [200, '"8"']);
    assert.deepEqual(inputOf('listHistory'), { userId: 'ua', beatId: 'b1', epoch: '1', limit: 5, cursor: 'c1' });
    assert.equal((await s.call('GET', '/catalog/v1/beats/b1/history?limit=x')).status, 200);
    assert.ok(Number.isNaN(inputOf('listHistory').limit), 'a malformed limit reaches the service as NaN (400 there)');
    assert.equal((await s.call('GET', '/catalog/v1/beats/b1/history?cursor=a&cursor=b')).status, 400, 'a repeated query value is 400');
    await s.call('GET', `/catalog/v1/cowork?side=mine&grantId=${G}&limit=3`);
    assert.deepEqual(inputOf('list'), { userId: 'ua', side: 'mine', limit: 3, cursor: null, grantId: G });
    const beat = await s.call('GET', `/catalog/v1/cowork/${G}/beats/b1`);
    assert.deepEqual([beat.status, beat.headers.get('etag'), beat.headers.get('cache-control')], [200, '"12"', 'no-store']);
    // The collaborator's history (through the grant: never the owner's routes) and personal stars: the grant and beat from the path, the
    // rating alone from the body. The restore through the grant: an order with the grant's version and keepCurrentName from the body.
    const seen = await s.call('GET', `/catalog/v1/cowork/${G}/beats/b1/history?limit=4&cursor=c2`, { 'x-catalog-epoch': '7' });
    assert.deepEqual([seen.status, seen.headers.get('etag')], [200, '"8"']);
    assert.deepEqual(inputOf('guestListHistory'), { userId: 'ua', grantId: G, beatId: 'b1', epoch: '7', limit: 4, cursor: 'c2' });
    await s.call('GET', `/catalog/v1/cowork/${G}/beats/b1/history/${H}`);
    assert.deepEqual(inputOf('guestGetHistory'), { userId: 'ua', grantId: G, beatId: 'b1', epoch: null, historyId: H });
    await s.call('POST', `/catalog/v1/cowork/${G}/beats/b1/history/${H}/files/MASTER/access`, {}, { ...HOSTILE });
    assert.deepEqual(inputOf('guestIssueHistoryAccess'), { userId: 'ua', grantId: G, beatId: 'b1', epoch: null, historyId: H, slotKey: 'MASTER' });
    const restoreByGrant = await send('POST', `/cowork/${G}/beats/b1/history/${H}/restore`);
    assert.deepEqual([restoreByGrant.status, restoreByGrant.headers.get('etag')], [200, '"14"']);
    assert.deepEqual(inputOf('restoreVersion'), { userId: 'ua', ...order, grantId: G, grantVersion: '2', beatId: 'b1', historyId: H, ifMatch: '"12"', keepCurrentName: true });
    const rated = await s.call('PATCH', `/catalog/v1/cowork/${G}/beats/b1/rating`, {}, { ...HOSTILE, rating: 4 });
    assert.deepEqual([rated.status, rated.body], [200, { beatId: 'b1', ownerId: 'uo', rating: 4 }]);
    assert.deepEqual(inputOf('rateBeat'), { userId: 'ua', grantId: G, beatId: 'b1', rating: 4 });
    // The collaborator forms of shared access and saved copies.
    const s2 = await serve({ doors: f.doors, copies: f.copies, cowork: f.cowork });
    try {
      assert.equal((await s2.call('POST', `/catalog/v1/shared/uo/beats/b1/files/MASTER/access`, {}, { grantId: G, viewerId: 'ub' })).status, 201);
      assert.deepEqual(inputOf('issueSharedAccess'), { viewerId: 'ua', ownerId: 'uo', beatId: 'b1', slotKey: 'MASTER', doorToken: null, grantId: G });
      assert.equal((await s2.call('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b1', grantId: G, userId: 'ub' })).status, 201);
      assert.deepEqual(inputOf('saveCopy'), { userId: 'ua', ...order, ownerId: 'uo', beatId: 'b1', doorToken: null, grantId: G });
    } finally { await s2.close(); }
  } finally { await s.close(); }
});

test('a non-owner never learns the owner plan: PLAN_REQUIRED is the same 404 on collaborator routes, 403 only for the owner', async () => {
  const calls = [];
  const plan = () => new CatalogQueryError('PLAN_REQUIRED', 403, 'owner plan unavailable', {});
  const f = fakes(calls, plan);
  const s = await serve({ ...f });
  try {
    const owner = new Set(['invite', 'inviteLink', 'revoke', 'cancel']);
    // GET /cowork lists the session user's own grants and never looks up a plan.
    for (const [method, p, name] of ROUTES.filter(([, , n]) => !f.history[n] && n !== 'list')) {
      const r = await s.call(method, `/catalog/v1${p}`, { ...W, 'if-match': '"12"' }, method === 'GET' ? undefined : {});
      const expected = owner.has(name) ? [403, 'PLAN_REQUIRED'] : [404, 'NOT_FOUND'];
      assert.deepEqual([r.status, r.body.code], expected, `${method} ${p}`);
      assert.deepEqual(r.body.detail, {}, `${method} ${p}`);
    }
  } finally { await s.close(); }
});

test('real services behind the routes: the body never picks the actor or the owner', async () => {
  const W2 = { ...W, 'if-match': '"12"' };
  const queries = [];
  // ownerOf: the grant received by the SESSION user; nothing found → 404 before any transaction.
  const pool = { async query(sql, params) { queries.push([sql, params]); return { rows: [] }; } };
  const noTx = { read: async () => assert.fail('no read'), mutate: async () => assert.fail('no transaction') };
  const edits = createCoworkEdits({ pool, libraryTx: noTx, catalogConfig: ON, resolveAccess: async () => assert.fail('no plan lookup'), doorStore: {}, lockUsers: async () => {} });
  const reads = createCoworkReads({ pool, libraryTx: noTx, catalogConfig: ON, resolveAccess: async () => assert.fail('no plan lookup'), cursorSigner: {} });
  const grants = createCowork({ pool, libraryTx: noTx, catalogConfig: ON, resolveAccess: async () => null, signer: { verify: () => assert.fail('no cursor') } });
  const owners = [];
  const history = { ...createHistory({ catalogConfig: ON, libraryTx: { mutate: async (userId) => { owners.push(userId); throw new CatalogQueryError('NOT_FOUND', 404, 'history is not accessible', {}); } } }) };
  const s = await serve({ cowork: { grants, edits, reads }, history });
  try {
    const patched = await s.call('PATCH', `/catalog/v1/cowork/${G}/beats/b1`, W2, { ...HOSTILE, grantVersion: '2', patch: { tags: ['night'] } });
    assert.deepEqual([patched.status, patched.body.code], [404, 'NOT_FOUND']);
    const listed = await s.call('GET', `/catalog/v1/cowork/${G}/beats`);
    assert.deepEqual([listed.status, listed.body.code], [404, 'NOT_FOUND']);
    const restoredByGrant = await s.call('POST', `/catalog/v1/cowork/${G}/beats/b1/history/${H}/restore`, W2, { ...HOSTILE, grantVersion: '2' });
    assert.deepEqual([restoredByGrant.status, restoredByGrant.body.code], [404, 'NOT_FOUND']);
    assert.equal(queries.length, 3);
    for (const [sql, params] of queries) {
      assert.match(sql, /FROM catalog_cowork WHERE grant_id=\$1 AND\s+guest_id=\$2/);
      assert.deepEqual(params, [G, 'ua'], 'the collaborator is the session user');
    }
    // Extra body fields never reach the service (it would refuse them): a bad patch is still refused on its own fields.
    const bad = await s.call('PATCH', `/catalog/v1/cowork/${G}/beats/b1`, W2, { grantVersion: '2', patch: { rating: 5 } });
    assert.deepEqual([bad.status, bad.body.code, bad.body.detail.reason], [400, 'INPUT_INVALID', 'COWORK_PATCH_FIELD']);
    queries.length = 0;
    await s.call('GET', '/catalog/v1/cowork?side=received&userId=ub');
    assert.deepEqual(queries[0][1].slice(0, 1), ['ua'], 'the list is the session user\'s');
    // History: the restore opens the SESSION user's library, never one named in the body.
    const restored = await s.call('POST', `/catalog/v1/beats/b1/history/${H}/restore`, W2, { ...HOSTILE });
    assert.deepEqual([restored.status, owners], [404, ['ua']]);
    const noMatch = await s.call('POST', `/catalog/v1/beats/b1/history/${H}/restore`, W, {});
    assert.deepEqual([noMatch.status, noMatch.body.code], [428, 'PRECONDITION_REQUIRED'], 'without If-Match the service answers 428');
    const weak = await s.call('POST', `/catalog/v1/beats/b1/history/${H}/restore`, { ...W, 'if-match': 'W/"12"' }, {});
    assert.deepEqual([weak.status, weak.body.detail.reason], [400, 'IF_MATCH_MISMATCH'], 'restore needs the strong decimal ETag');
  } finally { await s.close(); }
});
