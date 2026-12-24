'use strict';
// Beta testers (beta-testers.js) without PostgreSQL: a small in-memory `beta_links` + `entitlements` that honours the
// transaction and the per-account lock. The same rules against real PostgreSQL: beta-testers.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { BETA, discountOpen, betaDates, redeemBetaLink, createBetaLink, adminUserIds, createBetaHandlers, createBetaService } = require('../beta-testers');

const BEFORE = Date.parse('2026-12-23T12:00:00Z');

// users: Map(id → {provisional}); links: Map(code → {redeemed_by, redeemed_at}); grants: committed beta grants.
// A transaction's writes are applied at COMMIT; the UPDATE of a link takes it at once (the row lock of PostgreSQL).
function fakePool({ users = new Map(), links = new Map(), grants = [], failInsert = false } = {}) {
  const locks = new Map();
  const state = { users, links, grants, open: 0, released: 0 };
  state.pool = {
    async query(sql, params) { const client = await this.connect(); try { return await client.query(sql, params); } finally { client.release(); } },
    async connect() {
      state.open += 1;
      let undo = []; let unlock = null;
      return {
        async query(sql, params = []) {
          await new Promise(resolve => setImmediate(resolve)); // every statement yields, as a network round trip does
          if (sql === 'BEGIN') { undo = []; return {}; }
          if (/pg_advisory_xact_lock/.test(sql)) {
            const previous = locks.get(params[0]) || Promise.resolve();
            locks.set(params[0], new Promise(resolve => { unlock = resolve; }));
            await previous;
            return {};
          }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            if (sql === 'ROLLBACK') undo.reverse().forEach(step => step());
            undo = []; unlock?.(); unlock = null;
            return {};
          }
          if (/^SELECT 1 FROM entitlements/.test(sql)) return { rowCount: grants.some(row => row.user_id === params[0] && row.source === params[1]) ? 1 : 0 };
          if (/^SELECT 1 FROM users/.test(sql)) return { rowCount: users.has(params[0]) && !users.get(params[0]).provisional ? 1 : 0 };
          if (/^UPDATE beta_links/.test(sql)) {
            const link = links.get(params[0]);
            if (!link || link.redeemed_at) return { rowCount: 0 };
            Object.assign(link, { redeemed_by: params[1], redeemed_at: params[2] });
            undo.push(() => Object.assign(link, { redeemed_by: null, redeemed_at: null }));
            return { rowCount: 1 };
          }
          if (/INSERT INTO entitlements/.test(sql)) {
            if (failInsert) throw new Error('connection lost');
            const [id, user_id, plan_id, source, source_key, starts_at, expires_at] = params;
            const row = { id, user_id, plan_id, source, source_key, starts_at, expires_at };
            grants.push(row); undo.push(() => grants.splice(grants.indexOf(row), 1));
            return { rowCount: 1 };
          }
          if (/^INSERT INTO beta_links/.test(sql)) { links.set(params[0], { created_by: params[1], redeemed_by: null, redeemed_at: null }); return { rowCount: 1 }; }
          throw new Error(`unexpected SQL: ${sql}`);
        },
        release() { state.released += 1; },
      };
    },
  };
  return state;
}
const usersNamed = (...ids) => new Map(ids.map(id => [id, {}]));
const linksNamed = (...codes) => new Map(codes.map(code => [code, { redeemed_by: null, redeemed_at: null }]));
const A = 'aaaaaaaaaa'; const B = 'bbbbbbbbbb';

test('a personal link gives Studio until the end of the beta, to one account, once', async () => {
  const db = fakePool({ users: usersNamed('u1', 'u2'), links: linksNamed(A) });
  assert.deepEqual(await redeemBetaLink(db.pool, 'u1', ` ${A.toUpperCase()} `, () => BEFORE), { result: 'ok', until: BETA.endsAt });
  assert.deepEqual(db.grants.map(row => ({ ...row, starts_at: row.starts_at.getTime(), expires_at: row.expires_at.toISOString() })), [{
    id: 'beta_u1', user_id: 'u1', plan_id: 'highest_paid', source: 'beta_tester', source_key: A,
    starts_at: BEFORE, expires_at: '2027-03-31T23:59:59.000Z',
  }]);
  assert.equal(db.links.get(A).redeemed_by, 'u1');
  // The same account again (the link is still on its device): ok, nothing new. Another account: the link is used.
  assert.equal((await redeemBetaLink(db.pool, 'u1', A, () => BEFORE)).result, 'ok');
  assert.equal((await redeemBetaLink(db.pool, 'u2', A, () => BEFORE)).result, 'invalid');
  assert.equal(db.grants.length, 1);
});

