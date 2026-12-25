'use strict';
// Delete account (0117) from the outside: the real Cloud over HTTP, its session and its fresh identity check, against the throwaway
// PostgreSQL that `node scripts/run-cloud-tests.mjs --integration` creates for this file. Beats are seeded as the browser does, on the
// FAKE Telegram; the payment provider is a double.
// Covers: what ends with the account (public profile, links, packs, shared folders, friends, notices, a change already on its way) and
// what stays (friends' own copies, payments, the map of stored files); a failure halfway leaves everything as it was; the subscription is
// canceled even if the provider keeps failing, if its answer is lost, or if the purchase is confirmed during or after the deletion.
// The beat store (0120), on the Stripe double of helpers/store-lab.cjs: a seller's deletion ends its selling all or nothing, and what was
// bought stays, whoever of the two deletes the account. The Cloud itself runs with the store off, as in production today.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { withAccountsPostgres, signIn, password } = require('./helpers/accounts-postgres.cjs');
const lab = require('./helpers/catalog-copies-lab.cjs');
const { testKeyring } = require('./helpers/catalog-file-keys.cjs');
const { buildDoors } = require('../catalog/shared-media');
const { insertDoorInTx, resolveToken } = require('../catalog/door-store');
const { createLibraryTx } = require('../catalog/library-tx');
const { createCursorSigner } = require('../catalog/cursor');
const { ensureProfileInTx } = require('../catalog/profiles');
const { createPublicGallery } = require('../catalog/public-gallery');
const { createSharePublic } = require('../catalog/share-public');
const socialProfiles = require('../catalog/social-profiles');
const { createCommercialCatalog } = require('../billing-commercial-catalog');
const { createBillingLifecycle } = require('../billing-lifecycle');
const { createBillingProviderActionWorker } = require('../billing-provider-actions');
const { catalogLimits } = require('../access-runtime');
const { buildSocial } = require('../social/routes');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../password-kdf');
const { storeLab } = require('./helpers/store-lab.cjs');

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const DAY = 86_400_000;
const commercial = createCommercialCatalog({ provider: 'polar', environment: 'sandbox', providerMappings: {
  paid_entry_monthly_v1: { productId: 'prod_paid', priceId: 'price_paid' }, highest_paid_monthly_v1: { productId: 'prod_high', priceId: 'price_high' } } });
const lifecycle = createBillingLifecycle({ adapter: { provider: 'polar', environment: 'sandbox', catalog: commercial,
  async getOrder() { throw new Error('unused'); }, async getSubscription() { throw new Error('unused'); } } });

// A native library whose owner can sign in with the common password.
const producer = async (pool) => signable(pool, await lab.nativeLibrary(pool));
async function signable(pool, lib) {
  const salt = crypto.randomBytes(16).toString('hex');
  await pool.query(`UPDATE users SET password_hash = $2, password_salt = $3, password_hash_algorithm = $4, username_source = 'beatgaler' WHERE id = $1`,
    [lib.userId, await hashPassword(password, salt), salt, PASSWORD_HASH_ALGORITHM]);
  return { ...lib, id: lib.userId, email: `${lib.userId}@fake.invalid`, installation: `install_${lib.userId}` };
}
// The Cloud of the test has no transport bots: a vault tied to the lab's one would make the sign-in wait for it.
async function enter(pool, cloud, account) {
  await pool.query('UPDATE vaults SET transport_bot_id = NULL WHERE user_id = $1', [account.id]);
  return signIn(cloud, account);
}
async function removeAccount(cloud, token) {
  const proof = JSON.parse((await cloud.request('reauth', { headers: bearer(token), body: { password } })).text).reauth_token;
  return cloud.request('account/delete', { headers: bearer(token), body: { reauthToken: proof } });
}
// A paid order as billing reads it from the provider, applied by its real handler inside the caller's transaction.
async function applyOrder(client, userId) {
  const start = new Date().toISOString(); const end = new Date(Date.now() + 30 * DAY).toISOString();
  const subscription = { id: `sub-${userId}`, customer_id: `cus-${userId}`, product_id: 'prod_paid', price_id: 'price_paid', status: 'active',
    current_period_start: start, current_period_end: end, cancel_at_period_end: false };
  await lifecycle.handlers['order.paid'].apply(client, { resolvedUserId: userId, provider: 'polar', environment: 'sandbox',
    event: { eventType: 'order.paid', validatedPayload: { timestamp: start } } },
  { subscription, order: { id: `ord-${userId}`, customer_id: `cus-${userId}`, subscription_id: subscription.id, checkout_id: null, product_id: 'prod_paid',
    product_price_id: 'price_paid', status: 'paid', paid: true, net_amount: 699, refunded_amount: 0, currency: 'usd', billing_reason: 'subscription_create',
    invoice_number: `INV-${userId}`, items: [{ id: `item-${userId}`, amount: 699, product_price_id: 'price_paid', start_timestamp: start, end_timestamp: end }] } });
}
async function inTx(pool, fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
}
const pay = (pool, userId) => inTx(pool, (client) => applyOrder(client, userId));
const actions = async (pool, userId) => (await pool.query(`SELECT action_type, provider_subscription_id AS sub, state, attempt_count, next_attempt_at
  FROM billing_provider_actions WHERE user_id = $1`, [userId])).rows;
