'use strict';
// Ola 3 · S3 — API pública /share/v1 sin base de datos: HTTP real en loopback (share-routes) sobre share-public, con el acceso compartido real
// (shared-media + doors.decideAccess + media.toAccessDto + claves BGE1) y dobles de la resolución del token (door-store, S2), del SQL del
// dueño y de los arriendos de visitante (S4). El SQL de share-public se prueba contra PostgreSQL en catalog-share-public.integration.cjs (CI).
// Las 8 pruebas de DISENO-OLA3 §6 S3: open sin ids, 404 idéntico byte a byte, clave que descifra el vector, sin Set-Cookie, Origin y cabecera,
// 429 por exceso y por 404, played, y el token fuera de todo log.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require(path.join(__dirname, '..', '..', 'node_modules', 'express'));
const { createSharePublic } = require('../../catalog/share-public.js');
const { createShareRouter, NOT_FOUND_BODY } = require('../../catalog/share-routes.js');
const { createShareLimits, SHARE_LIMITS } = require('../../catalog/share-limits.js');
const { createSharedMedia } = require('../../catalog/shared-media.js');
const media = require('../../catalog/media.js');
const { DOOR_KINDS } = require('../../catalog/doors.js');
const { CatalogAuthorityError } = require('../../catalog/authority.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { testFileKeys, testKeyring, bge1Encrypt, bge1ReadPlain } = require('../helpers/catalog-file-keys.cjs');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const OWNER = 'u-owner-7f3a';
const DOOR = 'door-1b2c3d4e-0000-4000-8000-00000000a001';
const LINK_DOOR = 'door-1b2c3d4e-0000-4000-8000-00000000a002';
const TOKEN = crypto.randomBytes(16).toString('base64url');
const LINK_TOKEN = crypto.randomBytes(16).toString('base64url');
const VISITOR = crypto.randomBytes(32).toString('base64url');
const VISITOR2 = crypto.randomBytes(32).toString('base64url');
const KEY_ID = '0b5c6a52-8a43-4f39-9d55-2f0a6f3c1e01';
const RAW = crypto.randomBytes(32);
const fileKeys = testFileKeys();
const WRAPPED = fileKeys.wrapFileKey({ keyId: KEY_ID, ownerId: OWNER, raw: RAW });
const VECTOR = Buffer.from('BeatGaler share vector · '.repeat(4000)); // > 1 trozo BGE1
const CIPHER = bge1Encrypt(RAW, KEY_ID, VECTOR);
const T0 = Date.UTC(2026, 11, 16, 12);
const MIN = 60_000;

function accessRow(beatId, slotKey) {
  return {
    ownerId: OWNER, generationId: 'g-1', fileId: `f-${beatId}-${slotKey}`, beatId, role: slotKey, slotKey, revision: '3', filename: `${beatId}.mp3`, mime: 'audio/mpeg',
    purpose: media.purposeOf(slotKey),
    parts: [{ part_index: 0, size_bytes: String(CIPHER.length), plain_size: String(VECTOR.length), sha256: sha(CIPHER), object_id: 'o-1', verification_level: 'PROVIDER',
      object_status: 'PRESENT', chat_id: '-1009000000001', message_id: '77', document_id: '555' }],
    key: { keyId: KEY_ID, scheme: 'BGE1', wrappedKey: WRAPPED.wrappedKey, kekVersion: WRAPPED.kekVersion, plainSha256: sha(VECTOR), state: 'ACTIVE' },
    problem: null,
  };
}

// Una biblioteca del dueño de mentira: puertas y beats en memoria y un cliente que responde a cada sentencia de share-public y shared-media.
function world({ clock = { t: T0 }, limits = null, busy = null } = {}) {
  const beats = {
    b1: { state: 'ACTIVE', name: 'First', hasArtwork: true, downloadable: false },
    b2: { state: 'TRASH', name: 'Trashed', hasArtwork: true, downloadable: false },
    b3: { state: 'ACTIVE', name: 'Third', hasArtwork: false, downloadable: false },
    b9: { state: 'ACTIVE', name: 'Elsewhere', hasArtwork: true, downloadable: false },
  };
  const doors = {
    [DOOR]: { kind: 'PACK', rights: 'LISTEN', state: 'ACTIVE', expiresAt: null, title: 'Night Pack', tokenHash: sha(TOKEN), beats: ['b3', 'b2', 'b1'] },
    [LINK_DOOR]: { kind: 'LINK', rights: 'LISTEN', state: 'ACTIVE', expiresAt: null, title: null, tokenHash: sha(LINK_TOKEN), beats: ['b1'] },
  };
  const stats = {};
  const rows = {};
  for (const b of ['b1', 'b3', 'b9']) for (const s of ['MASTER', 'ARTWORK', 'PROJECT', 'FILES:0']) rows[`${b}|${s}`] = accessRow(b, s);
  const state = { quarantined: false, reads: 0, writes: 0, resolved: [], handle: null };
  const now = () => new Date(clock.t);
  const live = (d) => d.state === 'ACTIVE' && (!d.expiresAt || d.expiresAt > clock.t);

  const client = {
    async query(sql, params) {
      if (sql.includes('d.token_hash = $2')) { // shared-media: la puerta viva del token
        const id = Object.keys(doors).find((k) => doors[k].tokenHash === params[1] && live(doors[k]));
        return { rows: id ? [{ door_id: id }] : [] };
      }
      if (sql.includes('p.title')) { // share-public: la puerta viva
        const d = doors[params[1]];
        return { rows: d && live(d) ? [{ kind: d.kind, rights: d.rights, expires_at: d.expiresAt && new Date(d.expiresAt), overrides: d.kind === 'PACK', title: d.title }] : [] };
      }
      if (sql.includes('LEFT JOIN LATERAL')) { // beats ACTIVE de la puerta, en orden
        return { rows: doors[params[1]].beats.filter((id) => beats[id].state === 'ACTIVE').map((id) => ({
          beat_id: id, name: beats[id].name, bpm: '140', key: 'Am', color: '#123456', color2: '', has_artwork: beats[id].hasArtwork,
          downloadable: beats[id].downloadable, filename: `${id}.mp3`, mime: 'audio/mpeg', plain_size: String(VECTOR.length) })) };
      }
      if (sql.includes('FROM catalog_public_profiles')) return { rows: state.handle ? [{ handle: state.handle }] : [] }; // el @ del perfil del dueño
      if (sql.includes('AND db.beat_id = $3')) { // played/downloaded: el beat en la puerta y si se descarga
        const d = doors[params[1]]; const id = params[2];
        return { rows: d && d.beats.includes(id) && beats[id] && beats[id].state === 'ACTIVE' ? [{ downloadable: beats[id].downloadable }] : [] };
      }
      if (sql.startsWith('INSERT INTO access_door_stats')) {
        const column = /^INSERT INTO access_door_stats\(owner_user_id, door_id, (\w+)/.exec(sql)[1];
        state.writes++;
        const key = column === 'plays' ? params[1] : `${params[1]}|${column}`;
        stats[key] = (stats[key] || 0) + 1;
        return { rows: [] };
      }
      throw new Error(`unexpected query ${sql.slice(0, 60)}`);
    },
  };
  const tx = (intent) => async (ownerId, fn) => {
    if (ownerId !== OWNER) throw new CatalogAuthorityError('LIBRARY_NOT_PROVISIONED', 404, 'no library');
    if (state.quarantined) throw new CatalogAuthorityError('VAULT_QUARANTINED', 409, 'quarantined');
    state.reads++;
    return fn({ client, uid: ownerId, ctx: { active_generation_id: 'g-1' }, intent });
  };
  const libraryTx = { read: tx('read'), deriveWrite: tx('deriveWrite') };
  const pool = { query: () => assert.fail('the pool is only for door-store.resolveToken') };
  const doorStore = {
    async resolveToken(queryable, tokenHash) {
      assert.equal(queryable, pool);
      assert.match(tokenHash, /^[0-9a-f]{64}$/);
      state.resolved.push(tokenHash);
      const id = Object.keys(doors).find((k) => doors[k].tokenHash === tokenHash);
      return id ? { ownerId: OWNER, doorId: id, kind: doors[id].kind } : null;
    },
  };
  const loader = {
    async loadAccessRow(_c, { beatId, slotKey }) { return beats[beatId] ? rows[`${beatId}|${slotKey}`] || null : null; },
    toAccessDto: media.toAccessDto,
  };
  const factsStore = {
    // loadFactsMany: el mismo doble beat a beat (door-store garantiza la igualdad; se prueba allí y contra PostgreSQL).
    async loadFactsMany(client, { beatIds, ...args }) {
      const out = new Map();
      for (const beatId of beatIds) if (!out.has(beatId)) out.set(beatId, await this.loadFacts(client, { ...args, beatId }));
      return out;
    },
    async loadFacts(_c, { ownerId, beatId, doorTokenHash }) {
      const b = beats[beatId];
      if (!b) return { beat: null, doors: [], kinds: DOOR_KINDS };
      const reached = Object.entries(doors).filter(([, d]) => d.tokenHash === doorTokenHash);
      return {
        beat: { ownerId, state: b.state, profileVisible: false, downloadable: b.downloadable },
        doors: reached.map(([id, d]) => ({ doorId: id, ownerId, kind: d.kind, mode: 'OPEN', rights: d.rights, state: d.state, startsAt: null,
          expiresAt: d.expiresAt, coversBeat: d.beats.includes(beatId), memberMatch: false, tokenMatch: true })),
        kinds: DOOR_KINDS,
      };
    },
  };
  const sharedMedia = createSharedMedia({ libraryTx, doorStore: factsStore, fileKeys, media: loader, now });
  const leases = [];
  const visitorDirect = {
    async reserve(a) { leases.push(['reserve', a]); if (busy) throw busy; return { session_id: 'ds-00000000-0000-4000-8000-0000000000v1', transport_id: 'BotV1', lease_state: 'RESERVED', drawers: [{ chat_id: '-1009000000001', writable: false }], protocol: 1 }; },
    async session(a) { leases.push(['session', a]); return { session_id: a.sessionId || 'ds-new', lease_state: 'RESERVED' }; },
    async stop(a) { leases.push(['stop', a]); return { released: true }; },
    async reportFlood(a) { leases.push(['report', a]); return { accepted: true }; },
  };
  const logs = [];
  const share = createSharePublic({ doorStore, pool, sharedMedia, libraryTx, visitorDirect, ownerNameOf: (id) => (id === OWNER ? 'purp' : null),
    limits: limits || createShareLimits({ now: () => clock.t }), keyring: testKeyring(), now, log: (...a) => logs.push(a.join(' ')) });
  return { share, doors, beats, stats, state, leases, logs, clock };
}

async function serve(share, { allowedOrigins = ['https://beatgaler.com'], before = null } = {}) {
  const logs = [];
  const app = express();
  if (before) app.use(before);
  app.use(createShareRouter({ sharePublic: share, isAllowedOrigin: (origin) => allowedOrigins.includes(origin), log: (...a) => logs.push(a.join(' ')) }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // http.request: cabeceras exactas (fetch añadiría o quitaría algunas) y el cuerpo en bruto, para comparar bytes.
  const post = (p, body, { headers = {}, method = 'POST', raw = null } = {}) => new Promise((resolve, reject) => {
    const data = raw ?? (body === undefined ? '' : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'content-type': 'application/json', 'x-beatgaler-share': '1', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* raw */ } resolve({ status: res.statusCode, headers: res.headers, text, body: json }); });
    });
    req.on('error', reject); req.end(data);
  });
  return { post, logs, close: () => new Promise((r) => server.close(r)) };
}