test('a link that does not exist or is malformed is invalid, and a beta tester uses no second link', async () => {
  const db = fakePool({ users: usersNamed('u1', 'u2'), links: linksNamed(A, B) });
  for (const code of ['zzzzzzzzzz', '', null, 'short', "a'; DROP--", A + 'x']) {
    assert.equal((await redeemBetaLink(db.pool, 'u1', code, () => BEFORE)).result, 'invalid', String(code));
  }
  assert.equal((await redeemBetaLink(db.pool, 'u1', A, () => BEFORE)).result, 'ok');
  assert.equal((await redeemBetaLink(db.pool, 'u1', B, () => BEFORE)).result, 'ok');
  assert.equal(db.links.get(B).redeemed_at, null); // still free for someone else
  assert.equal((await redeemBetaLink(db.pool, 'u2', B, () => BEFORE)).result, 'ok');
});

test('two accounts on one link at the same time: one gets it; one account on two links: one grant, one link used', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `u${i}`);
  const db = fakePool({ users: usersNamed(...ids), links: linksNamed(A) });
  const results = await Promise.all(ids.map(id => redeemBetaLink(db.pool, id, A, () => BEFORE).then(r => r.result)));
  assert.equal(results.filter(r => r === 'ok').length, 1);
  assert.equal(results.filter(r => r === 'invalid').length, 39);
  assert.equal(db.grants.length, 1);
  assert.equal(db.grants[0].user_id, db.links.get(A).redeemed_by);

  const one = fakePool({ users: usersNamed('solo'), links: linksNamed(A, B) });
  const both = await Promise.all([A, B, A, B].map(code => redeemBetaLink(one.pool, 'solo', code, () => BEFORE).then(r => r.result)));
  assert.deepEqual(both, ['ok', 'ok', 'ok', 'ok']);
  assert.equal(one.grants.length, 1);
  assert.equal([...one.links.values()].filter(link => link.redeemed_at).length, 1);
  assert.equal(one.released, one.open);
});

test('from the end of the beta no link works, but a tester stays a tester', async () => {
  const db = fakePool({ users: usersNamed('early', 'late'), links: linksNamed(A, B) });
  assert.equal((await redeemBetaLink(db.pool, 'early', A, () => BETA.endsAt - 1)).result, 'ok');
  assert.equal((await redeemBetaLink(db.pool, 'late', B, () => BETA.endsAt)).result, 'ended');
  assert.equal((await redeemBetaLink(db.pool, 'early', A, () => BETA.endsAt + 86_400_000)).result, 'ok');
  assert.equal(db.links.get(B).redeemed_at, null);
  assert.equal(db.grants.length, 1);
});

test('an unfinished sign-up or an unknown account uses no link, and a failure gives the link back', async () => {
  const db = fakePool({ users: new Map([['p1', { provisional: true }], ['u2', {}]]), links: linksNamed(A) });
  await assert.rejects(() => redeemBetaLink(db.pool, 'p1', A, () => BEFORE), { code: 'BETA_ACCOUNT_INVALID' });
  await assert.rejects(() => redeemBetaLink(db.pool, 'ghost', A, () => BEFORE), { code: 'BETA_ACCOUNT_INVALID' });
  await assert.rejects(() => redeemBetaLink(db.pool, '', A, () => BEFORE), /authenticated user/);
  const broken = fakePool({ users: usersNamed('u1'), links: db.links, failInsert: true });
  await assert.rejects(() => redeemBetaLink(broken.pool, 'u1', A, () => BEFORE), /connection lost/);
  assert.equal(db.links.get(A).redeemed_at, null);
  assert.equal(broken.released, broken.open);
  assert.equal((await redeemBetaLink(db.pool, 'u2', A, () => BEFORE)).result, 'ok');
});

