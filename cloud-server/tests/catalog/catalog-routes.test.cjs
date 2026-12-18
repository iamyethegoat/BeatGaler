'use strict';
// T06 — Rutas HTTP /catalog/v1 con autoridad y consultas falsas, servidor en 127.0.0.1 (política loopback). Sin DB ni Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createCatalogRouter, API_LIMITS } = require('../../catalog/routes.js');
const { CatalogAuthorityError } = require('../../catalog/authority.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');

function fakeOperations(calls) {
  const op = { operationId: 'top-1', kind: 'IMPORT', status: 'PREPARED', created: true, parts: [{ partKey: 'm0', dispatchState: 'PENDING' }] };
  return {
    async createOperation(a) { calls.push(['t-create', a]); if (a.intent.kind === 'PURGE') throw new CatalogQueryError('NOT_IMPLEMENTED', 501, 'T15', {}); return op; },
    async getOperation(a) { calls.push(['t-get', a]); return { ...op, status: 'VERIFYING' }; },
    async putReceipt(a) { calls.push(['t-receipt', a]); if (a.receipt.messageId === 2) throw new CatalogQueryError('RECEIPT_CONFLICT', 409, 'x', {}); return { ...op, status: 'VERIFYING' }; },
    async commitOperation(a) { calls.push(['t-commit', a]); return a.operationId === 'top-ready' ? { status: 200, operation: { ...op, status: 'COMMITTED' } } : { status: 202, operation: { ...op, pending: ['m0'] } }; },
    async cancelOperation(a) { calls.push(['t-cancel', a]); return { ...op, status: 'RECONCILE' }; },
    async renewReservation(a) { calls.push(['t-renew', a]); return { ...op, renewed: true }; },
    async markDispatched(a) { calls.push(['t-dispatch', a]); return { operationId: a.operationId, partKey: a.partKey, randomId: '-42' }; },
  };
}

function fakeCommands(calls) {
  const sel = { selectionId: 'sel-1', status: 'ACTIVE', selectionVersion: '1', count: 3 };
  return {
    async patchBeat(a) { calls.push(['patch', a]); if (a.expectedVersion === '9') throw new CatalogQueryError('VERSION_CONFLICT', 409, 'v', { current_version: '2' }); return { noop: false, beat: { id: a.beatId, version: '2' }, revision: '3', operationId: 'op-1', replay: false }; },
    async trashBeats(a) { calls.push(['trash', a]); return { items: a.items, revision: '4', operationId: 'op-2', replay: false }; },
    async restoreBeats(a) { calls.push(['restore', a]); return { items: a.items, revision: '5', operationId: 'op-3', replay: false }; },
    async createSelection(a) { calls.push(['sel-create', a]); return { ...sel, created: true }; },
    async getSelection(a) { calls.push(['sel-get', a]); return { ...sel, flags: Object.fromEntries((a.beatIds || []).map((b) => [b, true])) }; },
    async applySelectionOp(a) { calls.push(['sel-op', a]); return { ...sel, selectionVersion: '2' }; },
    async releaseSelection(a) { calls.push(['sel-release', a]); return { ...sel, status: 'RELEASED' }; },
    async previewTagRename(a) { calls.push(['rename-preview', a]); return { from: a.from, to: a.to, countActive: 1, countTrash: 0 }; },
    async createOperation(a) { calls.push(['op-create', a]); return { operationId: 'op-9', kind: a.kind, status: 'QUEUED', created: true }; },
    async getOperation(a) { calls.push(['op-get', a]); return { operationId: a.operationId, status: 'RUNNING' }; },
    async cancelOperation(a) { calls.push(['op-cancel', a]); return { operationId: a.operationId, status: 'CANCELLING' }; },
    async resumeOperation(a) { calls.push(['op-resume', a]); return { operationId: a.operationId, status: 'RUNNING' }; },
    async listChanges(a) { calls.push(['changes', a]); return { events: [], next: a.query.after }; },
  };
}