test('(1) open: the owner name is the @ of the public profile when there is one, and the account name when there is none', async () => {
  const w = world();
  assert.equal((await w.share.open({ token: TOKEN, visitor: VISITOR, ip: '203.0.113.9' })).page.ownerName, 'purp', 'no profile yet: the account name');
  w.state.handle = 'purp4821';
  assert.equal((await w.share.open({ token: TOKEN, visitor: VISITOR, ip: '203.0.113.9' })).page.ownerName, 'purp4821', 'the @ of the profile wins');
  assert.equal((await w.share.open({ token: LINK_TOKEN, visitor: VISITOR, ip: '203.0.113.9' })).page.ownerName, 'purp4821', 'also on a link');
});

test('(1) open: the page of a PACK without user or door ids, only ACTIVE beats in order, a private beat playable, session and prefetch', async () => {
  const w = world();
  const out = await w.share.open({ token: TOKEN, visitor: VISITOR, ip: '203.0.113.9' });
  assert.deepEqual(Object.keys(out).sort(), ['page', 'prefetch', 'session']);
  assert.deepEqual(out.page.beats.map((b) => b.beatId), ['b3', 'b1'], 'ACTIVE only, in the door order');
  assert.deepEqual([out.page.kind, out.page.title, out.page.ownerName, out.page.expiresAt, out.page.downloads], ['PACK', 'Night Pack', 'purp', null, false]);
  assert.deepEqual(out.page.beats[0], { beatId: 'b3', name: 'Third', bpm: '140', key: 'Am', color: '#123456', color2: '', hasArtwork: false, files: [] });
  // prefetch: MASTER of the first beat (private: no sharing row) + ARTWORK of those with artwork
  assert.deepEqual(out.prefetch.map((i) => [i.beatId, i.slot]), [['b3', 'MASTER'], ['b1', 'ARTWORK']]);
  assert.equal(out.prefetch[0].access.cacheKey, `${KEY_ID}:3`);
  assert.equal(out.session.lease_state, 'RESERVED');
  const json = JSON.stringify(out);
  for (const id of [OWNER, DOOR, TOKEN, VISITOR]) assert.equal(json.includes(id), false, `no ${id.slice(0, 8)} in the answer`);
  const [, reserve] = w.leases[0];
  assert.deepEqual([reserve.visitorHash, reserve.doorId], [sha(`bg-visitor:v1|${VISITOR}`), DOOR]);
  assert.match(reserve.originHash, /^[0-9a-f]{64}$/);
  assert.notEqual(reserve.originHash, sha('203.0.113.9'));
  assert.deepEqual(w.state.resolved, [sha(TOKEN)], 'only the hash reaches the door store');

  // LINK: the title is the beat name; downloads only with LISTEN_DOWNLOAD and then only MASTER (D2)
  w.doors[LINK_DOOR].rights = 'LISTEN_DOWNLOAD';
  const openLink = () => w.share.open({ token: LINK_TOKEN, visitor: VISITOR, ip: '203.0.113.9' });
  assert.equal((await openLink()).page.downloads, false);
  w.beats.b1.downloadable = true;
  const link = await openLink();
  assert.deepEqual([link.page.kind, link.page.title, link.page.downloads], ['LINK', 'First', true]);
  assert.match(link.page.ownerId, /^share:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(link.page).includes(OWNER), false);
  assert.deepEqual(link.page.beats[0].files, [{ slot: 'MASTER', filename: 'b1.mp3', mime: 'audio/mpeg', plainSize: VECTOR.length }]);

  w.beats.b1.downloadable = false;
  assert.deepEqual((await openLink()).page.beats[0].files, []);

  // no lease free: the page still opens, with session null and a retry time
  const busy = world({ busy: new CatalogQueryError('SHARE_BUSY', 503, 'busy', { reason: 'DOOR_CAP', retryAfterMs: 2500 }) });
  const b = await busy.share.open({ token: TOKEN, visitor: VISITOR, ip: '203.0.113.9' });
  assert.deepEqual([b.session, b.sessionRetryAfterMs, b.page.title], [null, 2500, 'Night Pack']);
});