test('the dates of the beta: one place, the discount from April 1 to April 14 (UTC), and only testers receive them', () => {
  assert.deepEqual([BETA.endsAt, BETA.noticeFrom, BETA.discountFrom, BETA.discountUntil].map(at => new Date(at).toISOString()),
    ['2027-03-31T23:59:59.000Z', '2027-03-18T00:00:00.000Z', '2027-04-01T00:00:00.000Z', '2027-04-15T00:00:00.000Z']);
  assert.deepEqual(['2027-03-31T23:59:59Z', '2027-04-01T00:00:00Z', '2027-04-14T23:59:59Z', '2027-04-15T00:00:00Z'].map(at => discountOpen(Date.parse(at))),
    [false, true, true, false]);
  assert.equal(betaDates([{ source: 'welcome' }]), null);
  assert.equal(betaDates(null), null);
  assert.deepEqual(betaDates([{ source: 'welcome' }, { source: 'beta_tester', revoked_at: new Date() }]),
    { ends_at: BETA.endsAt, notice_from: BETA.noticeFrom, discount_from: BETA.discountFrom, discount_until: BETA.discountUntil });
});

test('links are created by the owner alone: closed unless BEATGALER_ADMIN_USER_IDS names the account', async () => {
  assert.deepEqual([...adminUserIds({})], []);
  assert.deepEqual([...adminUserIds({ BEATGALER_ADMIN_USER_IDS: ' u1 , ,u9,' })], ['u1', 'u9']);
  const db = fakePool({ users: usersNamed('u1', 'u2') });
  const codes = new Set();
  for (let i = 0; i < 50; i += 1) codes.add((await createBetaLink(db.pool, 'u1')).code);
  assert.equal(codes.size, 50);
  for (const code of codes) assert.match(code, /^[a-hj-km-np-z2-9]{10}$/);
  assert.equal(db.links.get([...codes][0]).created_by, 'u1');

  const send = async (handler, { user = { id: 'u1' }, service, body } = {}) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(payload) { this.body = payload; return this; } };
    await createBetaHandlers({ getUser: () => user, service: () => service })[handler]({ body }, res);
    return { code: res.code ?? 200, body: res.body, cache: res.headers['Cache-Control'] };
  };
  const service = createBetaService({ pool: db.pool, env: { BEATGALER_ADMIN_USER_IDS: 'u1' }, now: () => BEFORE });
  const closed = createBetaService({ pool: db.pool, env: {}, now: () => BEFORE });
  // Without a session: 401. Anyone but the owner: 404 on the owner's routes, with or without PostgreSQL.
  for (const handler of ['claim', 'links', 'create']) assert.equal((await send(handler, { user: null, service })).code, 401);
  for (const handler of ['links', 'create']) {
    assert.deepEqual((await send(handler, { user: { id: 'u2' }, service })).body, { error: 'Not found.', code: 'NOT_FOUND' });
    assert.equal((await send(handler, { service: closed })).code, 404);
    assert.equal((await send(handler, { service: null })).code, 404);
  }
  // /plans/me tells the Web who the owner is, and nobody else.
  const planOf = createBetaHandlers({ getUser: () => null, service: () => service }).planOf(async user => ({ effective_plan_id: 'free', for: user.id }));
  assert.deepEqual(await planOf({ id: 'u1' }), { effective_plan_id: 'free', for: 'u1', beta_links: true });
  assert.deepEqual(await planOf({ id: 'u2' }), { effective_plan_id: 'free', for: 'u2' });
  assert.deepEqual(await createBetaHandlers({ getUser: () => null, service: () => null }).planOf(async () => ({ p: 1 }))({ id: 'u1' }), { p: 1 });
  const before = db.links.size;
  const created = await send('create', { service });
  assert.deepEqual([created.code, created.cache, db.links.size], [200, 'no-store', before + 1]);
  assert.match(created.body.link.code, /^[a-z0-9]{10}$/);
  assert.equal(created.body.link.used, false);
  // Any account redeems; the answer and the stable errors.
  assert.deepEqual((await send('claim', { user: { id: 'u2' }, service, body: { code: created.body.link.code } })).body, { ok: true, beta: { result: 'ok', until: BETA.endsAt } });
  assert.deepEqual((await send('claim', { user: { id: 'u1' }, service, body: {} })).body.beta.result, 'invalid');
  assert.equal((await send('claim', { service: null })).body.code, 'BETA_UNAVAILABLE');
  const failing = { isAdmin: () => true, redeem: async () => { throw new Error('secret detail'); }, links: async () => { throw Object.assign(new Error('no'), { code: 'BETA_ACCOUNT_INVALID' }); } };
  assert.deepEqual((await send('claim', { service: failing })), { code: 500, body: { error: 'The beta request failed.', code: 'BETA_FAILED' }, cache: 'no-store' });
  assert.equal((await send('links', { service: failing })).code, 409);
});