const USERS = { 'tok-a': { id: 'ua' }, 'tok-b': { id: 'ub' } };
function authenticate(req, res) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const u = m && USERS[m[1]];
  if (!u) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
  return u;
}
function fakeAuthority(calls) {
  return {
    async resolveContext({ userId }) { calls.push(['context', userId]); if (userId === 'ub') throw new CatalogAuthorityError('LIBRARY_NOT_PROVISIONED', 404, 'not provisioned', { provision: 'POST /catalog/v1/library/provision' }); return { authority: 'POSTGRES', user_id: userId, revision: '1' }; },
    async provisionLibrary({ userId }) { calls.push(['provision', userId]); return { created: userId === 'ub', context: { authority: 'POSTGRES', user_id: userId } }; },
    availability: async () => ({}),
  };
}
function fakeQueries(calls) {
  return {
    async listBeats({ userId, query }) { calls.push(['list', userId, query]); if (query.cursor === 'stale') throw new CatalogQueryError('CURSOR_STALE', 409, 'stale', { current_revision: '9' }); if (query.limit === '999') throw new CatalogQueryError('INPUT_INVALID', 400, 'bad', { reason: 'LIMIT' }); if (query.q === 'boom') throw new Error('unexpected'); return { items: [{ id: 'b1' }], startOrdinal: 0 }; },
    async getBeat({ userId, beatId }) { calls.push(['get', userId, beatId]); if (beatId === 'missing') throw new CatalogQueryError('NOT_FOUND', 404, 'no', {}); return { id: beatId, version: '3', etag: `W/"${beatId.length}-3"` }; },
    async listBeatFiles({ userId, beatId, query }) { calls.push(['files', userId, beatId, query]); return { items: [], nextAfter: null }; },
    async resolveLegacyNavigation({ userId, query }) { calls.push(['legacy', userId, query]); return { items: [], resolution: 'empty' }; },
    async listFacets({ userId, query }) { calls.push(['facets', userId, query]); return { items: [] }; },
    async activeFacets({ userId, keys }, scope) { calls.push(['active', userId, keys, scope]); return { items: [], missing: keys }; },
    async createQuerySet({ userId, query, consumer }) { calls.push(['qs-create', userId, query, consumer]); return { setId: 'qs-1', status: 'BUILDING', created: true }; },
    async getQuerySet({ userId, setId }) { calls.push(['qs-get', userId, setId]); return { setId, status: 'BUILDING' }; },
    async cancelQuerySet({ userId, setId }) { calls.push(['qs-cancel', userId, setId]); return { setId, status: 'CANCELLED' }; },
    async releaseQuerySet({ userId, setId }) { calls.push(['qs-release', userId, setId]); return { setId, status: 'RELEASED' }; },
  };
}
async function serve(router) {
  const app = express(); app.use(express.json({ limit: '256kb' })); app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const port = server.address().port;
  const call = async (method, p, { token = 'tok-a', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { call, port, close: () => new Promise((r) => server.close(r)) };
}

test('autenticación server-side, contexto, provision 201/200 y mapeo estable de errores; el tenant es el usuario autenticado, nunca la query', async () => {
  const calls = [];
  const s = await serve(createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: fakeAuthority(calls), queries: fakeQueries(calls), authenticate }));
  try {
    assert.equal((await s.call('GET', '/catalog/v1/context', { token: null })).status, 401);
    assert.equal((await s.call('GET', '/catalog/v1/beats', { token: 'nope' })).status, 401);
    const ctx = await s.call('GET', '/catalog/v1/context');
    assert.equal(ctx.status, 200); assert.equal(ctx.body.user_id, 'ua'); assert.deepEqual(ctx.body.limits, API_LIMITS); assert.equal(ctx.headers.get('cache-control'), 'no-store');
    const nf = await s.call('GET', '/catalog/v1/context', { token: 'tok-b' });
    assert.deepEqual([nf.status, nf.body.code, nf.body.detail.provision], [404, 'LIBRARY_NOT_PROVISIONED', 'POST /catalog/v1/library/provision']);
    const created = await s.call('POST', '/catalog/v1/library/provision', { token: 'tok-b' });
    assert.equal(created.status, 201);
    // A new library announces the same capabilities as GET /context (without them the Web never opens Direct B).
    assert.deepEqual([created.body.context.capabilities?.read, created.body.context.limits], [true, API_LIMITS]);
    const again = await s.call('POST', '/catalog/v1/library/provision');
    assert.deepEqual([again.status, again.body.created], [200, false]);
    const list = await s.call('GET', '/catalog/v1/beats?sort=name&includeTag=a&includeTag=b&userId=ub&vaultId=vx');
    assert.equal(list.status, 200);
    const listCall = calls.find((c) => c[0] === 'list');
    assert.equal(listCall[1], 'ua', 'tenant del token, no de la query');
    assert.deepEqual(listCall[2].includeTag, ['a', 'b']);
    assert.deepEqual((await s.call('GET', '/catalog/v1/beats?cursor=stale')).status, 409);
    const bad = await s.call('GET', '/catalog/v1/beats?limit=999');
    assert.deepEqual([bad.status, bad.body.code, bad.body.detail.reason], [400, 'INPUT_INVALID', 'LIMIT']);
    const boom = await s.call('GET', '/catalog/v1/beats?q=boom');
    assert.deepEqual([boom.status, boom.body.code], [500, 'CATALOG_INTERNAL_ERROR'], 'error inesperado nunca es 200 ni lista vacía');
    const beat = await s.call('GET', '/catalog/v1/beats/b%2F1');
    assert.deepEqual([beat.status, beat.body.id, beat.headers.get('etag')], [200, 'b/1', 'W/"3-3"']);
    assert.equal((await s.call('GET', '/catalog/v1/beats/missing')).status, 404);
    assert.equal((await s.call('GET', '/catalog/v1/beats/b1/files?limit=5')).status, 200);
    assert.equal((await s.call('GET', '/catalog/v1/navigation/legacy?offset=240')).status, 200);
    assert.equal((await s.call('GET', '/catalog/v1/facets?scope=ACTIVE')).status, 200);
    const act = await s.call('GET', '/catalog/v1/facets/active?key=trap&key=dark&scope=TRASH');
    assert.equal(act.status, 200); assert.deepEqual(calls.find((c) => c[0] === 'active').slice(2), [['trap', 'dark'], 'TRASH']);
    const qs = await s.call('POST', '/catalog/v1/query-sets', { body: { query: { q: 'x' }, consumer: { id: 'c1', kind: 'SHUFFLE' } } });
    assert.deepEqual([qs.status, qs.body.setId], [201, 'qs-1']);
    assert.equal((await s.call('GET', '/catalog/v1/query-sets/qs-1')).status, 200);
    assert.equal((await s.call('POST', '/catalog/v1/query-sets/qs-1/cancel')).status, 200);
    assert.equal((await s.call('POST', '/catalog/v1/query-sets/qs-1/release')).status, 200);
    const ni = await s.call('PATCH', '/catalog/v1/beats/b1', { body: { name: 'x' } });
    assert.deepEqual([ni.status, ni.body.code], [501, 'NOT_IMPLEMENTED'], 'contrato T07 sin implementar: 501 explícito, nunca éxito ficticio');
    assert.equal((await s.call('POST', '/catalog/v1/operations')).status, 501);
    assert.ok(calls.every((c) => c[1] === 'ua' || c[1] === 'ub'));
  } finally { await s.close(); }
});