test('(2) the 404 is identical byte for byte for every hidden case, and the flag off', async () => {
  const w = world();
  const s = await serve(w.share);
  const off = await serve(null);
  try {
    const expired = { ...w.doors[DOOR], expiresAt: T0 - MIN };
    const variants = [];
    const shot = async (label, call) => { const r = await call(); variants.push([label, r]); };
    await shot('malformed token', () => s.post('/share/v1/open', { token: 'x', visitor: VISITOR }));
    await shot('unknown token', () => s.post('/share/v1/open', { token: crypto.randomBytes(16).toString('base64url'), visitor: VISITOR }));
    await shot('malformed visitor', () => s.post('/share/v1/open', { token: TOKEN, visitor: 'v' }));
    w.doors[DOOR].state = 'PAUSED';
    await shot('paused', () => s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }));
    await shot('paused access', () => s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: [{ beatId: 'b1', slot: 'MASTER' }] }));
    w.doors[DOOR].state = 'REVOKED';
    await shot('revoked', () => s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }));
    Object.assign(w.doors[DOOR], expired);
    await shot('expired', () => s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }));
    await shot('expired session', () => s.post('/share/v1/session', { token: TOKEN, visitor: VISITOR }));
    Object.assign(w.doors[DOOR], { state: 'ACTIVE', expiresAt: null });
    await shot('beat outside the door', () => s.post('/share/v1/played', { token: TOKEN, visitor: VISITOR, beatId: 'b9' }));
    await shot('trashed beat', () => s.post('/share/v1/played', { token: TOKEN, visitor: VISITOR, beatId: 'b2' }));
    w.state.quarantined = true;
    await shot('owner quarantined', () => s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }));
    w.state.quarantined = false;
    await shot('unknown route', () => s.post('/share/v1/nope', { token: TOKEN, visitor: VISITOR }));
    await shot('GET', () => s.post('/share/v1/open', undefined, { method: 'GET' }));
    await shot('flag off', () => off.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }));
    const pick = (r) => JSON.stringify([r.status, r.text, r.headers['content-type'], r.headers['content-length'], r.headers['cache-control'], r.headers['referrer-policy'], r.headers['set-cookie']]);
    const expected = JSON.stringify([404, NOT_FOUND_BODY, 'application/json; charset=utf-8', String(Buffer.byteLength(NOT_FOUND_BODY)), 'no-store', 'no-referrer', undefined]);
    for (const [label, r] of variants) assert.equal(pick(r), expected, label);
    assert.equal(NOT_FOUND_BODY, '{"error":"Not found","code":"NOT_FOUND","detail":{}}');
  } finally { await s.close(); await off.close(); }
});