const due = (pool, userId) => pool.query("UPDATE billing_provider_actions SET next_attempt_at = now() - interval '1 second' WHERE user_id = $1 AND next_attempt_at IS NOT NULL", [userId]);
// The provider: fails as many times as told; `loseAnswer` cancels but the answer never arrives.
function provider({ failures = 0, loseAnswer = false } = {}) {
  const state = { asked: 0, canceled: new Set() };
  return { state, adapter: { provider: 'polar', environment: 'sandbox',
    async getSubscription(id) {
      return state.canceled.has(id) ? { id, status: 'canceled', cancel_at_period_end: true, ended_at: new Date(Date.now() - 1000).toISOString() } : { id, status: 'active' };
    },
    async revokeSubscription({ subscriptionId }) {
      state.asked += 1;
      if (state.asked <= failures) throw Object.assign(new Error('down'), { code: 'POLAR_TEMPORARY_UNAVAILABLE' });
      state.canceled.add(subscriptionId);
      if (loseAnswer) throw Object.assign(new Error('lost'), { code: 'POLAR_ANSWER_LOST' });
    } } };
}
const count = async (pool, sql, params) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n;
const gone = (promise, label) => assert.rejects(promise, (e) => { assert.equal(e.status, 404, `${label}: ${e.code} ${e.message}`); return true; });

// All the cases of the file share its database: the lab is prepared once.
const withCloud = (fn) => withAccountsPostgres(async ({ start }) => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  try {
    if (!(await pool.query('SELECT 1 FROM catalog_native_activation')).rowCount) await lab.prepareLab(pool);
    await fn(pool, await start('main'));
  } finally { await pool.end(); }
});