test('T07: rutas de escritura exigen Idempotency-Key + X-Catalog-Era + X-Catalog-Epoch (428), pasan cabeceras y cuerpo, mapean 409 y exponen ETag; kinds no implementados → 501', async () => {
  const calls = [];
  const s = await serve(createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: fakeAuthority(calls), queries: fakeQueries(calls), commands: fakeCommands(calls), authenticate }));
  const W = { 'idempotency-key': 'k-1', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const E = { 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const callH = async (method, p, headers, body) => {
    const res = await fetch(`http://127.0.0.1:${s.port}${p}`, { method, headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  try {
    const missing = await callH('PATCH', '/catalog/v1/beats/b1', {}, { expectedVersion: '1', patch: { name: 'x' } });
    assert.deepEqual([missing.status, missing.body.code, missing.body.detail.missing], [428, 'PRECONDITION_REQUIRED', ['Idempotency-Key', 'X-Catalog-Era', 'X-Catalog-Epoch']]);
    assert.ok(!calls.some((c) => c[0] === 'patch'), 'sin cabeceras no se invoca el comando');
    const ok = await callH('PATCH', '/catalog/v1/beats/b1', { ...W, 'if-match': 'W/"2-1"' }, { expectedVersion: '1', patch: { name: 'x' } });
    assert.deepEqual([ok.status, ok.headers.get('etag'), ok.body.revision], [200, 'W/"2-2"', '3']);
    const p = calls.find((c) => c[0] === 'patch')[1];
    assert.deepEqual([p.userId, p.beatId, p.idempotencyKey, p.era, p.epoch, p.expectedVersion, p.ifMatch, p.patch], ['ua', 'b1', 'k-1', 'era-1', '1', '1', 'W/"2-1"', { name: 'x' }]);
    const conflict = await callH('PATCH', '/catalog/v1/beats/b1', W, { expectedVersion: '9', patch: { name: 'x' } });
    assert.deepEqual([conflict.status, conflict.body.code, conflict.body.detail.current_version], [409, 'VERSION_CONFLICT', '2']);
    assert.equal((await callH('POST', '/catalog/v1/beats/trash', W, { items: [{ beatId: 'b1', expectedVersion: '1' }] })).status, 200);
    assert.equal((await callH('POST', '/catalog/v1/beats/restore', W, { items: [{ beatId: 'b1', expectedVersion: '2' }] })).status, 200);
    assert.equal((await callH('POST', '/catalog/v1/selections', E, { setId: 'qs-1', sort: 'manual', defaultSelected: true, consumerId: 'tab' })).status, 201);
    assert.equal((await callH('POST', '/catalog/v1/selections', {}, { setId: 'qs-1' })).status, 428);
    const flags = await callH('GET', '/catalog/v1/selections/sel-1?beatId=a&beatId=b', {});
    assert.deepEqual([flags.status, flags.body.flags], [200, { a: true, b: true }]);
    assert.equal((await callH('POST', '/catalog/v1/selections/sel-1/ops', W, { selectionVersion: '1', op: { kind: 'CLEAR' } })).body.selectionVersion, '2');
    assert.equal((await callH('POST', '/catalog/v1/selections/sel-1/release', E)).body.status, 'RELEASED');
    assert.equal((await callH('POST', '/catalog/v1/tags/rename/preview', {}, { from: 'a', to: 'b' })).body.countActive, 1);
    assert.equal((await callH('POST', '/catalog/v1/tags/rename', W, { from: 'a', to: 'b' })).status, 201);
    const notImpl = await callH('POST', '/catalog/v1/operations', W, { kind: 'IMPORT' });
    assert.deepEqual([notImpl.status, notImpl.body.code], [501, 'NOT_IMPLEMENTED']);
    assert.equal((await callH('POST', '/catalog/v1/operations', W, { kind: 'BULK_TRASH', selectionId: 'sel-1', selectionVersion: '1' })).status, 201);
    assert.equal((await callH('GET', '/catalog/v1/operations/op-9?detailsAfter=1:b', {})).status, 200);
    assert.equal((await callH('POST', '/catalog/v1/operations/op-9/cancel', E)).body.status, 'CANCELLING');
    assert.equal((await callH('POST', '/catalog/v1/operations/op-9/resume', E, { revision: '4' })).body.status, 'RUNNING');
    assert.equal((await callH('GET', '/catalog/v1/changes?after=0', {})).status, 200);
    assert.ok(calls.filter((c) => c[1] && c[1].userId).every((c) => c[1].userId === 'ua'), 'tenant siempre del token');
  } finally { await s.close(); }
});

test('T09: operaciones de transferencia por prefijo top-, recibo PUT, commit 202/200, reserva renew, dispatch; PURGE → 501; cabeceras obligatorias', async () => {
  const calls = [];
  const s = await serve(createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: fakeAuthority(calls), queries: fakeQueries(calls), commands: fakeCommands(calls), operations: fakeOperations(calls), authenticate }));
  const W = { 'idempotency-key': 'k-9', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const E = { 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const callH = async (method, p, headers, body) => {
    const res = await fetch(`http://127.0.0.1:${s.port}${p}`, { method, headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const created = await callH('POST', '/catalog/v1/operations', W, { kind: 'IMPORT', parts: [{ slotKey: 'MASTER', role: 'MASTER', size: 10 }], metadata: { name: 'x' } });
    assert.deepEqual([created.status, created.body.operationId], [201, 'top-1']);
    const tc = calls.find((c) => c[0] === 't-create')[1];
    assert.deepEqual([tc.userId, tc.idempotencyKey, tc.era, tc.epoch, tc.intent.kind], ['ua', 'k-9', 'era-1', '1', 'IMPORT']);
    assert.equal((await callH('POST', '/catalog/v1/operations', {}, { kind: 'IMPORT' })).status, 428);
    assert.deepEqual((await callH('POST', '/catalog/v1/operations', W, { kind: 'PURGE' })).status, 501);
    assert.deepEqual((await callH('POST', '/catalog/v1/operations', W, { kind: 'NOPE' })).body.code, 'INPUT_INVALID');
    assert.equal((await callH('GET', '/catalog/v1/operations/top-1', {})).body.status, 'VERIFYING');
    assert.equal((await callH('GET', '/catalog/v1/operations/op-9', {})).body.status, 'RUNNING', 'op- sigue en comandos bulk');
    const rc = await callH('PUT', '/catalog/v1/operations/top-1/parts/m0/receipt', E, { messageId: 1, size: 10 });
    assert.equal(rc.status, 200);
    assert.deepEqual([(await callH('PUT', '/catalog/v1/operations/top-1/parts/m0/receipt', E, { messageId: 2, size: 10 })).status, (await callH('PUT', '/catalog/v1/operations/top-1/parts/m0/receipt', {}, { messageId: 1, size: 10 })).status], [409, 428]);
    assert.equal((await callH('POST', '/catalog/v1/operations/top-1/commit', E)).status, 202);
    assert.equal((await callH('POST', '/catalog/v1/operations/top-ready/commit', E)).status, 200);
    assert.equal((await callH('POST', '/catalog/v1/operations/top-1/cancel', E)).body.status, 'RECONCILE');
    assert.equal((await callH('POST', '/catalog/v1/operations/op-9/cancel', E)).body.status, 'CANCELLING', 'cancel bulk intacto');
    assert.equal((await callH('POST', '/catalog/v1/operations/top-1/reservation/renew', E)).body.renewed, true);
    assert.equal((await callH('POST', '/catalog/v1/operations/top-1/parts/m0/dispatch', E)).body.randomId, '-42');
    assert.ok(calls.filter((c) => c[1] && c[1].userId).every((c) => c[1].userId === 'ua'));
  } finally { await s.close(); }
});

test('sin autoridad montada toda la API responde 503 CATALOG_UNAVAILABLE; el módulo de rutas no carga transporte', async () => {
  const s = await serve(createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: null, queries: null, authenticate }));
  try {
    for (const p of ['/catalog/v1/context', '/catalog/v1/beats', '/catalog/v1/beats/x', '/catalog/v1/library/provision']) {
      const r = await s.call(p.endsWith('provision') ? 'POST' : 'GET', p);
      assert.deepEqual([r.status, r.body.code, r.body.detail.reason], [503, 'CATALOG_UNAVAILABLE', 'NOT_MOUNTED'], p);
    }
  } finally { await s.close(); }
  const loaded = Object.keys(require.cache).map((k) => k.replace(/\\/g, '/'));
  assert.ok(!loaded.some((k) => /direct-transport-control|telegram|master-storage|library-index-publication/.test(k)), 'rutas de catálogo sin transporte');
  assert.throws(() => createCatalogRouter({}), /authenticate/);
  assert.throws(() => createCatalogRouter({ authenticate: () => null }), /getActor/);
});

test('E5 (PD): sin actor de la sesión, o con otro usuario, toda ruta del catálogo responde 401 sin llamar a servicios; /dispatch incluida', async () => {
  for (const getActor of [() => null, () => ({ userId: 'otro', sessionHash: 'a'.repeat(64) }),
    (_req, user) => ({ userId: String(user.id), sessionHash: 'nope' })]) {
    const calls = [];
    const s = await serve(createCatalogRouter({ getActor, authority: fakeAuthority(calls), queries: fakeQueries(calls),
      commands: fakeCommands(calls), operations: fakeOperations(calls), authenticate }));
    try {
      for (const [method, p] of [['GET', '/catalog/v1/context'], ['GET', '/catalog/v1/beats'], ['POST', '/catalog/v1/library/provision'],
        ['POST', '/catalog/v1/operations/top-1/parts/m0/dispatch']]) {
        const res = await fetch(`http://127.0.0.1:${s.port}${p}`, { method, headers: { authorization: 'Bearer tok-a',
          'content-type': 'application/json', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' } });
        assert.equal(res.status, 401, `${method} ${p}`);
      }
      assert.deepEqual(calls, [], 'ningún servicio recibe la petición');
    } finally { await s.close(); }
  }
});

test('P-4b: presets del Publisher. El usuario sale de la sesión, guardar exige era y época (428) y pasa la versión leída; el conflicto es 409; sin el servicio no hay ruta', async () => {
  const { normalizePresets, PRESET_LIMITS } = require('../../catalog/publisher-presets.js');
  const calls = [];
  const stored = { presets: { Trap: { title: '{{title}}', description: 'd', tags: 'trap' } }, version: '3' };
  const publisherPresets = {
    async get(a) { calls.push(['presets-get', a]); return stored; },
    async put(a) {
      calls.push(['presets-put', a]);
      if (a.expectedVersion !== stored.version) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'changed', { current_version: stored.version, expected_version: a.expectedVersion });
      return { presets: normalizePresets(a.presets), version: '4' };
    },
  };
  const router = (services) => createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: fakeAuthority(calls), queries: fakeQueries(calls), authenticate, ...services });
  const s = await serve(router({ publisherPresets }));
  const E = { 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const callH = async (server, method, p, headers, body) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${p}`, { method, headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const read = await callH(s, 'GET', '/catalog/v1/publisher/presets?userId=ub', {});
    assert.deepEqual([read.status, read.body], [200, stored]);
    assert.deepEqual(calls.at(-1), ['presets-get', { userId: 'ua' }], 'el usuario es el de la sesión, no el de la consulta');

    const next = { Trap: { title: 't', description: '', tags: '' } };
    assert.equal((await callH(s, 'PUT', '/catalog/v1/publisher/presets', {}, { presets: next, expectedVersion: '3' })).status, 428);
    assert.ok(!calls.some((c) => c[0] === 'presets-put'), 'sin era y época no se guarda');
    const saved = await callH(s, 'PUT', '/catalog/v1/publisher/presets', E, { presets: next, expectedVersion: '3', userId: 'ub' });
    assert.deepEqual([saved.status, saved.body], [200, { presets: next, version: '4' }]);
    assert.deepEqual(calls.at(-1), ['presets-put', { userId: 'ua', era: 'era-1', epoch: '1', presets: next, expectedVersion: '3' }]);
    const conflict = await callH(s, 'PUT', '/catalog/v1/publisher/presets', E, { presets: next, expectedVersion: '2' });
    assert.deepEqual([conflict.status, conflict.body.code, conflict.body.detail.current_version], [409, 'VERSION_CONFLICT', '3']);
  } finally { await s.close(); }

  const without = await serve(router({}));
  try { assert.equal((await callH(without, 'GET', '/catalog/v1/publisher/presets', {})).status, 501); } finally { await without.close(); }

  // Reglas del documento: solo título, descripción y etiquetas, con límites.
  assert.deepEqual(normalizePresets({ A: { title: 't', description: 'd', tags: 'x, y', preset: 'A', extra: 1 } }), { A: { title: 't', description: 'd', tags: 'x, y' } });
  const reason = (input) => { try { normalizePresets(input); return null; } catch (error) { return [error.status, error.code, error.detail.reason]; } };
  assert.deepEqual(reason([]), [400, 'INPUT_INVALID', 'PRESETS_SHAPE']);
  assert.deepEqual(reason(null), [400, 'INPUT_INVALID', 'PRESETS_SHAPE']);
  assert.deepEqual(reason({ ' A': { title: '', description: '', tags: '' } }), [400, 'INPUT_INVALID', 'PRESET_NAME']);
  assert.deepEqual(reason({ ['n'.repeat(PRESET_LIMITS.name + 1)]: { title: '', description: '', tags: '' } }), [400, 'INPUT_INVALID', 'PRESET_NAME']);
  assert.deepEqual(reason(JSON.parse('{"__proto__":{"title":"","description":"","tags":""}}')), [400, 'INPUT_INVALID', 'PRESET_NAME']);
  assert.deepEqual(reason({ A: 'x' }), [400, 'INPUT_INVALID', 'PRESET_SHAPE']);
  assert.deepEqual(reason({ A: { title: 1, description: '', tags: '' } }), [400, 'INPUT_INVALID', 'PRESET_TITLE']);
  assert.deepEqual(reason({ A: { title: '', description: 'd'.repeat(PRESET_LIMITS.description + 1), tags: '' } }), [400, 'INPUT_INVALID', 'PRESET_DESCRIPTION']);
  assert.deepEqual(reason({ A: { title: '', description: '' } }), [400, 'INPUT_INVALID', 'PRESET_TAGS']);
  assert.deepEqual(reason(Object.fromEntries(Array.from({ length: PRESET_LIMITS.presets + 1 }, (_, i) => [`p${i}`, { title: '', description: '', tags: '' }]))), [400, 'INPUT_INVALID', 'TOO_MANY_PRESETS']);
});

test('P-6/P-7: permisos de publicación. El usuario sale de la sesión, conceder exige era y época (428), el límite del plan es 409 con su detalle; sin el servicio no hay ruta', async () => {
  const calls = [];
  const state = { published: { b1: '2026-12-01T10:00:00.000Z' }, used: { day: 1, month: 4 }, limits: { day: 3, month: 31 } };
  const publishPermits = {
    async status(a) { calls.push(['permits-status', a]); return state; },
    async grant(a) {
      calls.push(['permits-grant', a]);
      if (a.beatIds.length > 2) throw new CatalogQueryError('PUBLISH_LIMIT', 409, 'limit', { window: 'day', limit: 3, used: 1, requested: a.beatIds.length, retry_at: '2026-12-06T10:00:00.000Z' });
      return state;
    },
  };
  const router = (services) => createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }), authority: fakeAuthority(calls), queries: fakeQueries(calls), authenticate, ...services });
  const s = await serve(router({ publishPermits }));
  const E = { 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const callH = async (server, method, p, headers, body) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${p}`, { method, headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const read = await callH(s, 'GET', '/catalog/v1/publisher/permits?userId=ub', {});
    assert.deepEqual([read.status, read.body], [200, state]);
    assert.deepEqual(calls.at(-1), ['permits-status', { userId: 'ua' }], 'el usuario es el de la sesión, no el de la consulta');

    assert.equal((await callH(s, 'POST', '/catalog/v1/publisher/permits', {}, { beatIds: ['b2'] })).status, 428);
    const granted = await callH(s, 'POST', '/catalog/v1/publisher/permits', E, { beatIds: ['b2', 'b3'], userId: 'ub' });
    assert.equal(granted.status, 200);
    assert.deepEqual(calls.at(-1), ['permits-grant', { userId: 'ua', era: 'era-1', epoch: '1', beatIds: ['b2', 'b3'] }]);

    const limit = await callH(s, 'POST', '/catalog/v1/publisher/permits', E, { beatIds: ['b2', 'b3', 'b4'] });
    assert.deepEqual([limit.status, limit.body.code, limit.body.detail.window, limit.body.detail.retry_at], [409, 'PUBLISH_LIMIT', 'day', '2026-12-06T10:00:00.000Z']);
  } finally { await s.close(); }

  const off = await serve(router({}));
  try {
    assert.equal((await callH(off, 'GET', '/catalog/v1/publisher/permits', {})).status, 501);
    assert.equal((await callH(off, 'POST', '/catalog/v1/publisher/permits', E, { beatIds: ['b2'] })).status, 501);
  } finally { await off.close(); }
});

const HASH_A = 'a'.repeat(64);
const ola2Router = (calls, services) => createCatalogRouter({ getActor: (_req, user) => ({ userId: String(user.id), sessionHash: user.id === 'ua' ? HASH_A : 'b'.repeat(64) }),
  authority: fakeAuthority(calls), queries: fakeQueries(calls), commands: fakeCommands(calls), operations: fakeOperations(calls), authenticate, ...services });
const callOn = (server) => async (method, p, headers = {}, body, token = 'tok-a') => {
  const res = await fetch(`http://127.0.0.1:${server.port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
};

test('Ola 2: la sesión Direct es un arriendo de la sesión web (reservar, renovar, vincular, liberar); el ticket y el MAIN van atados a ella; provision comprueba los cajones', async () => {
  const calls = [];
  let drawersReady = true;
  const drawers = { async assertReady() { calls.push(['drawers-ready']); if (!drawersReady) throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not ready', { reason: 'NO_OPEN_DRAWER' }); } };
  const direct = {
    async startSession(a) { calls.push(['session', a]); return { session_id: a.sessionId || 'ds-new', transport_id: 'Bot20', lease_state: a.tempAuthMetadata ? 'ACTIVE' : 'RESERVED', drawers: [{ chatId: '-1009000000001', writable: true }] }; },
    async stopSession(a) { calls.push(['stop', a]); return { released: true }; },
    async issueSendTicket(a) { calls.push(['ticket', a]); return { operationId: a.operationId, partKey: a.partKey, botId: 'Bot20', sessionId: a.sessionId, plainSize: 1484, size: 1500 }; },
    async listAttempts(a) { calls.push(['attempts', a]); return { attempts: [] }; },
  };
  const prefixPacks = {
    async manifest(a) { calls.push(['manifest', a]); return { main: null, entries: [] }; },
    async beginMain(a) { calls.push(['main', a]); return { packId: a.packId }; },
  };
  const s = await serve(ola2Router(calls, { direct, drawers, prefixPacks }));
  const call = callOn(s);
  const E = { 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  try {
    const reserved = await call('POST', '/catalog/v1/direct/session', {}, { userId: 'ub' });
    assert.deepEqual([reserved.status, reserved.body.lease_state, reserved.headers.get('cache-control')], [200, 'RESERVED', 'no-store']);
    assert.deepEqual(calls.at(-1), ['session', { userId: 'ua', webSessionHash: HASH_A, sessionId: null, tempAuthMetadata: null, rebind: false }], 'el dueño del arriendo sale de la sesión, nunca del cuerpo');
    await call('POST', '/catalog/v1/direct/session', {}, { sessionId: 'ds-1' });
    assert.deepEqual(calls.at(-1), ['session', { userId: 'ua', webSessionHash: HASH_A, sessionId: 'ds-1', tempAuthMetadata: null, rebind: false }]);
    const meta = { expiresAt: 1_900_000_000, msgId: { low: 1, high: 0, unsigned: false } };
    const bound = await call('POST', '/catalog/v1/direct/session', {}, { sessionId: 'ds-1', browserClientId: 'c1', tempAuthMetadata: meta });
    assert.equal(bound.body.lease_state, 'ACTIVE');
    assert.deepEqual(calls.at(-1), ['session', { userId: 'ua', webSessionHash: HASH_A, sessionId: 'ds-1', tempAuthMetadata: meta, rebind: false }]);
    const otherWeb = await call('POST', '/catalog/v1/direct/session', {}, { sessionId: 'ds-1' }, 'tok-b');
    assert.equal(otherWeb.status, 200);
    assert.deepEqual(calls.at(-1)[1].webSessionHash, 'b'.repeat(64), 'otra sesión web es otro dueño: el servicio decide 409 SESSION_LEASE_INVALID');

    const stopped = await call('POST', '/catalog/v1/direct/session/stop', {}, { sessionId: 'ds-1' });
    assert.deepEqual([stopped.status, stopped.body], [200, { released: true }]);
    assert.deepEqual(calls.at(-1), ['stop', { userId: 'ua', webSessionHash: HASH_A, sessionId: 'ds-1' }]);

    assert.equal((await call('POST', '/catalog/v1/operations/top-1/parts/m0/send-ticket', {}, { sessionId: 'ds-1' })).status, 428);
    const ticket = await call('POST', '/catalog/v1/operations/top-1/parts/m0/send-ticket', E, { sessionId: 'ds-1' });
    assert.deepEqual([ticket.status, ticket.body.botId, ticket.body.sessionId, ticket.body.plainSize], [201, 'Bot20', 'ds-1', 1484]);
    assert.deepEqual(calls.at(-1), ['ticket', { userId: 'ua', webSessionHash: HASH_A, sessionId: 'ds-1', era: 'era-1', epoch: '1', operationId: 'top-1', partKey: 'm0' }]);

    const manifest = await call('GET', '/catalog/v1/prefix-packs/manifest');
    assert.deepEqual([manifest.status, manifest.headers.get('cache-control')], [200, 'no-store']);
    const main = { packId: 'pk-1', baseVersion: '3', plainSize: 131_040, sizeBytes: 131_072, sha256: 'c'.repeat(64), keyId: '0f'.repeat(16), key: 'k'.repeat(43), entries: [{ beatId: 'b1' }], sessionId: 'ds-1', userId: 'ub' };
    const begun = await call('POST', '/catalog/v1/prefix-packs/main', E, main);
    assert.equal(begun.status, 201);
    assert.deepEqual(calls.at(-1), ['main', { userId: 'ua', webSessionHash: HASH_A, sessionId: 'ds-1', era: 'era-1', epoch: '1', packId: 'pk-1', baseVersion: '3',
      plainSize: 131_040, sizeBytes: 131_072, sha256: 'c'.repeat(64), keyId: '0f'.repeat(16), key: 'k'.repeat(43), entries: [{ beatId: 'b1' }] }]);

    const provisioned = await call('POST', '/catalog/v1/library/provision');
    assert.equal(provisioned.status, 200);
    assert.deepEqual(calls.slice(-2), [['drawers-ready'], ['provision', 'ua']], 'primero se comprueban los cajones (solo SQL) y después se aprovisiona la biblioteca');
    drawersReady = false;
    const asked = calls.length;
    const notReady = await call('POST', '/catalog/v1/library/provision');
    assert.deepEqual([notReady.status, notReady.body.code, notReady.body.detail.reason], [503, 'DRAWERS_NOT_READY', 'NO_OPEN_DRAWER']);
    assert.deepEqual(calls.slice(asked), [['drawers-ready']], 'sin cajones listos no se crea la biblioteca');

    const before = calls.length;
    const imported = await call('POST', '/catalog/v1/operations', { 'idempotency-key': 'k-i', ...E }, { kind: 'IMPORT', beatId: 'b9' });
    assert.equal(imported.status, 201);
    assert.deepEqual(calls.slice(before).map((c) => c[0]), ['t-create'], 'crear una transferencia ya no toca Telegram ni aprovisiona transporte');
  } finally { await s.close(); }
});

test('Ola 2: puertas detrás de BEATGALER_DOORS_ENABLED. Apagadas → 404; encendidas: acceso compartido sin caché, órdenes del dueño con Idempotency-Key, era/época e If-Match', async () => {
  const doorRoutes = [['/catalog/v1/shared/uo/beats/b1/files/MASTER/access'], ['/catalog/v1/doors'], ['/catalog/v1/doors/door-1/members'],
    ['/catalog/v1/doors/door-1/members/ub/revoke'], ['/catalog/v1/doors/door-1/revoke']];
  const W = { 'idempotency-key': 'k-d', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const offCalls = [];
  const off = await serve(ola2Router(offCalls, { doors: null }));
  try {
    for (const [p] of doorRoutes) {
      const r = await callOn(off)('POST', p, { ...W, 'if-match': '"1"' }, { kind: 'LINK' });
      assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], p);
    }
    assert.deepEqual(offCalls, [], 'con la bandera apagada no se llama a nada');
  } finally { await off.close(); }

  const calls = [];
  const doors = {
    sharedMedia: { async issueSharedAccess(a) { calls.push(['shared', a]); return { fileId: 'f1', cacheKey: 'uo:k:1' }; } },
    doorStore: {
      async createDoor(a) { calls.push(['create', a]); return { door: { doorId: 'door-1', version: '1' }, beatCount: 1 }; },
      async addMember(a) { calls.push(['add', a]); return { door: { doorId: a.doorId, version: '2' } }; },
      async revokeMember(a) { calls.push(['revoke-member', a]); return { door: { doorId: a.doorId, version: '3' } }; },
      async revokeDoor(a) { calls.push(['revoke', a]); return { door: { doorId: a.doorId, version: '4' } }; },
    },
  };
  const s = await serve(ola2Router(calls, { doors }));
  const call = callOn(s);
  try {
    const shared = await call('POST', '/catalog/v1/shared/uo/beats/b1/files/MASTER/access', {}, { doorToken: 't'.repeat(20) });
    assert.deepEqual([shared.status, shared.headers.get('cache-control')], [201, 'no-store']);
    assert.deepEqual(calls.at(-1), ['shared', { viewerId: 'ua', ownerId: 'uo', beatId: 'b1', slotKey: 'MASTER', doorToken: 't'.repeat(20) }], 'el visitante es el de la sesión');

    assert.equal((await call('POST', '/catalog/v1/doors', {}, { kind: 'ITEMS' })).status, 428);
    const created = await call('POST', '/catalog/v1/doors', W, { kind: 'ITEMS', mode: 'RESTRICTED', rights: 'LISTEN', beatIds: ['b1'], userId: 'ub', tokenHash: 'c'.repeat(64) });
    assert.equal(created.status, 201);
    assert.deepEqual(calls.at(-1), ['create', { userId: 'ua', idempotencyKey: 'k-d', era: 'era-1', epoch: '1', kind: 'ITEMS', mode: 'RESTRICTED', rights: 'LISTEN', beatIds: ['b1'], startsAt: null, expiresAt: null }]);

    assert.equal((await call('POST', '/catalog/v1/doors/door-1/members', { 'if-match': '"1"' }, { memberUserId: 'ub' })).status, 428, 'sin era/época');
    await call('POST', '/catalog/v1/doors/door-1/members', W, { memberUserId: 'ub' });
    assert.equal(calls.at(-1)[1].expectedVersion, undefined, 'sin If-Match no hay versión: el almacén responde 428');
    await call('POST', '/catalog/v1/doors/door-1/members', { ...W, 'if-match': '"1"' }, { memberUserId: 'ub', expectedVersion: '9' });
    assert.deepEqual(calls.at(-1), ['add', { userId: 'ua', idempotencyKey: 'k-d', era: 'era-1', epoch: '1', doorId: 'door-1', memberUserId: 'ub', expectedVersion: '1' }], 'la versión sale de If-Match, no del cuerpo');
    await call('POST', '/catalog/v1/doors/door-1/members/ub/revoke', { ...W, 'if-match': 'W/"2"' });
    assert.deepEqual(calls.at(-1), ['revoke-member', { userId: 'ua', idempotencyKey: 'k-d', era: 'era-1', epoch: '1', doorId: 'door-1', memberUserId: 'ub', expectedVersion: '2' }]);
    await call('POST', '/catalog/v1/doors/door-1/revoke', { ...W, 'if-match': '3' });
    assert.deepEqual(calls.at(-1), ['revoke', { userId: 'ua', idempotencyKey: 'k-d', era: 'era-1', epoch: '1', doorId: 'door-1', expectedVersion: '3' }]);
  } finally { await s.close(); }
});

test('Ola 5: guardar una copia detrás de BEATGALER_SOCIAL_ENABLED. Apagada → 404 y capabilities.social false; encendida: en la biblioteca de la sesión, con Idempotency-Key y era/época', async () => {
  const W = { 'idempotency-key': 'k-c', 'x-catalog-era': 'era-1', 'x-catalog-epoch': '1' };
  const offCalls = [];
  const off = await serve(ola2Router(offCalls, {}));
  try {
    const r = await callOn(off)('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b1' });
    assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND']);
    assert.equal((await callOn(off)('GET', '/catalog/v1/context')).body.capabilities.social, false);
    assert.deepEqual(offCalls, [['context', 'ua']], 'con la bandera apagada no se guarda nada');
  } finally { await off.close(); }

  const calls = [];
  const copies = { async saveCopy(a) {
    calls.push(['save', a]);
    if (a.beatId === 'b-hidden') throw new CatalogQueryError('NOT_FOUND', 404, 'shared beat not found', {});
    if (a.beatId === 'b-saved') throw new CatalogQueryError('ALREADY_SAVED', 409, 'this beat is already saved', { beatId: 'b-copy' });
    return { beatId: 'b-copy', copy: { sourceOwnerId: a.ownerId, sourceBeatId: a.beatId }, slots: ['MASTER'], replay: a.idempotencyKey === 'k-again' };
  } };
  const s = await serve(ola2Router(calls, { copies, social: {} }));
  const call = callOn(s);
  try {
    assert.equal((await call('GET', '/catalog/v1/context')).body.capabilities.social, true);
    assert.equal((await call('POST', '/catalog/v1/copies', {}, { ownerId: 'uo', beatId: 'b1' })).status, 428, 'sin Idempotency-Key ni era/época');
    const saved = await call('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b1', doorToken: 't'.repeat(20), userId: 'ub' });
    assert.deepEqual([saved.status, saved.body.beatId, saved.headers.get('cache-control')], [201, 'b-copy', 'no-store']);
    assert.deepEqual(calls.at(-1), ['save', { userId: 'ua', idempotencyKey: 'k-c', era: 'era-1', epoch: '1', ownerId: 'uo', beatId: 'b1', doorToken: 't'.repeat(20) }], 'el receptor es el de la sesión, nunca el del cuerpo');
    const again = await call('POST', '/catalog/v1/copies', { ...W, 'idempotency-key': 'k-again' }, { ownerId: 'uo', beatId: 'b1' });
    assert.deepEqual([again.status, again.body.replay, calls.at(-1)[1].doorToken], [200, true, null], 'una repetición responde 200');
    const hidden = await call('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b-hidden' });
    assert.deepEqual([hidden.status, hidden.body.code], [404, 'NOT_FOUND']);
    const dup = await call('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b-saved' });
    assert.deepEqual([dup.status, dup.body.code, dup.body.detail], [409, 'ALREADY_SAVED', { beatId: 'b-copy' }]);
    assert.equal((await call('POST', '/catalog/v1/copies', W, { ownerId: 'uo', beatId: 'b1' }, 'tok-none')).status, 401);
  } finally { await s.close(); }
});