test('(3) access: MASTER gives a key that decrypts the test vector; a beat outside the door is null; PROJECT and FILES:n are always null', async () => {
  const w = world();
  w.doors[DOOR].rights = 'LISTEN_DOWNLOAD'; // even with downloads on, only the MP3 (D2)
  const s = await serve(w.share);
  try {
    const items = [{ beatId: 'b1', slot: 'MASTER' }, { beatId: 'b9', slot: 'MASTER' }, { beatId: 'b1', slot: 'PROJECT' }, { beatId: 'b1', slot: 'FILES:0' }, { beatId: 'b1', slot: 'ARTWORK' }];
    const r = await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items.map((i) => [i.beatId, i.slot, i.access === null]), [['b1', 'MASTER', false], ['b9', 'MASTER', true], ['b1', 'PROJECT', true], ['b1', 'FILES:0', true], ['b1', 'ARTWORK', false]]);
    const a = r.body.items[0].access;
    assert.ok(!('epoch' in a) && !('revisionLibrary' in a));
    assert.equal(a.cacheKey, `${KEY_ID}:3`);
    const key = Buffer.from(a.encryption.key, 'base64url');
    const plain = await bge1ReadPlain(key, a.encryption.keyId, a.plainSize, 0, a.plainSize, async (o, l) => CIPHER.subarray(o, o + l));
    assert.ok(plain.equals(VECTOR), 'the key decrypts the vector');
    // shape errors are 400, a bad token stays 404
    assert.equal((await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: [] })).status, 400);
    assert.equal((await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: Array(25).fill(items[0]) })).status, 400);
    assert.equal((await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: [{ beatId: 'b1', slot: 'WAV' }] })).status, 400);
    assert.equal((await s.post('/share/v1/access', { token: LINK_TOKEN.slice(1), visitor: VISITOR, items })).status, 404);
  } finally { await s.close(); }
});