test('deleting an account closes everything others could see, keeps payments and the map of files, and cancels the subscription', { timeout: 180_000 }, () => withCloud(async (pool, cloud) => {
  const [me, friend] = [await producer(pool), await producer(pool)];
  const m = lab.modules(pool);
  const [loose, inFolder, friendBeat] = [await lab.seedBeat(pool, m, me, 'Haze'), await lab.seedBeat(pool, m, me, 'Night'), await lab.seedBeat(pool, m, friend, 'Mine')];
  await lab.sharing(pool, me, loose, 'PUBLIC');
  const doors = buildDoors({ enabled: true, pool, authority: m.a, fileKeys: m.fileKeys, keyring: testKeyring(), resolveAccess: async () => catalogLimits(null) });
  const libraryTx = createLibraryTx({ pool, authority: m.a, variant: 'account-close' });
  const { profile } = await libraryTx.mutate(me.userId, { era: me.era, epoch: me.epoch }, (tx) => ensureProfileInTx(tx.client, { uid: me.userId, insertDoorInTx }));
  await pool.query(`INSERT INTO catalog_folders(user_id, folder_id, name, visibility) VALUES ($1, $2, 'Set', 'PUBLIC'), ($3, $4, 'Theirs', 'PRIVATE')`,
    [me.userId, `fo-${crypto.randomUUID()}`, friend.userId, `fo-${crypto.randomUUID()}`]);
  const folderOf = async (lib) => (await pool.query('SELECT folder_id FROM catalog_folders WHERE user_id = $1', [lib.userId])).rows[0].folder_id;
  await pool.query(`INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, folder_id) VALUES ($1, $2, 'PUBLIC', $3)`, [me.userId, inFolder, await folderOf(me)]);

  // Social: a friend on both sides of shared editing, a pending request, a notice of mine in their Inbox, a status.
  await pool.query('UPDATE users SET email = NULL WHERE id = $1', [friend.userId]); // an account without an e-mail asks for friendship without verifying it
  const social = buildSocial({ pool, doorStore: doors.doorStore, profiles: socialProfiles });
  await pool.query('INSERT INTO social_friendships(user_a, user_b) VALUES (least($1::text, $2::text), greatest($1::text, $2::text))', [me.userId, friend.userId]);
  await inTx(pool, (client) => social.inbox.notify(client, { userId: friend.userId, kind: 'FRIEND_ACCEPTED', actorUserId: me.userId, subject: {} }));
  await pool.query("INSERT INTO social_status(user_id, text, expires_at) VALUES ($1, 'cooking', now() + interval '1 day')", [me.userId]);
  for (const [owner, guest] of [[me, friend], [friend, me]]) {
    await pool.query('INSERT INTO catalog_cowork(user_id, generation_id, guest_id, folder_id) VALUES ($1, $2, $3, $4)', [owner.userId, owner.generationId, guest.userId, await folderOf(owner)]);
  }
  const link = await lab.linkFor(m, me, loose);
  const pack = await lab.packFor(m, me, [loose, inFolder]);
  const copy = await m.copies.saveCopy({ ...lab.hdrOf(friend), idempotencyKey: lab.key(), ownerId: me.userId, beatId: loose });
  await pool.query("INSERT INTO beta_links(code, created_by, redeemed_by, redeemed_at) VALUES ('abcdefghij', $1, $2, now())", [friend.userId, me.userId]);
  await pool.query('INSERT INTO look_invites(invitee_id, inviter_id, joined_at) VALUES ($1, $2, now())', [friend.userId, me.userId]);
  await pay(pool, me.userId);

  const gallery = createPublicGallery({ pool, libraryTx, sharedMedia: { issueSharedAccessMany: async () => [] }, cursorSigner: createCursorSigner({ keys: [{ kid: 'k1', secret: crypto.randomBytes(32) }] }) });
  const share = createSharePublic({ doorStore: { resolveToken }, pool, libraryTx, keyring: testKeyring(), ownerNameOf: async () => 'someone',
    sharedMedia: { issueSharedAccessMany: async ({ items }) => items.map((i) => ({ ...i, access: null })) },
    visitorDirect: { session: async () => ({}), reserve: async () => ({}), renew: async () => ({}), stop: async () => ({}), report: async () => ({}) } });
  const visitor = crypto.randomBytes(32).toString('base64url');
  const openShare = (token) => share.open({ token, visitor, ip: '192.0.2.7' });
  assert.equal((await gallery.beat({ handle: profile.handle, beatId: loose })).beat.name, 'Haze');
  assert.deepEqual((await openShare(link.doorToken)).page.beats.map((b) => b.beatId), [loose]);
  assert.equal((await openShare(pack.doorToken)).page.beats.length, 2);
  const stored = await count(pool, 'catalog_media_objects WHERE user_id = $1', [me.userId]);
  assert.ok(stored > 0);

  const token = await enter(pool, cloud, me);
  const other = await enter(pool, cloud, me);
  const deleted = await removeAccount(cloud, token);
  assert.equal(deleted.status, 200, deleted.text);

  // Nobody gets in, and nothing of it can be opened.
  assert.equal((await cloud.request('login', { body: { email: me.email, password, beatgalerUserId: me.installation } })).status, 401);
  assert.equal((await cloud.request('account', { headers: bearer(other) })).status, 401);
  await gone(gallery.profile({ handle: profile.handle }), 'profile');
  await gone(gallery.beat({ handle: profile.handle, beatId: loose }), 'public beat');
  await gone(openShare(link.doorToken), 'link');
  await gone(openShare(pack.doorToken), 'pack');
  assert.equal(await count(pool, "access_doors WHERE owner_user_id = $1 AND state <> 'REVOKED'", [me.userId]), 0);
  assert.equal(await count(pool, "catalog_cowork WHERE state <> 'CLOSED'"), 0, 'shared editing ends on both sides');
  // A change that left before the deletion arrives after it.
  await assert.rejects(m.shares.linkForBeat({ ...lab.hdrOf(me), idempotencyKey: lab.key(), beatId: inFolder }), { code: 'CATALOG_EPOCH_STALE', status: 409 });

  // The friend: no friend, no notice, no way to look them up, and their own copy still plays without an author.
  assert.deepEqual((await social.graph.listFriends({ userId: friend.userId })).items, []);
  assert.deepEqual((await social.inbox.list(friend.userId)).items, []);
  await assert.rejects(social.graph.requestFriend({ userId: friend.userId, idempotencyKey: lab.key(), toUserId: me.userId }), { code: 'USER_NOT_FOUND' });
  await assert.rejects(social.graph.block({ userId: friend.userId, otherId: me.userId }), { code: 'USER_NOT_FOUND' });
  const theirs = (await m.q.listBeats({ userId: friend.userId, query: {} })).items;
  assert.deepEqual(theirs.map((b) => b.id).sort(), [copy.beatId, friendBeat].sort());
  assert.equal((await m.q.getBeat({ userId: friend.userId, beatId: copy.beatId })).copy.source, null);
  assert.ok(await m.media.issueAccess({ userId: friend.userId, fileId: await lab.currentFile(pool, friend.userId, copy.beatId, 'MASTER') }));

  // Kept: the payment, and where every stored file is, found through the tombstone. Nothing asks for a physical deletion.
  assert.equal(await count(pool, 'billing_payments WHERE user_id = $1', [me.userId]), 1);
  assert.equal(await count(pool, 'catalog_media_objects o JOIN account_tombstones t USING (user_id) WHERE o.message_id IS NOT NULL'), stored);
  assert.equal(await count(pool, 'catalog_account_deletions'), 0);

  // The subscription is canceled although the provider fails more times than any other action is allowed to.
  const polar = provider({ failures: 3 });
  const worker = createBillingProviderActionWorker({ pool, adapter: polar.adapter, retryBaseMs: 5, retryMaxMs: 5, maxAttempts: 2 });
  assert.deepEqual((await actions(pool, me.userId)).map((a) => [a.action_type, a.sub, a.state]), [['REVOKE_SUBSCRIPTION', `sub-${me.userId}`, 'PENDING']]);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(worker.processNext({ workerId: 'w' }), { code: 'POLAR_TEMPORARY_UNAVAILABLE' });
    assert.ok((await actions(pool, me.userId))[0].next_attempt_at, `failure ${i + 1} is tried again`);
    await due(pool, me.userId);
  }
  assert.equal((await worker.processNext({ workerId: 'w' })).state, 'SUCCEEDED');
  assert.ok(polar.state.canceled.has(`sub-${me.userId}`));
  // Late news of the same subscription neither revives nor repeats anything.
  await pay(pool, me.userId);
  assert.equal(await worker.processNext({ workerId: 'w' }), null);
  // Closing again changes nothing.
  await pool.query('SELECT account_close($1)', [me.userId]);
  assert.equal((await actions(pool, me.userId)).length, 1);
}));

