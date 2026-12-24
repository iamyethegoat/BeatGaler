'use strict';
// Beta testers (beta-testers.js, migration 0114) against the throwaway PostgreSQL that `node scripts/run-cloud-tests.mjs --integration`
// creates for this file (DATABASE_URL). No network, no provider.
// Covers: a personal link is redeemed once, by one account, also when many try at the same time; the place is a grant that Access
// resolves as Studio until the end of the beta and then as Free, with the beta dates in the plan; a paying account keeps the
// higher plan; nothing from the end date on; an unfinished sign-up uses no link; one beta grant per account for life (index of
// 0114); the owner's list says who used each link.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { createAccessRuntime } = require('../access-runtime');
const { FAIR_USE_MAX_BEATS } = require('../plan-definitions');
const { BETA, redeemBetaLink, createBetaLink, listBetaLinks, isBetaTester } = require('../beta-testers');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
const NOW = Date.parse('2026-12-23T12:00:00Z');
const at = () => NOW;
let n = 0;
let owner;
async function user() {
  const id = `b${++n}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, username) VALUES ($1, $2)', [id, `name-${id}`]);
  return id;
}
const link = async () => (await createBetaLink(pool, owner)).code;
const grants = async () => (await pool.query("SELECT count(*)::int AS n FROM entitlements WHERE source='beta_tester'")).rows[0].n;
const planAt = (id, now) => createAccessRuntime({ pool, now: () => now }).resolveUserPlan({ id });

test.before(async () => { await applyMigrations(pool); owner = await user(); });
test.after(async () => { await pool.end(); });

test('a link gives Studio until the end of the beta, then Free; the plan carries the beta dates from then on', async () => {
  const id = await user();
  const code = await link();
  assert.match(code, /^[a-z0-9]{10}$/);
  assert.equal(await isBetaTester(pool, id), false);
  assert.equal((await planAt(id, NOW)).beta, undefined);
  assert.deepEqual(await redeemBetaLink(pool, id, code, at), { result: 'ok', until: BETA.endsAt });
  assert.deepEqual(await redeemBetaLink(pool, id, code, () => NOW + 1000), { result: 'ok', until: BETA.endsAt });
  const row = (await pool.query('SELECT * FROM entitlements WHERE user_id=$1', [id])).rows;
  assert.equal(row.length, 1);
  assert.deepEqual([row[0].plan_id, row[0].source, row[0].source_key, row[0].starts_at.getTime(), row[0].expires_at.toISOString()],
    ['highest_paid', 'beta_tester', code, NOW, '2027-03-31T23:59:59.000Z']);

  const during = await planAt(id, NOW);
  assert.deepEqual([during.effective_plan_id, during.base_plan_id, during.access_source, during.effective_until],
    ['highest_paid', 'free', 'beta_tester', BETA.endsAt]);
  assert.equal(during.initial_checkout_allowed, true);
  const dates = { ends_at: BETA.endsAt, notice_from: BETA.noticeFrom, discount_from: BETA.discountFrom, discount_until: BETA.discountUntil };
  assert.deepEqual(during.beta, dates);
  assert.equal((await planAt(id, BETA.endsAt - 1)).effective_plan_id, 'highest_paid');
  // Studio's own limits while it lasts (no commercial limit of beats), Free's from the next instant on.
  const limits = async now => { const access = createAccessRuntime({ pool, now: () => now }); return [(await access.catalogAccess(id)).maxBeats, await access.projectAccess(id).then(project => project.maxBytes, error => error.code)]; };
  assert.deepEqual(await limits(NOW), [FAIR_USE_MAX_BEATS, 1_900_000_000]);
  assert.deepEqual(await limits(BETA.endsAt), [20, 'PROJECT_UPLOAD_DENIED']);
  const after = await planAt(id, BETA.endsAt);
  assert.equal(after.effective_plan_id, 'free');
  assert.deepEqual(after.beta, dates); // the notices and the discount still know them
  assert.equal(await isBetaTester(pool, id), true);
});

test('a used link works for nobody else; a link that does not exist is invalid; the owner sees who used each', async () => {
  const [first, second] = [await user(), await user()];
  const [used, free] = [await link(), await link()];
  assert.equal((await redeemBetaLink(pool, first, used, at)).result, 'ok');
  assert.equal((await redeemBetaLink(pool, second, used, at)).result, 'invalid');
  assert.equal((await redeemBetaLink(pool, second, 'zzzzzzzzzz', at)).result, 'invalid');
  assert.equal(await isBetaTester(pool, second), false);
  const listed = new Map((await listBetaLinks(pool)).map(item => [item.code, item]));
  assert.deepEqual([listed.get(used).used, listed.get(used).used_by], [true, `name-${first}`]);
  assert.deepEqual([listed.get(free).used, listed.get(free).used_by], [false, null]);
  assert.equal(typeof listed.get(free).created_at, 'number');
  const row = (await pool.query('SELECT created_by, redeemed_by, redeemed_at FROM beta_links WHERE code=$1', [used])).rows[0];
  assert.deepEqual([row.created_by, row.redeemed_by, row.redeemed_at.getTime()], [owner, first, NOW]);
  // A beta tester does not use a second link.
  assert.equal((await redeemBetaLink(pool, first, free, at)).result, 'ok');
  assert.equal(listed.get(free).used, false);
  assert.equal((await redeemBetaLink(pool, second, free, at)).result, 'ok');
});

test('many accounts on one link at the same time: exactly one gets it', async () => {
  const code = await link();
  const before = await grants();
  const ids = [];
  for (let i = 0; i < 30; i += 1) ids.push(await user());
  // Each account also clicks twice.
  const results = await Promise.all([...ids, ...ids].map(async id => [id, (await redeemBetaLink(pool, id, code, at)).result]));
  assert.equal(await grants(), before + 1);
  const winner = (await pool.query('SELECT redeemed_by FROM beta_links WHERE code=$1', [code])).rows[0].redeemed_by;
  for (const [id, result] of results) assert.equal(result, id === winner ? 'ok' : 'invalid', id);
});

test('one account on several links at the same time: one grant, one link used', async () => {
  const id = await user();
  const codes = [await link(), await link(), await link()];
  const results = await Promise.all([...codes, ...codes].map(async code => (await redeemBetaLink(pool, id, code, at)).result));
  assert.deepEqual(new Set(results), new Set(['ok']));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM entitlements WHERE user_id=$1', [id])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM beta_links WHERE redeemed_by=$1', [id])).rows[0].n, 1);
});

test('a paying account keeps its subscription; Access gives the higher of the two plans', async () => {
  const id = await user();
  await pool.query(`INSERT INTO billing_subscription_state(user_id,plan_id,status,paid_through,cancel_at_period_end)
    VALUES($1,'paid_entry','canceled',$2,true)`, [id, new Date(NOW + 20 * 86_400_000)]);
  assert.equal((await redeemBetaLink(pool, id, await link(), at)).result, 'ok');
  // It pays Producer: Studio is the beta's, and the subscription is untouched below it.
  const both = await planAt(id, NOW);
  assert.deepEqual([both.base_plan_id, both.effective_plan_id, both.access_source], ['paid_entry', 'highest_paid', 'beta_tester']);
  // Paid past the end of the beta, Producer is what remains.
  await pool.query('UPDATE billing_subscription_state SET paid_through=$2 WHERE user_id=$1', [id, new Date(BETA.endsAt + 20 * 86_400_000)]);
  assert.equal((await planAt(id, BETA.endsAt)).effective_plan_id, 'paid_entry');
});

test('an unfinished sign-up or an unknown account uses no link', async () => {
  const code = await link();
  await pool.query("INSERT INTO users(id, provisional_id) VALUES ('prov-1', 'signup:abc')");
  await assert.rejects(() => redeemBetaLink(pool, 'prov-1', code, at), { code: 'BETA_ACCOUNT_INVALID' });
  await assert.rejects(() => redeemBetaLink(pool, 'nobody', code, at), { code: 'BETA_ACCOUNT_INVALID' });
  assert.equal((await pool.query('SELECT redeemed_at FROM beta_links WHERE code=$1', [code])).rows[0].redeemed_at, null);
});

test('one beta grant per account for life: a revoked place opens no second one, and a deleted account leaves its link used', async () => {
  const id = await user();
  const code = await link();
  await redeemBetaLink(pool, id, code, at);
  await pool.query("UPDATE entitlements SET revoked_at=$2, revocation_reason='support' WHERE user_id=$1", [id, new Date(NOW + 1000)]);
  assert.equal((await redeemBetaLink(pool, id, await link(), () => NOW + 2000)).result, 'ok');
  await assert.rejects(() => pool.query(`INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at)
    VALUES('beta-second',$1,'paid_entry','beta_tester','again',$2,$3)`, [id, new Date(NOW), new Date(BETA.endsAt)]), { code: '23505' });
  assert.equal((await planAt(id, NOW + 3000)).effective_plan_id, 'free');
  await pool.query('DELETE FROM users WHERE id=$1', [id]);
  assert.equal((await redeemBetaLink(pool, await user(), code, at)).result, 'invalid');
  const listed = (await listBetaLinks(pool)).find(item => item.code === code);
  assert.deepEqual([listed.used, listed.used_by], [true, null]);
});

test('from the end of the beta on, no link works', async () => {
  const id = await user();
  const code = await link();
  assert.deepEqual(await redeemBetaLink(pool, id, code, () => BETA.endsAt), { result: 'ended', until: BETA.endsAt });
  assert.equal(await isBetaTester(pool, id), false);
  assert.equal((await pool.query('SELECT redeemed_at FROM beta_links WHERE code=$1', [code])).rows[0].redeemed_at, null);
});