test('(4) no Set-Cookie on any answer, even if something earlier set one; no-store and no-referrer always', async () => {
  const w = world();
  const s = await serve(w.share, { before: (_req, res, next) => { res.setHeader('Set-Cookie', 'bg_session=stale; Path=/'); next(); } });
  try {
    const answers = [
      await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }),
      await s.post('/share/v1/open', { token: 'bad', visitor: VISITOR }),
      await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: [] }),
      await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR }, { headers: { origin: 'https://evil.example' } }),
      await s.post('/share/v1/open', null, { raw: '{"token":' }),
    ];
    assert.deepEqual(answers.map((r) => r.status), [200, 404, 400, 403, 400]);
    for (const r of answers) {
      assert.equal(r.headers['set-cookie'], undefined, `${r.status} without Set-Cookie`);
      assert.deepEqual([r.headers['cache-control'], r.headers['referrer-policy']], ['no-store', 'no-referrer']);
    }
  } finally { await s.close(); }
});

test('(5) a foreign Origin → 403; without the share header or JSON → 400; the Web origin and the same host pass', async () => {
  const w = world();
  const s = await serve(w.share);
  try {
    const open = { token: TOKEN, visitor: VISITOR };
    const foreign = await s.post('/share/v1/open', open, { headers: { origin: 'https://evil.example' } });
    assert.deepEqual([foreign.status, foreign.body.code], [403, 'ORIGIN_FORBIDDEN']);
    assert.equal((await s.post('/share/v1/open', open, { headers: { origin: 'null' } })).status, 403);
    const noHeader = await s.post('/share/v1/open', open, { headers: { 'x-beatgaler-share': '' } });
    assert.deepEqual([noHeader.status, noHeader.body.code, noHeader.body.detail.reason], [400, 'INPUT_INVALID', 'SHARE_HEADERS']);
    assert.equal((await s.post('/share/v1/open', open, { headers: { 'content-type': 'text/plain' } })).status, 400);
    assert.equal((await s.post('/share/v1/open', null, { raw: 'x'.repeat(17 * 1024) })).status, 413);
    assert.equal((await s.post('/share/v1/open', open, { headers: { origin: 'https://beatgaler.com' } })).status, 200);
    const host = await s.post('/share/v1/open', open, { headers: { host: 'share.test:8443', origin: 'https://share.test:8443' } });
    assert.equal(host.status, 200);
    assert.equal((await s.post('/share/v1/open', open)).status, 200, 'without Origin (same-origin GET-like clients)');
  } finally { await s.close(); }
});