test('a deletion that fails halfway leaves the account, its links and its subscription as they were', { timeout: 120_000 }, () => withCloud(async (pool, cloud) => {
  const me = await producer(pool);
  const m = lab.modules(pool);
  const link = await lab.linkFor(m, me, await lab.seedBeat(pool, m, me, 'Haze'));
  await pay(pool, me.userId);
  await pool.query(`CREATE FUNCTION fail_now() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'halfway'; END $$`);
  await pool.query('CREATE TRIGGER fail_now BEFORE INSERT ON billing_provider_actions FOR EACH ROW EXECUTE FUNCTION fail_now()');
  const failed = await removeAccount(cloud, await enter(pool, cloud, me));
  assert.ok(failed.status >= 500, failed.text);
  assert.equal(await count(pool, 'account_tombstones WHERE user_id = $1', [me.userId]), 0);
  assert.equal(await count(pool, "access_doors WHERE owner_user_id = $1 AND state = 'ACTIVE' AND door_id = $2", [me.userId, link.linkId]), 1);
  assert.deepEqual(await actions(pool, me.userId), []);

  await pool.query('DROP TRIGGER fail_now ON billing_provider_actions');
  const done = await removeAccount(cloud, await enter(pool, cloud, me));
  assert.equal(done.status, 200, done.text);
  assert.equal((await actions(pool, me.userId)).length, 1);

  // The provider canceled but its answer was lost: the next try sees it is over and does not ask twice.
  const polar = provider({ loseAnswer: true });
  const worker = createBillingProviderActionWorker({ pool, adapter: polar.adapter, retryBaseMs: 5, retryMaxMs: 5, maxAttempts: 2 });
  await assert.rejects(worker.processNext({ workerId: 'w' }), { code: 'POLAR_ANSWER_LOST' });
  await due(pool, me.userId);
  assert.equal((await worker.processNext({ workerId: 'w' })).state, 'SUCCEEDED');
  assert.equal(polar.state.asked, 1);
  cloud.takeAlerts();
}));