test('(6) too many opens → 429 with Retry-After; more than 20 404s from an origin → 429 for 10 min, then it passes again', async () => {
  const clock = { t: T0 };
  const w = world({ clock });
  const s = await serve(w.share);
  try {
    for (let i = 0; i < SHARE_LIMITS.open.max; i++) assert.equal((await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR })).status, 200, `open ${i}`);
    const over = await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR });
    assert.deepEqual([over.status, over.body.code], [429, 'RATE_LIMITED']);
    assert.equal(over.headers['retry-after'], '60');
    clock.t += MIN;
    assert.equal((await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR })).status, 200, 'a new window');
  } finally { await s.close(); }

  const v = world({ clock: { t: T0 } });
  const ip = '198.51.100.4';
  const probe = () => v.share.access({ token: crypto.randomBytes(16).toString('base64url'), visitor: VISITOR, items: [{ beatId: 'b1', slot: 'MASTER' }], ip });
  for (let i = 0; i < SHARE_LIMITS.notFound.max; i++) await assert.rejects(probe(), (e) => e.status === 404);
  await assert.rejects(probe(), (e) => e.status === 404, 'the 21st still answers 404 and starts the block');
  await assert.rejects(v.share.open({ token: TOKEN, visitor: VISITOR, ip }), (e) => e.code === 'RATE_LIMITED' && e.status === 429 && e.detail.retryAfterMs === 10 * MIN, 'even a good token');
  assert.ok(await v.share.open({ token: TOKEN, visitor: VISITOR, ip: '198.51.100.5' }), 'another origin is not blocked');
  v.clock.t += 10 * MIN;
  assert.ok(await v.share.open({ token: TOKEN, visitor: VISITOR, ip }), 'after 10 minutes');
});

test('(6b) access items per visitor and per door, sessions per origin and flood reports per visitor are bounded', async () => {
  const w = world();
  const item = { beatId: 'b1', slot: 'ARTWORK' };
  for (let i = 0; i < SHARE_LIMITS.accessVisitor.max / 24; i++) await w.share.access({ token: TOKEN, visitor: VISITOR, items: Array(24).fill(item), ip: 'a' });
  await assert.rejects(w.share.access({ token: TOKEN, visitor: VISITOR, items: [item], ip: 'a' }), (e) => e.code === 'RATE_LIMITED');
  const limits = createShareLimits({ limits: { ...SHARE_LIMITS, accessDoor: { max: 30, windowMs: MIN } }, now: () => T0 });
  const d = world({ limits });
  await d.share.access({ token: TOKEN, visitor: VISITOR, items: Array(24).fill(item), ip: 'a' });
  await assert.rejects(d.share.access({ token: TOKEN, visitor: VISITOR2, items: Array(7).fill(item), ip: 'b' }), (e) => e.code === 'RATE_LIMITED', 'per door, whoever asks');
  for (let i = 0; i < SHARE_LIMITS.session.max; i++) await w.share.session({ token: TOKEN, visitor: VISITOR, ip: 'c' });
  await assert.rejects(w.share.session({ token: TOKEN, visitor: VISITOR, ip: 'c' }), (e) => e.code === 'RATE_LIMITED');
  const report = { token: TOKEN, visitor: VISITOR, sessionId: 'ds-x', code: 'FLOOD_WAIT', retryAfterMs: 9000, ip: 'e' };
  for (let i = 0; i < SHARE_LIMITS.report.max; i++) assert.deepEqual(await w.share.report(report), { accepted: true });
  await assert.rejects(w.share.report(report), (e) => e.code === 'RATE_LIMITED');
  await assert.rejects(w.share.report({ ...report, visitor: VISITOR2, code: 'OTHER' }), (e) => e.code === 'INPUT_INVALID');
  // session and report carry door, origin and visitor hash to S4; stop needs no token
  const [, s] = w.leases.find(([k]) => k === 'session');
  assert.deepEqual([s.doorId, s.sessionId, s.tempAuthMetadata, s.rebind], [DOOR, null, null, false]);
  assert.deepEqual(await w.share.stop({ visitor: VISITOR, sessionId: 'ds-x', ip: 'e' }), { released: true });
  assert.deepEqual(w.leases.at(-1)[1], { visitorHash: sha(`bg-visitor:v1|${VISITOR}`), sessionId: 'ds-x' });
});

test('(7) played: one per visitor, beat and 30 min; another visitor counts; the open prefetch never counts', async () => {
  const clock = { t: T0 };
  const w = world({ clock });
  const s = await serve(w.share);
  try {
    await s.post('/share/v1/open', { token: TOKEN, visitor: VISITOR });
    await s.post('/share/v1/access', { token: TOKEN, visitor: VISITOR, items: [{ beatId: 'b1', slot: 'MASTER' }] });
    assert.equal(w.stats[DOOR], undefined, 'open and access do not count');
    const play = (visitor = VISITOR, beatId = 'b1') => s.post('/share/v1/played', { token: TOKEN, visitor, beatId });
    assert.deepEqual((await play()).body, { counted: true });
    assert.deepEqual((await play()).body, { counted: false });
    assert.deepEqual((await play(VISITOR, 'b3')).body, { counted: true }, 'another beat');
    assert.deepEqual((await play(VISITOR2)).body, { counted: true }, 'another visitor');
    clock.t += 29 * MIN;
    assert.deepEqual((await play()).body, { counted: false });
    clock.t += MIN;
    assert.deepEqual((await play()).body, { counted: true }, 'after 30 minutes');
    assert.equal(w.stats[DOOR], 4);
  } finally { await s.close(); }
});