test('a purchase confirmed during or after the deletion is canceled too; a living account is never touched', { timeout: 120_000 }, () => withCloud(async (pool, cloud) => {
  const [during, after, living] = [await producer(pool), await producer(pool), await producer(pool)];

  // The payment is being written when the deletion arrives: they take turns, and the deletion sees it.
  const client = await pool.connect();
  const token = await enter(pool, cloud, during);
  await client.query('BEGIN');
  await applyOrder(client, during.userId);
  const deletion = removeAccount(cloud, token);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await client.query('COMMIT');
  client.release();
  const answer = await deletion;
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual((await actions(pool, during.userId)).map((a) => a.sub), [`sub-${during.userId}`]);

  // The checkout was left open and paid after deleting.
  assert.equal((await removeAccount(cloud, await enter(pool, cloud, after))).status, 200);
  assert.deepEqual(await actions(pool, after.userId), []);
  await pay(pool, after.userId);
  assert.deepEqual((await actions(pool, after.userId)).map((a) => a.state), ['PENDING']);

  await pay(pool, living.userId);
  assert.deepEqual(await actions(pool, living.userId), []);
  await assert.rejects(pool.query('SELECT account_close($1)', [living.userId]), { code: '23514' });
}));

// The store of a test: its sellers can sign in, and what an order shows by its link.
async function withShop(pool, fn) {
  const store = storeLab(pool);
  try {
    const s = store.shop();
    const row = async (order) => (await pool.query('SELECT status, refund_state, delivered_at, terms_sha256 FROM store_orders WHERE order_id = $1', [order.orderId])).rows[0];
    const link = async (order) => { const o = (await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order; return [o.status, o.available, o.files.map((x) => x.slot).sort(), o.terms.sha256]; };
    const plays = async (order) => (await s.delivery.access({ token: s.tokenOf(order), slots: ['MASTER'], originKey: 'o' })).items.map((i) => Boolean(i.access));
    return await fn({ s, row, link, plays });
  } finally { await store.stop(); }
}

test('store: deleting a seller closes the shop all or nothing; a late payment is refunded whole and what was sold stays', { timeout: 180_000 }, () => withCloud((pool, cloud) => withShop(pool, async ({ s, row, link, plays }) => {
  const me = await signable(pool, await s.seller());
  const beat = await s.forSale(me, 'Haze', { BASIC: null, EXCLUSIVE: 50000 }, { stems: true });
  const sold = await s.buy(me, beat, 'BASIC', 2900);
  await s.pay(sold);
  const soldLink = await link(sold);
  assert.deepEqual([soldLink.slice(0, 3), await plays(sold)], [['PAID', true, ['MASTER']], [true]]);
  const [unpaid, reserved] = [await s.buy(me, beat, 'BASIC', 2900), await s.buy(me, beat, 'EXCLUSIVE', 50000)];
  const shopNow = async () => [
    (await pool.query('SELECT closed_at IS NOT NULL AS closed, charges_enabled FROM store_sellers WHERE user_id = $1', [me.userId])).rows.map((r) => [r.closed, r.charges_enabled]),
    await count(pool, 'store_listings WHERE owner_user_id = $1', [me.userId]),
    (await pool.query('SELECT status, count(*)::int AS n FROM store_orders WHERE seller_user_id = $1 GROUP BY status ORDER BY status', [me.userId])).rows.map((r) => `${r.status}:${r.n}`),
    await count(pool, 'store_exclusive_holds WHERE seller_user_id = $1', [me.userId])];
  const open = [[[false, true]], 2, ['PAID:1', 'PENDING:2'], 1];
  assert.deepEqual(await shopNow(), open);

  // Without the fresh identity check the deletion is refused: the account lives and its shop is as it was, still selling.
  const token = await enter(pool, cloud, me);
  const refused = await cloud.request('account/delete', { headers: bearer(token), body: { reauthToken: 'not-a-proof' } });
  assert.ok(refused.status >= 400 && refused.status < 500, refused.text);
  assert.equal(await count(pool, 'account_tombstones WHERE user_id = $1', [me.userId]), 0);
  assert.deepEqual(await shopNow(), open);
  const third = await s.buy(me, beat, 'BASIC', 2900);
  await s.pay(third);
  assert.deepEqual([(await row(third)).status, await plays(third)], ['PAID', [true]]);

  // A deletion that fails halfway takes the shop back with it.
  await pool.query(`CREATE FUNCTION fail_shop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'halfway'; END $$`);
  await pool.query('CREATE TRIGGER fail_shop BEFORE INSERT ON store_order_events FOR EACH ROW EXECUTE FUNCTION fail_shop()');
  assert.ok((await removeAccount(cloud, token)).status >= 500);
  await pool.query('DROP TRIGGER fail_shop ON store_order_events');
  assert.equal(await count(pool, 'account_tombstones WHERE user_id = $1', [me.userId]), 0);
  assert.deepEqual(await shopNow(), [[[false, true]], 2, ['PAID:2', 'PENDING:2'], 1]);

  const done = await removeAccount(cloud, await enter(pool, cloud, me));
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(await shopNow(), [[[true, false]], 0, ['EXPIRED:2', 'PAID:2'], 0]);
  await assert.rejects(s.buy(me, beat, 'BASIC', 2900), (e) => e.status === 404 || e.code === 'NOT_FOR_SALE');
  // Paying an order the deletion closed: the money goes back whole and nothing is delivered. Asked twice, refunded once.
  for (const late of [unpaid, reserved, unpaid]) await s.pay(late);
  assert.deepEqual(s.stripe.refunds.map((r) => r.orderId), [unpaid.orderId, reserved.orderId]);
  for (const late of [unpaid, reserved]) {
    const r = await row(late);
    assert.deepEqual([r.status, r.refund_state, r.delivered_at], ['EXPIRED', 'DONE', null]);
    assert.equal(await count(pool, 'store_order_files WHERE order_id = $1', [late.orderId]), 0);
    assert.deepEqual((await link(late)).slice(0, 3), ['EXPIRED', false, []]);
  }
  // What was paid before stays as it was: its contract and its files, by the same link.
  assert.deepEqual([await link(sold), await plays(sold), await plays(third)], [soldLink, [true], [true]]);
  await pool.query('SELECT account_close($1)', [me.userId]);
  assert.deepEqual(await shopNow(), [[[true, false]], 0, ['EXPIRED:2', 'PAID:2'], 0]);
  cloud.takeAlerts();
})));

test('store: a buyer who deletes the account keeps the order and its link; the seller and the sale are untouched', { timeout: 180_000 }, () => withCloud((pool, cloud) => withShop(pool, async ({ s, row, link, plays }) => {
  const [seller, buyer] = [await s.seller(), await producer(pool)];
  const beat = await s.forSale(seller, 'Keeper', { BASIC: null });
  const order = await s.buy(seller, beat, 'BASIC', 2900, { buyerUserId: buyer.userId, email: null });
  await s.pay(order);
  const copy = await s.delivery.claim({ ...lab.hdrOf(buyer), token: s.tokenOf(order) });
  const before = [await link(order), await row(order)];
  const unpaid = await s.buy(seller, beat, 'BASIC', 2900, { buyerUserId: buyer.userId, email: null });

  const done = await removeAccount(cloud, await enter(pool, cloud, buyer));
  assert.equal(done.status, 200, done.text);
  assert.deepEqual([await link(order), await row(order)], before);
  assert.deepEqual(await plays(order), [true]);
  // The copy in the deleted library is not erased either (no stored file is), though nobody can sign in to it any more.
  assert.equal(await count(pool, 'catalog_beat_copies WHERE user_id = $1 AND beat_id = $2 AND purchase_order_id = $3', [buyer.userId, copy.beatId, order.orderId]), 1);
  // An order the buyer left unpaid can still be paid by its link and is delivered there.
  await s.pay(unpaid);
  assert.deepEqual([(await row(unpaid)).status, await plays(unpaid)], ['PAID', [true]]);
  assert.deepEqual([(await pool.query('SELECT closed_at FROM store_sellers WHERE user_id = $1', [seller.userId])).rows[0].closed_at, await count(pool, 'store_listings WHERE owner_user_id = $1', [seller.userId])], [null, 1]);
})));