test('(7b) downloaded: counted only where the door lets the beat download; one per visitor, beat and 30 min; apart from plays', async () => {
  const clock = { t: T0 };
  const w = world({ clock });
  const s = await serve(w.share);
  try {
    const download = (beatId = 'b1', visitor = VISITOR) => s.post('/share/v1/downloaded', { token: TOKEN, visitor, beatId });
    assert.deepEqual((await download()).body, { counted: false }, 'a LISTEN door does not download');
    w.doors[DOOR].rights = 'LISTEN_DOWNLOAD';
    assert.deepEqual((await download()).body, { counted: true });
    assert.deepEqual((await download()).body, { counted: false }, 'the same visitor and beat within 30 min');
    assert.deepEqual((await download('b1', VISITOR2)).body, { counted: true }, 'another visitor');
    assert.deepEqual((await s.post('/share/v1/played', { token: TOKEN, visitor: VISITOR, beatId: 'b1' })).body, { counted: true }, 'a download is not a play');
    assert.equal((await download('b9')).status, 404, 'a beat outside the door');
    assert.deepEqual([w.stats[`${DOOR}|downloads`], w.stats[DOOR]], [2, 1]);
  } finally { await s.close(); }
});

test('(8) the token and the visitor secret are in no captured log, 4xx and 5xx included', async () => {
  const lines = [];
  const saved = { error: console.error, warn: console.warn, log: console.log, info: console.info, debug: console.debug };
  for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  const w = world();
  const s = await serve(w.share);
  // a server bug in the share path: logged by code only
  const broken = await serve({ ...w.share, open: async () => { throw new Error(`boom ${TOKEN}`); } });
  try {
    const body = { token: TOKEN, visitor: VISITOR };
    await s.post('/share/v1/open', body);
    await s.post('/share/v1/open', body, { headers: { origin: 'https://evil.example' } });
    await s.post('/share/v1/open', body, { headers: { 'x-beatgaler-share': '0' } });
    await s.post('/share/v1/open', null, { raw: `{"token":"${TOKEN}","visitor":"${VISITOR}"` });
    await s.post('/share/v1/open', null, { raw: `{"token":"${TOKEN}","pad":"${'x'.repeat(17 * 1024)}"}` });
    await s.post('/share/v1/access', { ...body, items: [{ beatId: 'b1', slot: 'BAD' }] });
    await s.post('/share/v1/played', { ...body, beatId: 'b9' });
    w.doors[DOOR].state = 'PAUSED';
    await s.post('/share/v1/open', body);
    w.state.quarantined = true;
    await s.post('/share/v1/session', body);
    assert.equal((await broken.post('/share/v1/open', body)).status, 500);
    for (let i = 0; i < 25; i++) await s.post('/share/v1/open', { token: crypto.randomBytes(16).toString('base64url'), visitor: VISITOR });
  } finally { Object.assign(console, saved); await s.close(); await broken.close(); }
  const text = [...lines, ...s.logs, ...broken.logs, ...w.logs].join('\n');
  assert.ok(broken.logs.some((l) => l.includes('unexpected error code=Error')), 'the 500 was logged');
  for (const secret of [TOKEN, VISITOR, sha(TOKEN)]) assert.equal(text.includes(secret), false, 'no token, token hash or visitor secret in logs');
});

test('share-limits: a key that is never refused costs nothing; maps stay bounded under invented keys', () => {
  let t = T0;
  const lim = createShareLimits({ limits: { ...SHARE_LIMITS, open: { max: 2, windowMs: 1000 } }, now: () => t, maxKeys: 50 });
  assert.equal(lim.take('open', 'k'), 0); assert.equal(lim.take('open', 'k'), 0); assert.equal(lim.take('open', 'k'), 1000);
  t += 400; assert.equal(lim.take('open', 'k'), 600);
  for (let i = 0; i < 500; i++) { lim.take('open', `x${i}`); lim.once(`p${i}`); lim.failed(`f${i}`); }
  assert.throws(() => lim.take('nope', 'k'), /unknown share limit/);
  assert.equal(lim.once('p499'), false); assert.equal(lim.once('fresh'), true);
  lim.forget('fresh'); assert.equal(lim.once('fresh'), true);
});
