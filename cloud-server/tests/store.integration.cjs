'use strict';
// Ola 7 · la tienda de beats sobre el PostgreSQL desechable de `node scripts/run-cloud-tests.mjs --integration` (DATABASE_URL), con las
// piezas reales (store, delivery, webhooks, routers, catálogo, copias, purga) y dos DOBLES: Stripe (un objeto con los métodos de
// store/stripe.js; la firma del webhook sí es la real) y Telegram (FAKE, helpers/catalog-copies-lab.cjs). Nada sale de la máquina.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const { Readable } = require('stream');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { buildDoors } = require('../catalog/shared-media');
const { insertDoorInTx } = require('../catalog/door-store');
const { ensureProfileInTx } = require('../catalog/profiles');
const { createLibraryTx } = require('../catalog/library-tx');
const { createInbox } = require('../social/inbox');
const { readCatalogConfig } = require('../catalog/config');
const { catalogLimits } = require('../access-runtime.js');
const { buildStoreServices } = require('../store');
const { createStoreRouter, createStorePublicRouter } = require('../store/routes');
const { signPayload } = require('../store/stripe');
const { createStripeNotices } = require('../store/stripe-notices');
const { createStoreWebhooks } = require('../store/webhooks');
const licenses = require('../store/licenses');
const { createModerationDesk } = require('../catalog/moderation');
const { createModerationCli } = require('../operator/moderation-cli');
const { prepareLab, modules, nativeLibrary, hdrOf, drain, sharing, linkFor, currentFile, key, sha } = require('./helpers/catalog-copies-lab.cjs');
const { testKeyring } = require('./helpers/catalog-file-keys.cjs');
const { storeLab, SECRET, WEB } = require('./helpers/store-lab.cjs');
const { createPublicGallery } = require('../catalog/public-gallery');
const { createCursorSigner } = require('../catalog/cursor');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
const { shop, seedBeat, stop } = storeLab(pool);

test.before(async () => { await applyMigrations(pool); await prepareLab(pool); });
test.after(async () => { await stop(); await pool.end(); });

const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return extra(e); });
const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const orderRow = (orderId) => one('SELECT * FROM store_orders WHERE order_id = $1', [orderId]);

const slotsOf = (opened) => opened.order.files.map((f) => f.slot).sort();
const accessOf = async (s, token, slots) => (await s.delivery.access({ token, slots, originKey: 'o' })).items.map((i) => `${i.slot}:${i.access ? 'yes' : 'no'}`);

test('comprar sin cuenta: precio y archivos los fija el servidor; firma, repetición y datos falsos del webhook; el enlace da solo los archivos de su licencia', async () => {
  const s = shop();
  const A = await s.seller();
  const beat = await s.forSale(A, 'Haze', { BASIC: null, PREMIUM: 5500, TRACKOUT: null });

  // Lo que se ofrece: solo las licencias cuyos archivos existen (sin stems no hay Trackout), con el precio del vendedor o el sugerido.
  const offer = await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' });
  assert.deepEqual(offer.licenses.map((l) => [l.tier, l.priceMinor, l.files]), [['BASIC', 2900, ['MP3']], ['PREMIUM', 5500, ['MP3', 'WAV']]]);
  assert.deepEqual((await s.store.prices({ handle: A.handle, beatIds: [beat, 'b-nope'], limitKey: 'o' })).prices, { [beat]: { fromMinor: 2900, soldExclusive: false } });
  const listing = (await s.store.getListing({ userId: A.userId, beatId: beat })).listing;
  assert.deepEqual(listing.tiers.find((t) => t.tier === 'TRACKOUT').missing, ['STEMS']);
  const preview = await s.store.termsPreview({ handle: A.handle, beatId: beat, tier: 'PREMIUM', limitKey: 'o' });
  assert.match(preview.text, /Ana Seller/);

  // El cliente no decide nada: otro precio, otra versión de términos, sin aceptar o una licencia que no se vende → nada se crea.
  await rejects(s.buy(A, beat, 'PREMIUM', 100), 'PRICE_CHANGED', (e) => e.detail.priceMinor === 5500);
  await rejects(s.buy(A, beat, 'PREMIUM', 5500, { termsVersion: 'v1' }), 'TERMS_CHANGED');
  await rejects(s.buy(A, beat, 'PREMIUM', 5500, { accept: 'yes' }), 'INPUT_INVALID');
  await rejects(s.buy(A, beat, 'TRACKOUT', 9900), 'NOT_FOR_SALE');
  await rejects(s.buy(A, beat, 'UNLIMITED', 19900), 'NOT_FOR_SALE');
  await rejects(s.buy(A, beat, 'PREMIUM', 5500, { legalName: 'x{y}' }), 'INPUT_INVALID');
  assert.equal((await one('SELECT count(*)::int AS n FROM store_orders')).n, 0);
  assert.equal(s.stripe.sessions.length, 0);

  const order = await s.buy(A, beat, 'PREMIUM', 5500);
  const token = s.tokenOf(order);
  assert.match(token, /^[A-Za-z0-9_-]{22}$/); // 128 bits
  const session = s.stripe.sessions[0];
  assert.deepEqual([session.account, session.amountMinor, session.feeMinor, session.currency, session.successUrl], [A.account, 5500, 0, 'usd', `${WEB}/o/${token}`]);
  const row = await orderRow(order.orderId);
  assert.deepEqual([row.status, row.amount_minor, row.fee_minor, row.files, row.tier], ['PENDING', 5500, 0, ['MP3', 'WAV'], 'PREMIUM']);
  assert.ok(!JSON.stringify(row).includes(token), 'only the hash of the link is stored');
  assert.ok(!JSON.stringify(row).includes('bo@buyer.invalid'), 'the buyer email is stored encrypted');
  assert.equal(row.terms_sha256, sha(row.terms_text));
  for (const piece of ['Bo Buyer', 'Ana Seller', order.orderId, 'US$55.00', 'Mexico', 'This license lasts 10 years', 'Licensor: Ana Seller, 20']) assert.ok(row.terms_text.includes(piece), `the contract names ${piece}`);

  // Sin pagar: el enlace muestra el pedido, pero no hay archivos.
  assert.deepEqual([(await s.delivery.open({ token, originKey: 'o' })).order.status, slotsOf(await s.delivery.open({ token, originKey: 'o' }))], ['PENDING', []]);
  // El pedido dice qué beat es con el id que usa el perfil público, su BPM (número) y su tonalidad (aquí no tiene).
  const shown = (await s.delivery.open({ token, originKey: 'o' })).order;
  assert.deepEqual([shown.beatId, shown.bpm, shown.key], [beat, 140, null]);
  // El perfil público anuncia la tienda solo cuando está encendida.
  const galleryWith = (store) => createPublicGallery({ pool, libraryTx: createLibraryTx({ pool, authority: s.m.a, variant: 'public' }), sharedMedia: { issueSharedAccessMany: async () => [] },
    cursorSigner: createCursorSigner({ keys: [{ kid: 'k1', secret: crypto.randomBytes(32) }] }), store });
  const [withStore, without] = [await galleryWith(true).profile({ handle: A.handle }), await galleryWith(false).profile({ handle: A.handle })];
  assert.deepEqual([withStore.capabilities, 'capabilities' in without, withStore.profile.handle], [{ store: true }, false, A.handle]);
  await rejects(s.delivery.access({ token, slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');

  // Webhook: sin firma válida no entra nada.
  const [paid, opts] = s.paidEvent(order);
  const raw = Buffer.from(JSON.stringify({ id: 'evt_forged', type: 'checkout.session.completed', created: 1, account: A.account, data: { object: paid } }));
  for (const signatureHeader of [undefined, '', 't=1,v1=00', signPayload({ rawBody: raw, secret: 'whsec_another_secret_000' }), signPayload({ rawBody: raw, secret: SECRET, timestamp: Math.floor(Date.now() / 1000) - 3600 }),
    signPayload({ rawBody: Buffer.concat([raw, Buffer.from(' ')]), secret: SECRET })]) {
    await rejects(s.webhooks.receive('STRIPE', { rawBody: raw, headers: { 'stripe-signature': signatureHeader } }), 'SIGNATURE_INVALID');
  }
  assert.equal((await one('SELECT count(*)::int AS n FROM store_webhook_events')).n, 0);
  // Firmado, pero no cuadra con el pedido (otra cuenta, otro importe, otra moneda, otra sesión de pago): no se paga ni se entrega.
  const other = await s.seller('Other Seller');
  for (const [over, account] of [[{}, other.account], [{ amount_total: 100 }, A.account], [{ currency: 'mxn' }, A.account], [{ id: 'cs_test_other' }, A.account], [{ payment_status: 'unpaid' }, A.account]]) {
    assert.deepEqual((await s.send('checkout.session.completed', { ...paid, ...over }, { account })).results.map((r) => r.outcome), ['IGNORED'], JSON.stringify(over));
  }
  assert.equal((await orderRow(order.orderId)).status, 'PENDING');

  // El pago de verdad: pagado y entregado. Repetir el mismo evento (mismo id) o el mismo hecho (otro id) no cambia nada.
  const first = await s.send('checkout.session.completed', paid, opts);
  assert.deepEqual([first.received.duplicate, first.results.map((r) => r.outcome)], [false, ['PROCESSED']]);
  assert.deepEqual([(await s.send('checkout.session.completed', paid, { ...opts, id: first.id })).received.duplicate, (await s.send('checkout.session.async_payment_succeeded', paid, opts)).results[0].outcome], [true, 'PROCESSED']);
  const done = await orderRow(order.orderId);
  assert.deepEqual([done.status, done.delivered_at !== null, done.provider_payment_id], ['PAID', true, paid.payment_intent]);
  assert.equal((await one("SELECT count(*)::int AS n FROM store_order_events WHERE order_id = $1 AND kind IN ('PAID', 'DELIVERED')", [order.orderId])).n, 2);
  assert.equal((await one("SELECT count(*)::int AS n FROM social_notifications WHERE user_id = $1 AND kind = 'SALE'", [A.userId])).n, 1);
  assert.deepEqual(s.mails.map((x) => [x.kind, x.to, x.token]), [['store_purchase', 'bo@buyer.invalid', `${WEB}/o/${token}`]]);

  // El enlace: los archivos de la licencia y ni uno más, se pida lo que se pida.
  const opened = await s.delivery.open({ token, originKey: 'o' });
  assert.deepEqual([opened.order.status, slotsOf(opened), opened.order.terms.sha256], ['PAID', ['FILES:0', 'MASTER'], row.terms_sha256]);
  assert.deepEqual(await accessOf(s, token, ['MASTER', 'FILES:0', 'FILES:1', 'PROJECT', 'ARTWORK']), ['MASTER:yes', 'FILES:0:yes', 'FILES:1:no', 'PROJECT:no', 'ARTWORK:no']);
  await rejects(s.delivery.access({ token, slots: ['../MASTER'], originKey: 'o' }), 'INPUT_INVALID');
  assert.equal((await one("SELECT ip FROM store_order_events WHERE order_id = $1 AND kind = 'CHECKOUT_STARTED'", [order.orderId])).ip, '203.0.113.9');
  const basic = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(basic);
  assert.deepEqual(await accessOf(s, s.tokenOf(basic), ['MASTER', 'FILES:0']), ['MASTER:yes', 'FILES:0:no'], 'a Basic license never gets the WAV');
  assert.equal(await s.delivery.visitorDoor({ token }), `door-${order.orderId}`);

  // Un enlace no se adivina: 128 bits, y un origen que prueba enlaces queda bloqueado.
  await rejects(s.delivery.open({ token: `${token.slice(0, 21)}${token.endsWith('A') ? 'B' : 'A'}`, originKey: 'guesser' }), 'NOT_FOUND');
  let blocked = null;
  for (let i = 0; i < 40 && !blocked; i++) await s.delivery.open({ token: crypto.randomBytes(16).toString('base64url'), originKey: 'guesser' }).catch((e) => { if (e.code === 'RATE_LIMITED') blocked = e; else assert.equal(e.code, 'NOT_FOUND'); });
  assert.equal(blocked?.status, 429);
  await rejects(s.delivery.open({ token, originKey: 'guesser' }), 'RATE_LIMITED');
});

test('comprar con cuenta: copia comprada que no cuenta en el límite; el vendedor purga el beat y borra su tienda, y el comprador conserva sus archivos', async () => {
  const s = shop();
  const A = await s.seller(); const B = await nativeLibrary(pool); const C = await nativeLibrary(pool);
  const beat = await s.forSale(A, 'Keeper', { BASIC: null, PREMIUM: null });
  const free = await s.forSale(A, 'Free one', {});
  await rejects(s.buy(A, beat, 'PREMIUM', 4900, { buyerUserId: A.userId }), 'OWN_BEAT');

  const order = await s.buy(A, beat, 'PREMIUM', 4900, { buyerUserId: B.userId, email: null });
  const token = s.tokenOf(order);
  await rejects(s.delivery.claim({ ...hdrOf(B), token }), 'ORDER_NOT_AVAILABLE');
  await s.pay(order);
  assert.deepEqual(s.mails.map((x) => x.to), [`${B.userId}@fake.invalid`], 'without an email in the request, the one of the account');
  assert.equal((await one("SELECT count(*)::int AS n FROM social_notifications WHERE user_id = $1 AND kind = 'PURCHASE_READY'", [B.userId])).n, 1);
  // Otra cuenta con el enlace de un pedido que ya tiene dueño, o el propio vendedor → 404.
  await rejects(s.delivery.claim({ ...hdrOf(C), token }), 'NOT_FOUND');
  await rejects(s.delivery.claim({ ...hdrOf(A), token }), 'NOT_FOUND');

  const copy = await s.delivery.claim({ ...hdrOf(B), token });
  assert.deepEqual([copy.replay, copy.slots.sort()], [false, ['FILES:0', 'MASTER']]);
  assert.deepEqual(await s.delivery.claim({ ...hdrOf(B), token }), { beatId: copy.beatId, replay: true });
  const B2 = { ...B, ...(await one('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [B.userId])) };
  const plays = async (uid, beatId, slot) => Boolean(await s.m.media.issueAccess({ userId: uid, fileId: await currentFile(pool, uid, beatId, slot) }));
  assert.deepEqual([await plays(B.userId, copy.beatId, 'MASTER'), await plays(B.userId, copy.beatId, 'FILES:0')], [true, true]);
  assert.deepEqual(await one('SELECT via_kind, purchase_order_id::text AS o, source_owner_id FROM catalog_beat_copies WHERE user_id = $1 AND beat_id = $2', [B.userId, copy.beatId]), { via_kind: 'PURCHASE', o: order.orderId, source_owner_id: A.userId });
  assert.deepEqual((await pool.query("SELECT DISTINCT reason FROM catalog_key_holds WHERE holder_user_id = $1 AND state = 'ACTIVE'", [B.userId])).rows, [{ reason: 'PURCHASED' }]);
  assert.deepEqual((await s.store.myOrders({ userId: B.userId })).orders.map((o) => [o.orderId, o.status, o.copyBeatId, o.orderPath, o.beatId, o.bpm, o.key]), [[order.orderId, 'PAID', copy.beatId, order.orderPath, beat, 140, null]]);
  assert.deepEqual((await s.store.sales({ userId: A.userId })).sales.map((x) => [x.orderId, x.amountMinor, x.feeMinor]), [[order.orderId, 4900, 0]]);
  // La compra no ocupa el límite de copias del plan: con límite 1, todavía guarda una copia gratis.
  const limited = modules(pool, { maxCopies: 1 }).copies;
  const link = await linkFor(s.m, A, free);
  const saved = await limited.saveCopy({ ...hdrOf(B2), idempotencyKey: key(), ownerId: A.userId, beatId: free, doorToken: link.doorToken });
  assert.ok(saved.beatId);
  await rejects(limited.saveCopy({ ...hdrOf(B2), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: (await linkFor(s.m, A, beat)).doorToken }), 'ALREADY_SAVED');

  // Un invitado compra el mismo beat; después el vendedor lo manda a la papelera y lo purga.
  const guest = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(guest);
  const v = (await one('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [A.userId, beat])).v;
  await s.m.cmd.trashBeats({ ...hdrOf(A), idempotencyKey: key(), items: [{ beatId: beat, expectedVersion: v }] });
  await rejects(s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' }), 'NOT_FOUND');
  const msgs = s.m.server.messages().length;
  const purge = await s.m.purge.requestPurge({ ...hdrOf(A), idempotencyKey: key(), beatIds: [beat] });
  await drain(s.m, pool, A, ['PURGE']);
  assert.equal((await s.m.purge.getPurge({ userId: A.userId, purgeId: purge.purgeId })).items[0].status, 'PURGED');
  assert.deepEqual((await pool.query('SELECT status, block_reason FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2', [A.userId, purge.purgeId])).rows.map((r) => `${r.status}:${r.block_reason}`),
    ['BLOCKED:SHARED_OBJECT', 'BLOCKED:SHARED_OBJECT'], 'the messages a live order reads are never deleted');
  assert.equal(s.m.server.messages().length, msgs);
  // …y cierra su tienda (sus filas de vendedor y de precios desaparecen, como al borrar la cuenta): los pedidos no cuelgan de él.
  await pool.query('DELETE FROM store_listings WHERE owner_user_id = $1', [A.userId]);
  await pool.query('DELETE FROM store_sellers WHERE user_id = $1', [A.userId]);
  const fks = (await pool.query(`SELECT conrelid::regclass::text AS t, confrelid::regclass::text AS r FROM pg_constraint
    WHERE contype = 'f' AND conrelid::regclass::text LIKE 'store_order%' AND confrelid::regclass::text NOT LIKE 'store_order%'`)).rows;
  assert.deepEqual(fks, [], 'no order table hangs from the seller, a user or a library');
  assert.deepEqual([await plays(B.userId, copy.beatId, 'MASTER'), await plays(B.userId, copy.beatId, 'FILES:0')], [true, true], 'the buyer keeps the copy');
  assert.deepEqual(await accessOf(s, s.tokenOf(guest), ['MASTER', 'FILES:0']), ['MASTER:yes', 'FILES:0:no'], 'the guest keeps the link');
  assert.equal((await s.store.license({ userId: B.userId, orderId: order.orderId })).sha256, (await orderRow(order.orderId)).terms_sha256);
  await rejects(s.store.license({ userId: C.userId, orderId: order.orderId }), 'NOT_FOUND');
});

test('stems opcionales: Unlimited y Exclusive se venden sin ellos; oferta, contrato, pedido y entrega dicen los mismos archivos, también si cambian con la hoja abierta', async () => {
  const s = shop();
  const A = await s.seller();
  const tiers = { PREMIUM: null, TRACKOUT: null, UNLIMITED: null, EXCLUSIVE: null };
  const offerOf = async (beatId) => (await s.store.offer({ handle: A.handle, beatId, limitKey: 'o' })).licenses.map((l) => [l.tier, l.files.join()]);
  const without = await s.forSale(A, 'No stems', tiers);
  assert.deepEqual(await offerOf(without), [['PREMIUM', 'MP3,WAV'], ['UNLIMITED', 'MP3,WAV'], ['EXCLUSIVE', 'MP3,WAV']]);
  const preview = await s.store.termsPreview({ handle: A.handle, beatId: without, tier: 'UNLIMITED', limitKey: 'o' });
  assert.match(preview.text, /\*\*Files\*\* \| MP3, WAV \|/);
  const order = await s.buy(A, without, 'UNLIMITED', 19900);
  await s.pay(order);
  const [row, opened] = [await orderRow(order.orderId), await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })];
  assert.match(row.terms_text, /\*\*Files\*\* \| MP3, WAV \|/);
  assert.deepEqual([row.status, row.files, JSON.parse(row.license_json).files, opened.order.license.files, slotsOf(opened)], ['PAID', ['MP3', 'WAV'], ['MP3', 'WAV'], ['MP3', 'WAV'], ['FILES:0', 'MASTER']]);

  // Con stems van incluidos. Si el vendedor los quita con la hoja abierta, nadie paga por lo que ya no hay: se dice y se vuelve a aceptar.
  const beat = await s.forSale(A, 'With stems', tiers, { stems: true });
  assert.deepEqual(await offerOf(beat), [['PREMIUM', 'MP3,WAV'], ['TRACKOUT', 'MP3,WAV,STEMS'], ['UNLIMITED', 'MP3,WAV,STEMS'], ['EXCLUSIVE', 'MP3,WAV,STEMS']]);
  const seen = ['MP3', 'WAV', 'STEMS'];
  const bought = await s.buy(A, beat, 'UNLIMITED', 19900, { files: seen });
  await s.pay(bought);
  const paying = await s.buy(A, beat, 'UNLIMITED', 19900, { files: seen }); // en la página de pago cuando desaparecen
  await pool.query("DELETE FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'FILES:1'", [A.userId, beat]);
  assert.deepEqual(await offerOf(beat), [['PREMIUM', 'MP3,WAV'], ['UNLIMITED', 'MP3,WAV'], ['EXCLUSIVE', 'MP3,WAV']]);
  const orders = (await one('SELECT count(*)::int AS n FROM store_orders')).n;
  await rejects(s.buy(A, beat, 'UNLIMITED', 19900, { files: seen }), 'FILES_CHANGED', (e) => assert.deepEqual(e.detail.files, ['MP3', 'WAV']) ?? true);
  await rejects(s.buy(A, beat, 'TRACKOUT', 9900, { files: seen }), 'NOT_FOR_SALE');
  assert.equal((await one('SELECT count(*)::int AS n FROM store_orders')).n, orders, 'a refusal leaves nothing behind');
  assert.deepEqual((await orderRow((await s.buy(A, beat, 'UNLIMITED', 19900, { files: ['WAV', 'MP3'] })).orderId)).files, ['MP3', 'WAV']);
  // Lo ya comprado no cambia; quien pagó por unos stems que ya no se pueden entregar recibe su dinero.
  assert.deepEqual([(await orderRow(bought.orderId)).files, slotsOf(await s.delivery.open({ token: s.tokenOf(bought), originKey: 'o' }))], [seen, ['FILES:0', 'FILES:1', 'MASTER']]);
  await s.pay(paying);
  for (let i = 0; i < 4; i++) await s.retryNow();
  const undelivered = await orderRow(paying.orderId);
  assert.deepEqual([undelivered.status, undelivered.refund_state, undelivered.delivered_at], ['REVOKED', 'DONE', null]);
});

test('samples sin limpiar: se declaran al vender, el comprador los ve y los acepta, el contrato lo dice y el pedido los congela', async () => {
  const s = shop();
  const A = await s.seller();
  const beat = await s.forSale(A, 'Flip', { BASIC: null, EXCLUSIVE: null });
  const other = await s.forSale(A, 'Clean', { BASIC: null });
  const put = (beatId, samples, tiers = { BASIC: {}, EXCLUSIVE: {} }) => s.store.putListing({ ...hdrOf(A), beatId, tiers, ...(samples !== undefined && { samples }) }).then((r) => r.listing.samples);
  const offer = (beatId) => s.store.offer({ handle: A.handle, beatId, limitKey: 'o' });
  assert.deepEqual([(await offer(beat)).samples, (await s.store.getListing({ userId: A.userId, beatId: beat })).listing.samples], [false, false], 'nothing declared');

  // Declarar; sin mandar el dato, se queda como estaba, también al quitarlo de la venta; apagarlo lo borra.
  assert.deepEqual([await put(beat, true), await put(beat, undefined), await put(beat, false), await put(beat, true), await put(beat, true), await put(beat, undefined, {})], [true, true, false, true, true, true]);
  for (const bad of [null, 'yes', 1, {}]) await rejects(put(beat, bad), 'INPUT_INVALID', (e) => e.detail.reason === 'SAMPLES');
  await put(beat, undefined);

  const seen = await offer(beat);
  assert.deepEqual([seen.samples, seen.licenses.map((l) => l.highlights[0]), (await offer(other)).samples], [true, ['Contains uncleared samples.', 'Contains uncleared samples.'], false]);
  assert.match((await s.store.termsPreview({ handle: A.handle, beatId: beat, tier: 'BASIC', limitKey: 'o' })).text, /Contains uncleared samples/);

  // Quien tenía la hoja abierta sin el aviso no paga sin verlo.
  const orders = async () => (await one('SELECT count(*)::int AS n FROM store_orders')).n;
  const before = await orders();
  for (const samples of [false, undefined, 'yes']) await rejects(s.buy(A, beat, 'BASIC', 2900, { samples }), 'SAMPLES_CHANGED', (e) => e.detail.samples === true);
  await rejects(s.buy(A, other, 'BASIC', 2900, { samples: true }), 'SAMPLES_CHANGED', (e) => e.detail.samples === false);
  assert.equal(await orders(), before, 'a refusal leaves nothing behind');

  const order = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(order);
  const frozen = await orderRow(order.orderId);
  assert.match(frozen.terms_text, /gives no rights in the samples/);
  // Cambiarla después no toca lo ya comprado.
  await put(beat, false);
  const opened = (await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })).order;
  assert.deepEqual([opened.license.samples, opened.terms.text, opened.license.highlights[0]], [true, frozen.terms_text, 'Contains uncleared samples.']);
  const clean = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(clean);
  assert.deepEqual([(await s.delivery.open({ token: s.tokenOf(clean), originKey: 'o' })).order.license.samples, /uncleared samples/.test((await orderRow(clean.orderId)).terms_text)], [false, false]);
});

test('paso a la v2: quien firmó la v1 no vende hasta aceptar, sin volver a Stripe; lo que se estaba pagando y los pedidos v1 siguen como estaban', async () => {
  const s = shop();
  const A = await s.seller();
  const beat = await s.forSale(A, 'Old terms', { BASIC: null });
  const [done, paying] = [await s.buy(A, beat, 'BASIC', 2900), await s.buy(A, beat, 'BASIC', 2900)];
  await s.pay(done);
  // Un pedido tal como lo dejó la v1: su texto y su resumen, sin samples.
  await pool.query('ALTER TABLE store_orders DISABLE TRIGGER USER');
  await pool.query(`UPDATE store_orders SET terms_version = 'v1', terms_text = '# v1 contract', license_json = ((license_json::jsonb) - 'samples')::text WHERE order_id = $1`, [done.orderId]);
  await pool.query('ALTER TABLE store_orders ENABLE TRIGGER USER');
  await pool.query("UPDATE store_sellers SET terms_version = 'v1' WHERE user_id = $1", [A.userId]);

  const state = async () => (await s.store.sellerStatus({ userId: A.userId })).seller.state;
  assert.deepEqual([await state(), (await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses, (await s.store.prices({ handle: A.handle, beatIds: [beat], limitKey: 'o' })).prices], ['SIGNATURE_REQUIRED', [], {}]);
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOR_SALE');
  await s.pay(paying);
  assert.equal((await orderRow(paying.orderId)).status, 'PAID', 'who was already paying gets the beat');
  const old = (await s.delivery.open({ token: s.tokenOf(done), originKey: 'o' })).order;
  assert.deepEqual([old.terms.version, old.terms.text, old.license.samples, old.files.length > 0], ['v1', '# v1 contract', false, true]);

  // Aceptar es un paso: sin enlace de Stripe, y sus precios siguen ahí.
  assert.deepEqual(await s.store.startOnboarding({ userId: A.userId, legalName: 'Ana Seller', accept: true, termsVersion: 'v3' }), { url: null });
  assert.deepEqual([await state(), (await s.store.prices({ handle: A.handle, beatIds: [beat], limitKey: 'o' })).prices[beat].fromMinor], ['READY', 2900]);
  assert.ok((await s.buy(A, beat, 'BASIC', 2900)).orderId);
});

test('exclusiva: dos compradores a la vez → una sola reserva; quien paga segundo tras caducar la reserva recibe su dinero de vuelta', async () => {
  const s = shop();
  const A = await s.seller();
  const beat = await s.forSale(A, 'Only one', { BASIC: null, EXCLUSIVE: 60000 }, { stems: true });
  assert.deepEqual((await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses.map((l) => l.tier), ['BASIC', 'EXCLUSIVE']);

  const basicBefore = await s.buy(A, beat, 'BASIC', 2900, { legalName: 'Slow Payer' }); // empezó a pagar una Basic antes de venderse la exclusiva
  const race = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => s.buy(A, beat, 'EXCLUSIVE', 60000, { legalName: `Buyer ${i}` })));
  const won = race.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.equal(won.length, 1, 'one reservation');
  for (const r of race.filter((x) => x.status === 'rejected')) assert.equal(r.reason.code, 'EXCLUSIVE_UNAVAILABLE');
  assert.deepEqual([s.stripe.sessions.length - 1, (await one("SELECT count(*)::int AS n FROM store_orders WHERE tier = 'EXCLUSIVE'")).n], [1, 1], 'the losers leave no order and no payment page');

  // La reserva caduca sin pago; otro comprador llega; después pagan LOS DOS: la exclusiva es del primero que paga y al otro se le devuelve.
  await pool.query("UPDATE store_exclusive_holds SET expires_at = now() - interval '1 minute' WHERE order_id = $1", [won[0].orderId]);
  const second = await s.buy(A, beat, 'EXCLUSIVE', 60000, { legalName: 'Late Buyer' });
  await rejects(s.buy(A, beat, 'EXCLUSIVE', 60000), 'EXCLUSIVE_UNAVAILABLE');
  const [p1, p2] = await Promise.all([s.pay(won[0]), s.pay(second)]);
  assert.ok(p1 && p2);
  await s.retryNow();
  const rows = (await pool.query("SELECT order_id::text AS id, status, refund_state, delivered_at FROM store_orders WHERE tier = 'EXCLUSIVE' ORDER BY created_at")).rows;
  assert.deepEqual(rows.map((r) => r.status).sort(), ['PAID', 'REVOKED'], 'one sale');
  const loser = rows.find((r) => r.status === 'REVOKED'); const winner = rows.find((r) => r.status === 'PAID');
  assert.deepEqual([loser.refund_state, loser.delivered_at, winner.delivered_at !== null], ['DONE', null, true]);
  assert.deepEqual(s.stripe.refunds.map((r) => [r.orderId, r.account]), [[loser.id, A.account]]);
  // La Basic que se paga con la exclusiva ya vendida: no se entrega y se devuelve, como la segunda exclusiva.
  await s.pay(basicBefore);
  const slow = await orderRow(basicBefore.orderId);
  assert.deepEqual([slow.status, slow.refund_state, slow.delivered_at, s.stripe.refunds.at(-1).orderId], ['REVOKED', 'DONE', null, basicBefore.orderId]);
  assert.equal((await one("SELECT count(*)::int AS n FROM store_order_events WHERE order_id = $1 AND kind = 'EXCLUSIVE_ALREADY_SOLD'", [basicBefore.orderId])).n, 1);
  await rejects(s.delivery.access({ token: s.tokenOf(basicBefore), slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  assert.deepEqual(await one('SELECT order_id::text AS id, expires_at FROM store_exclusive_holds WHERE seller_user_id = $1 AND beat_id = $2', [A.userId, beat]), { id: winner.id, expires_at: null });

  // Vendida: el beat ya no ofrece ninguna licencia.
  const offer = await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' });
  assert.deepEqual([offer.soldExclusive, offer.licenses], [true, []]);
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'SOLD_EXCLUSIVE');
  assert.deepEqual((await s.store.prices({ handle: A.handle, beatIds: [beat], limitKey: 'o' })).prices, { [beat]: { fromMinor: null, soldExclusive: true } });
  const files = slotsOf(await s.delivery.open({ token: s.tokenOf(won.concat(second).find((o) => o.orderId === winner.id)), originKey: 'o' }));
  assert.deepEqual(files, ['FILES:0', 'FILES:1', 'MASTER']);
});

test('eventos en desorden, disputa y reembolso: el acceso se pausa o se retira; un pedido cerrado no se reabre', async () => {
  const s = shop();
  const A = await s.seller(); const B = await nativeLibrary(pool);
  const beat = await s.forSale(A, 'Trouble', { PREMIUM: null });
  const order = await s.buy(A, beat, 'PREMIUM', 4900, { buyerUserId: B.userId });
  const token = s.tokenOf(order);
  const [paid, opts] = s.paidEvent(order);
  const charge = { id: 'ch_1', payment_intent: paid.payment_intent, metadata: {} };
  const t0 = Math.floor(Date.now() / 1000);

  // La disputa llega ANTES que el «pagado» de ese cargo: espera su turno y se aplica después.
  const early = await s.send('charge.dispute.created', { id: 'dp_1', payment_intent: paid.payment_intent, reason: 'fraudulent' }, { ...opts, created: t0 + 10 });
  assert.deepEqual(early.results.map((r) => [r.outcome, r.code]), [['RETRY', 'PAYMENT_UNKNOWN']]);
  await s.send('checkout.session.completed', paid, opts);
  const copy = await s.delivery.claim({ ...hdrOf(B), token });
  assert.deepEqual((await s.retryNow()).map((r) => r.outcome), ['PROCESSED']);
  assert.equal((await orderRow(order.orderId)).status, 'DISPUTED');
  // Disputa abierta: el enlace y el claim se pausan.
  await rejects(s.delivery.access({ token, slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  assert.deepEqual(slotsOf(await s.delivery.open({ token, originKey: 'o' })), []);
  // Ganada: vuelve a servir. Una disputa VIEJA que llega tarde no la vuelve a pausar.
  await s.send('charge.dispute.closed', { id: 'dp_1', payment_intent: paid.payment_intent, status: 'won' }, { ...opts, created: t0 + 20 });
  assert.equal((await orderRow(order.orderId)).status, 'PAID');
  assert.deepEqual((await s.send('charge.dispute.created', { id: 'dp_1', payment_intent: paid.payment_intent }, { ...opts, created: t0 + 5 })).results.map((r) => r.outcome), ['IGNORED']);
  assert.deepEqual(await accessOf(s, token, ['MASTER', 'FILES:0']), ['MASTER:yes', 'FILES:0:yes']);

  // Devolución parcial: la licencia sigue. De otra cuenta conectada: no es de este pedido.
  assert.deepEqual((await s.send('charge.refunded', { ...charge, refunded: false }, opts)).results.map((r) => r.outcome), ['IGNORED']);
  const other = await s.seller('Other Seller');
  assert.deepEqual((await s.send('charge.refunded', { ...charge, refunded: true }, { account: other.account })).results.map((r) => r.outcome), ['IGNORED']);
  assert.equal((await orderRow(order.orderId)).status, 'PAID');
  // El vendedor crea EN SU CUENTA otro cargo con el id de este pedido en los metadatos y lo devuelve (o se lo disputan): no es el pago del
  // pedido, así que la compra sigue en pie.
  const forged = { id: 'ch_forged', payment_intent: 'pi_forged_by_seller', metadata: { beatgaler_order_id: order.orderId } };
  assert.deepEqual((await s.send('charge.refunded', { ...forged, refunded: true }, opts)).results.map((r) => r.outcome), ['IGNORED']);
  const waiting = await s.send('charge.dispute.closed', { id: 'dp_f', ...forged, status: 'lost' }, opts);
  assert.deepEqual(waiting.results.map((r) => [r.outcome, r.code]), [['RETRY', 'PAYMENT_UNKNOWN']]);
  // Agotados los intentos rápidos, un aviso que espera a su pago se sigue probando cada hora durante 4 días; después queda para el operador.
  const again = async () => (await s.retryNow()).filter((r) => r.eventId === waiting.id).map((r) => r.outcome);
  await pool.query('UPDATE store_webhook_events SET attempts = 30 WHERE event_id = $1', [waiting.id]);
  assert.deepEqual(await again(), ['RETRY']);
  assert.equal((await one("SELECT state = 'RECEIVED' AND next_attempt_at > now() + interval '50 minutes' AS hourly FROM store_webhook_events WHERE event_id = $1", [waiting.id])).hourly, true);
  await pool.query("UPDATE store_webhook_events SET received_at = now() - interval '5 days' WHERE event_id = $1", [waiting.id]);
  assert.deepEqual(await again(), ['FAILED']);
  assert.equal((await orderRow(order.orderId)).status, 'PAID');
  assert.deepEqual(await accessOf(s, token, ['MASTER', 'FILES:0']), ['MASTER:yes', 'FILES:0:yes']);
  // Un aviso del otro modo de Stripe (de prueba, con la clave real) se anota y no hace nada, aunque la firma valga.
  const live = createStoreWebhooks({ store: s.store, delivery: s.delivery, sources: { STRIPE: createStripeNotices({ store: s.store, delivery: s.delivery, secret: SECRET, livemode: true }) } });
  const testBody = Buffer.from(JSON.stringify({ id: 'evt_testmode_1', type: 'charge.refunded', livemode: false, account: opts.account, data: { object: { ...charge, refunded: true } } }));
  assert.equal((await live.receive('STRIPE', { rawBody: testBody, headers: { 'stripe-signature': signPayload({ rawBody: testBody, secret: SECRET }) } })).handled, false);
  assert.deepEqual([(await one("SELECT state FROM store_webhook_events WHERE event_id = 'evt_testmode_1'")).state, (await orderRow(order.orderId)).status], ['IGNORED', 'PAID']);
  // De un aviso se guarda solo lo que la tienda lee: ni el correo, ni el nombre, ni la calle del comprador.
  await s.send('checkout.session.completed', { ...paid, customer_email: 'bo@buyer.invalid', customer_details: { email: 'bo@buyer.invalid', name: 'Bo Buyer', address: { country: 'US', state: 'CA', line1: '1 Secret St', postal_code: '94103' } } }, { ...opts, id: 'evt_private_1' });
  assert.equal((await one("SELECT payload::text AS p FROM store_webhook_events WHERE event_id = 'evt_private_1'")).p.match(/buyer\.invalid|Bo Buyer|Secret St|94103/), null);
  // Devolución total: pedido cerrado, enlace sin archivos, retenciones liberadas; la copia pierde el WAV y conserva el MP3.
  assert.deepEqual((await s.send('charge.refunded', { ...charge, refunded: true }, opts)).results.map((r) => r.outcome), ['PROCESSED']);
  assert.equal((await orderRow(order.orderId)).status, 'REFUNDED');
  await rejects(s.delivery.access({ token, slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  assert.deepEqual((await pool.query('SELECT DISTINCT state, wrapped_key IS NULL AS gone FROM catalog_key_holds WHERE holder_user_id = $1', [`order:${order.orderId}`])).rows, [{ state: 'RELEASED', gone: true }]);
  assert.deepEqual((await pool.query('SELECT slot_key FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2', [B.userId, copy.beatId])).rows.map((r) => r.slot_key), ['MASTER']);
  assert.ok(await s.m.media.issueAccess({ userId: B.userId, fileId: await currentFile(pool, B.userId, copy.beatId, 'MASTER') }));
  // Un «pagado» que llega tarde, o repetir la devolución, no reabre nada. La base tampoco lo permite.
  assert.deepEqual((await s.send('checkout.session.completed', paid, opts)).results.map((r) => r.outcome), ['IGNORED']);
  assert.deepEqual((await s.send('charge.refunded', { ...charge, refunded: true }, opts)).results.map((r) => r.outcome), ['PROCESSED']);
  assert.equal((await orderRow(order.orderId)).status, 'REFUNDED');
  await assert.rejects(pool.query("UPDATE store_orders SET status = 'PAID' WHERE order_id = $1", [order.orderId]));
  await assert.rejects(pool.query('UPDATE store_orders SET amount_minor = 1 WHERE order_id = $1', [order.orderId]));
  await assert.rejects(pool.query('DELETE FROM store_orders WHERE order_id = $1', [order.orderId]));

  // Disputa perdida → retirado. Sesión caducada → pedido cerrado; si aun así llega pagado, se devuelve el dinero y no se entrega.
  const lost = await s.buy(A, beat, 'PREMIUM', 4900);
  await s.pay(lost);
  const lostPi = s.paidEvent(lost)[0].payment_intent;
  await s.send('charge.dispute.closed', { id: 'dp_2', payment_intent: lostPi, status: 'lost' }, opts);
  assert.equal((await orderRow(lost.orderId)).status, 'REVOKED');
  await rejects(s.delivery.access({ token: s.tokenOf(lost), slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  const stale = await s.buy(A, beat, 'PREMIUM', 4900);
  // Solo su página de pago, en la cuenta de su vendedor, caduca un pedido.
  assert.deepEqual((await s.send('checkout.session.expired', { id: s.stripe.sessions.at(-1).id, metadata: { beatgaler_order_id: stale.orderId } }, { account: other.account })).results.map((r) => r.outcome), ['IGNORED']);
  assert.deepEqual((await s.send('checkout.session.expired', { id: 'cs_test_another', metadata: { beatgaler_order_id: stale.orderId } }, opts)).results.map((r) => r.outcome), ['IGNORED']);
  assert.equal((await orderRow(stale.orderId)).status, 'PENDING');
  await s.send('checkout.session.expired', { id: s.stripe.sessions.at(-1).id, metadata: { beatgaler_order_id: stale.orderId } }, opts);
  assert.equal((await orderRow(stale.orderId)).status, 'EXPIRED');
  await s.pay(stale);
  const after = await orderRow(stale.orderId);
  assert.deepEqual([after.status, after.refund_state, after.delivered_at], ['EXPIRED', 'DONE', null]);
  assert.deepEqual(s.stripe.refunds.map((r) => r.orderId), [stale.orderId]);
  // Un tipo de evento que la tienda no usa se anota sin su contenido.
  await s.send('customer.created', { id: 'cus_1', email: 'someone@else.invalid' }, opts);
  assert.deepEqual(await one("SELECT state, payload::text AS payload FROM store_webhook_events WHERE event_type = 'customer.created'"), { state: 'IGNORED', payload: '{}' });
  // Un pedido sin pagar lo cierra el aviso de Stripe; por si no llega, caduca solo a los 4 días (más de lo que Stripe reintenta un aviso,
  // para no convertir un «pagado» tardío en devolución). La página de pago que falla no deja pedido abierto.
  const idle = await s.buy(A, beat, 'PREMIUM', 4900);
  await pool.query("ALTER TABLE store_orders DISABLE TRIGGER USER; UPDATE store_orders SET created_at = now() - interval '3 days' WHERE order_id = '" + idle.orderId + "'; ALTER TABLE store_orders ENABLE TRIGGER USER");
  assert.equal(await s.store.sweep(), 0);
  await pool.query("ALTER TABLE store_orders DISABLE TRIGGER USER; UPDATE store_orders SET created_at = now() - interval '5 days' WHERE order_id = '" + idle.orderId + "'; ALTER TABLE store_orders ENABLE TRIGGER USER");
  assert.equal(await s.store.sweep(), 1);
  assert.equal((await orderRow(idle.orderId)).status, 'EXPIRED');
  s.stripe.failNext = new (require('../store/stripe').StripeError)('account_invalid', { status: 400 });
  await rejects(s.buy(A, beat, 'PREMIUM', 4900), 'PAYMENT_PROVIDER_UNAVAILABLE');
  assert.equal((await one("SELECT count(*)::int AS n FROM store_orders WHERE status = 'PENDING' AND seller_user_id = $1", [A.userId])).n, 0);

  // Cobrado y sin poder entregar: el vendedor manda el beat a la papelera mientras el comprador paga. Tras unos intentos la venta se anula
  // y el dinero vuelve solo; queda en el historial del pedido.
  const goneBeat = await s.forSale(A, 'Gone', { BASIC: null });
  const gone = await s.buy(A, goneBeat, 'BASIC', 2900);
  const gv = (await one('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [A.userId, goneBeat])).v;
  await s.m.cmd.trashBeats({ ...hdrOf(A), idempotencyKey: key(), items: [{ beatId: goneBeat, expectedVersion: gv }] });
  const refundsBefore = s.stripe.refunds.length;
  const goneEvent = await s.pay(gone);
  const tries = goneEvent.results.map((r) => r.outcome);
  for (let i = 0; i < 3; i++) tries.push(...(await s.retryNow()).filter((r) => r.eventId === goneEvent.id).map((r) => r.outcome));
  assert.deepEqual(tries, ['RETRY', 'RETRY', 'RETRY', 'PROCESSED']);
  const goneRow = await orderRow(gone.orderId);
  assert.deepEqual([goneRow.status, goneRow.refund_state, goneRow.delivered_at, s.stripe.refunds.slice(refundsBefore).map((r) => r.orderId)], ['REVOKED', 'DONE', null, [gone.orderId]]);
  assert.deepEqual((await pool.query('SELECT kind FROM store_order_events WHERE order_id = $1 ORDER BY event_seq', [gone.orderId])).rows.map((r) => r.kind), ['CHECKOUT_STARTED', 'PAID', 'DELIVERY_FAILED', 'AUTO_REFUNDED']);
  assert.deepEqual([(await s.delivery.open({ token: s.tokenOf(gone), originKey: 'o' })).order.available, s.mails.some((m) => m.token.endsWith(gone.orderPath))], [false, false]);
});

test('aislamiento entre vendedores y quién puede vender: lo ajeno no existe; sin cuenta lista, beat privado o tienda desconectada no se vende', async () => {
  const s = shop();
  const A = await s.seller('Ana Seller'); const Z = await s.seller('Zed Seller');
  const beat = await s.forSale(A, 'Mine', { BASIC: null });
  const zBeat = await s.forSale(Z, 'Zed beat', { BASIC: 3500 });
  // Z no ve ni toca los precios de A; pedir el beat de A con el perfil de Z no existe.
  await rejects(s.store.getListing({ userId: Z.userId, beatId: beat }), 'NOT_FOUND');
  await rejects(s.store.putListing({ ...hdrOf(Z), beatId: beat, tiers: { BASIC: { priceMinor: 100 } } }), 'NOT_FOUND');
  await rejects(s.store.offer({ handle: Z.handle, beatId: beat, limitKey: 'o' }), 'NOT_FOUND');
  await rejects(s.buy(Z, beat, 'BASIC', 2900), 'NOT_FOUND');
  assert.equal((await s.store.getListing({ userId: A.userId, beatId: beat })).listing.tiers[0].priceMinor, 2900);
  const order = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(order);
  assert.deepEqual([(await s.store.sales({ userId: Z.userId })).sales, (await s.store.myListings({ userId: Z.userId })).listings.map((l) => l.beatId)], [[], [zBeat]]);
  await rejects(s.store.license({ userId: Z.userId, orderId: order.orderId }), 'NOT_FOUND');
  // El cobro va a la cuenta del vendedor del beat, nunca a otra.
  assert.equal(s.stripe.sessions.at(-1).account, A.account);
  // Una copia guardada no se revende; un precio fuera de rango o una licencia inventada no entran.
  const B = await nativeLibrary(pool);
  const saved = await s.m.copies.saveCopy({ ...hdrOf(B), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: (await linkFor(s.m, A, beat)).doorToken });
  const B2 = { ...B, ...(await one('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [B.userId])) };
  await rejects(s.store.putListing({ ...hdrOf(B2), beatId: saved.beatId, tiers: { BASIC: {} } }), 'NOT_FOUND');
  await rejects(s.store.putListing({ ...hdrOf(A), beatId: beat, tiers: { BASIC: { priceMinor: 99 } } }), 'INPUT_INVALID');
  await rejects(s.store.putListing({ ...hdrOf(A), beatId: beat, tiers: { GOLD: {} } }), 'INPUT_INVALID');
  // Sin perfil público no se abre tienda.
  await rejects(s.store.startOnboarding({ userId: B.userId, country: 'US', legalName: 'No Profile', accept: true, termsVersion: 'v3' }), 'PROFILE_REQUIRED');

  // Privado → deja de ofrecerse (los precios se conservan) y no se puede poner a la venta; público otra vez → vuelve.
  await sharing(pool, A, beat, 'PRIVATE');
  await rejects(s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' }), 'NOT_FOUND');
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOUND');
  await rejects(s.store.putListing({ ...hdrOf(A), beatId: beat, tiers: { BASIC: {} } }), 'BEAT_NOT_PUBLIC');
  await sharing(pool, A, beat, 'PUBLIC');
  assert.equal((await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses.length, 1);
  // Stripe dice que la cuenta ya no puede cobrar, o el productor desconecta BeatGaler: nada se ofrece ni se cobra.
  // El aviso solo dice qué cuenta cambió (llega en formato v1, con sus propios campos): el estado se lee de Stripe.
  s.stripe.fake.set(A.account, 'pending');
  await s.send('account.updated', { id: A.account, object: 'account', charges_enabled: true }, { account: A.account });
  assert.deepEqual([(await s.store.sellerStatus({ userId: A.userId })).seller.state, (await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses], ['RESTRICTED', []]);
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOR_SALE');
  s.stripe.fake.set(A.account, 'restricted');
  await s.send('account.updated', { id: A.account, object: 'account' }, { account: A.account });
  assert.equal((await s.store.sellerStatus({ userId: A.userId })).seller.state, 'ONBOARDING');
  s.stripe.fake.set(A.account, 'active');
  await s.send('account.updated', { id: A.account, object: 'account' }, { account: A.account });
  assert.equal((await s.store.sellerStatus({ userId: A.userId })).seller.state, 'READY');
  assert.deepEqual((await s.send('account.updated', { id: 'acct_1Unknown', object: 'account' }, { account: 'acct_1Unknown' })).results.map((r) => r.outcome), ['IGNORED']);
  await s.send('account.application.deauthorized', { id: 'ca_1' }, { account: A.account });
  assert.equal((await s.store.sellerStatus({ userId: A.userId })).seller.state, 'DISCONNECTED');
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOR_SALE');
  assert.equal((await s.store.offer({ handle: Z.handle, beatId: zBeat, limitKey: 'o' })).licenses.length, 1, 'the other seller is untouched');
  // Vuelve a conectar: en cuanto Stripe dice que cobra, deja de estar desconectado.
  assert.equal((await s.store.refreshSeller({ userId: A.userId })).seller.state, 'READY');
  assert.ok((await s.buy(A, beat, 'BASIC', 2900)).orderId);
  // Desconecta otra vez y Stripe ya no deja ver aquella cuenta: «Connect again» le abre una nueva en vez de fallar.
  await s.send('account.application.deauthorized', { id: 'ca_2' }, { account: A.account });
  s.stripe.fake.revoke(A.account);
  const relink = await s.store.startOnboarding({ userId: A.userId, legalName: 'Ana Seller', accept: true, termsVersion: 'v3' });
  const fresh = (await one('SELECT provider_account_id FROM store_sellers WHERE user_id = $1', [A.userId])).provider_account_id;
  assert.ok(relink.url.includes(fresh) && fresh !== A.account);
  assert.equal((await s.store.refreshSeller({ userId: A.userId })).seller.state, 'READY');
  const viaNew = await s.buy(A, beat, 'BASIC', 2900);
  assert.equal(s.stripe.sessions.find((x) => x.orderId === viaNew.orderId).account, fresh);
});

test('lo que ya existía no cambia: un enlace y una copia guardada dan los mismos archivos antes y después de vender; nadie abre a mano una puerta PURCHASE', async () => {
  const s = shop();
  const A = await s.seller(); const V = await nativeLibrary(pool);
  const beat = await seedBeat(s.m, A, 'Same', { stems: true });
  await sharing(pool, A, beat, 'PUBLIC');
  const doors = buildDoors({ enabled: true, pool, authority: s.m.a, fileKeys: s.m.fileKeys, keyring: testKeyring(), resolveAccess: async () => catalogLimits(null) });
  const link = await linkFor(s.m, A, beat);
  const ASKED = ['MASTER', 'ARTWORK', 'FILES:0', 'FILES:1', 'PROJECT'];
  const visitor = async () => (await doors.sharedMedia.issueSharedAccessMany({ ownerId: A.userId, doorToken: link.doorToken, items: ASKED.map((slotKey) => ({ beatId: beat, slotKey })) })).map((i) => `${i.slotKey}:${i.access ? 'yes' : 'no'}`);
  const before = await visitor();

  await s.store.putListing({ ...hdrOf(A), beatId: beat, tiers: { BASIC: {}, TRACKOUT: {}, EXCLUSIVE: {} } });
  const order = await s.buy(A, beat, 'TRACKOUT', 9900);
  await s.pay(order);
  assert.deepEqual(slotsOf(await s.delivery.open({ token: s.tokenOf(order), originKey: 'o' })), ['FILES:0', 'FILES:1', 'MASTER']);
  assert.deepEqual(await visitor(), before, 'a visitor of the link gets what it got before the beat was for sale');
  const saved = await s.m.copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat, doorToken: link.doorToken });
  assert.deepEqual((await pool.query('SELECT slot_key FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 ORDER BY 1', [V.userId, saved.beatId])).rows.map((r) => r.slot_key), ['MASTER'], 'a saved copy is still the MP3');
  assert.equal((await one('SELECT purchase_order_id FROM catalog_beat_copies WHERE user_id = $1 AND beat_id = $2', [V.userId, saved.beatId])).purchase_order_id, null);
  // Ninguna puerta nueva: la venta no abre nada en la biblioteca del vendedor.
  assert.equal((await one("SELECT count(*)::int AS n FROM access_doors WHERE owner_user_id = $1 AND kind = 'PURCHASE'", [A.userId])).n, 0);
  for (const mode of ['OPEN', 'RESTRICTED']) await rejects(s.m.doorStore.createDoor({ ...hdrOf(A), idempotencyKey: key(), kind: 'PURCHASE', mode, beatIds: [beat], memberUserIds: mode === 'OPEN' ? [] : [V.userId] }), 'INPUT_INVALID', (e) => e.detail.reason === 'KIND_MANAGED');

  // Quien ya tenía la copia guardada y luego compra: la MISMA copia recibe lo que le faltaba, sin duplicar el beat.
  const V2 = { ...V, ...(await one('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [V.userId])) };
  const mine = await s.buy(A, beat, 'PREMIUM', 4900, { buyerUserId: V.userId }).catch((e) => e);
  assert.equal(mine.code, 'NOT_FOR_SALE'); // Premium no estaba a la venta
  const upgrade = await s.buy(A, beat, 'TRACKOUT', 9900, { buyerUserId: V.userId });
  await s.pay(upgrade);
  const claimed = await s.delivery.claim({ ...hdrOf(V2), token: s.tokenOf(upgrade) });
  assert.deepEqual([claimed.beatId, claimed.slots.sort()], [saved.beatId, ['FILES:0', 'FILES:1']]);
  assert.equal((await one('SELECT count(*)::int AS n FROM catalog_beats WHERE user_id = $1', [V.userId])).n, 1);
});

test('legal: países abiertos (vacío = cerrado), firma del productor, plazo y licencias anteriores de la exclusiva, retirada por derechos y borrado de la cuenta del vendedor', async () => {
  const s = shop();
  // La firma del productor: sin aceptar o con otra versión no hay tienda; queda la versión, la huella, la fecha, la IP y el navegador.
  const N = await nativeLibrary(pool);
  await createLibraryTx({ pool, authority: s.m.a, variant: 'test' }).mutate(N.userId, { era: N.era, epoch: N.epoch }, ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
  await rejects(s.store.startOnboarding({ userId: N.userId, country: 'MX', legalName: 'New Seller', termsVersion: 'v3' }), 'INPUT_INVALID', (e) => e.detail.reason === 'ACCEPT_REQUIRED');
  await rejects(s.store.startOnboarding({ userId: N.userId, country: 'MX', legalName: 'New Seller', accept: true, termsVersion: 'v1' }), 'TERMS_CHANGED');
  await rejects(s.store.startOnboarding({ userId: N.userId, country: 'FR', legalName: 'New Seller', accept: true, termsVersion: 'v3' }), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([s.stripe.accounts.length, (await one('SELECT count(*)::int AS n FROM store_sellers WHERE user_id = $1', [N.userId])).n], [0, 0]);
  // Un país de nuestra lista en el que Stripe no abre cuentas: el mismo aviso, dicho por Stripe, y no queda vendedor a medias.
  // (VE: Stripe no crea la cuenta; AR: la crea pero no la dejará cobrar.)
  const wide = shop({ sellers: 'MX,VE,AR' });
  for (const country of ['VE', 'AR']) {
    await rejects(wide.store.startOnboarding({ userId: N.userId, country, legalName: 'New Seller', accept: true, termsVersion: 'v3' }), 'COUNTRY_NOT_AVAILABLE', (e) => e.status === 409 && e.detail.role === 'SELLER' && e.detail.provider === true);
  }
  assert.equal((await one('SELECT count(*)::int AS n FROM store_sellers WHERE user_id = $1', [N.userId])).n, 0);
  // Un productor concreto puede vender desde un país que sigue cerrado para los demás: solo él y solo desde ese país.
  const handleOf = async (lib) => (await one('SELECT handle FROM catalog_public_profiles WHERE user_id = $1', [lib.userId])).handle;
  const O = await nativeLibrary(pool);
  await createLibraryTx({ pool, authority: s.m.a, variant: 'test' }).mutate(O.userId, { era: O.era, epoch: O.epoch }, ({ client, uid }) => ensureProfileInTx(client, { uid, insertDoorInTx }));
  const own = shop({ sellers: 'US', handles: ` @${(await handleOf(O)).toUpperCase()}:mx , nobody:MX` });
  const sign = (lib, country) => own.store.startOnboarding({ userId: lib.userId, country, legalName: 'Own Seller', accept: true, termsVersion: 'v3' });
  await rejects(sign(N, 'MX'), 'COUNTRY_NOT_AVAILABLE');
  await rejects(sign(O, 'FR'), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([(await own.store.sellerStatus({ userId: O.userId })).sellerCountries, (await own.store.sellerStatus({ userId: N.userId })).sellerCountries], [['MX', 'US'], ['US']]);
  await sign(O, 'MX');
  assert.equal((await own.store.refreshSeller({ userId: O.userId })).seller.state, 'READY');
  assert.equal((await shop({ sellers: 'US' }).store.sellerStatus({ userId: O.userId })).seller.state, 'COUNTRY_NOT_AVAILABLE', 'without the exception the same seller is closed again');
  // Una clave de Stripe ausente, mal formada o de prueba en producción no impide arrancar: la tienda monta con los pagos cerrados y lo dice
  // en el registro, sin mostrar la clave.
  const boot = (env) => { const logs = []; const svc = buildStoreServices({ pool, authority: s.m.a, keyring: testKeyring(), fileKeys: s.m.fileKeys, webOrigin: WEB, env, log: (l) => logs.push(l) }); svc.stop(); return [svc.paymentsConfigured, logs.length, logs.join().includes('0123456789')]; };
  assert.deepEqual([boot({}), boot({ STRIPE_SECRET_KEY: 'not-a-key-0123456789' }), boot({ STRIPE_SECRET_KEY: 'sk_test_0123456789', STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }),
    boot({ NODE_ENV: 'production', STRIPE_SECRET_KEY: 'sk_test_0123456789', STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }), boot({ NODE_ENV: 'production', STRIPE_SECRET_KEY: 'sk_live_0123456789', STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }),
    // Sin un secreto de avisos con su forma (whsec_…) tampoco se cobra: no habría manera de entregar lo pagado.
    boot({ STRIPE_SECRET_KEY: 'sk_test_0123456789' }), boot({ STRIPE_SECRET_KEY: 'sk_test_0123456789', STRIPE_CONNECT_WEBHOOK_SECRET: 'sk_test_0123456789' })],
  [[false, 0, false], [false, 1, false], [true, 0, false], [false, 1, false], [true, 0, false], [false, 1, false], [false, 1, false]]);
  // Avisos con firma inválida (el secreto no es el de este destino): una línea clara en el registro, no una por aviso, y sin su contenido.
  const lines = [];
  const noisy = buildStoreServices({ pool, authority: s.m.a, keyring: testKeyring(), fileKeys: s.m.fileKeys, webOrigin: WEB, stripe: s.stripe, env: { STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }, log: (l) => lines.push(l) });
  noisy.stop();
  for (let i = 0; i < 3; i++) await assert.rejects(noisy.webhooks.receive('STRIPE', { rawBody: Buffer.from('{"id":"evt_private_body"}'), headers: { 'stripe-signature': 't=1,v1=00' } }));
  assert.deepEqual([lines.length, /invalid signature/.test(lines[0]), /evt_private_body|v1=/.test(lines.join())], [1, true, false]);
  // Apertura, paso 1: ningún país abierto y solo el @ del propietario. La tienda arranca, él vende, y a cualquier otro se le dice claro.
  const step1 = shop({ sellers: '', handles: `${await handleOf(O)}:MX` });
  const [mine, other] = [await step1.store.sellerStatus({ userId: O.userId }), await step1.store.sellerStatus({ userId: N.userId })];
  assert.deepEqual([mine.seller.state, mine.sellerCountries, other.seller, other.sellerCountries], ['READY', ['MX'], null, []]);
  await assert.rejects(step1.store.startOnboarding({ userId: N.userId, country: 'MX', legalName: 'Other Seller', accept: true, termsVersion: 'v3' }),
    (e) => e.code === 'COUNTRY_NOT_AVAILABLE' && e.status === 409 && e.detail.role === 'SELLER' && !e.detail.provider);
  const A = await s.seller('Ana Seller', 'mx'); const U = await s.seller('Uma Seller', 'us');
  const sig = await one('SELECT terms_version, terms_sha256, signed_at, signed_ip, signed_ua FROM store_sellers WHERE user_id = $1', [A.userId]);
  assert.deepEqual([sig.terms_version, sig.terms_sha256, sig.signed_ip, sig.signed_ua, sig.signed_at instanceof Date], ['v3', licenses.SELLER_TERMS.sha256, '198.51.100.7', 'seller-agent', true]);
  // Unas condiciones nuevas: quien firmó las viejas deja de vender hasta volver a firmar.
  const beat = await s.forSale(A, 'Legal', { BASIC: null, EXCLUSIVE: null }, { stems: true });
  const uBeat = await s.forSale(U, 'Legal US', { EXCLUSIVE: null }, { stems: true });
  await pool.query("UPDATE store_sellers SET terms_version = 'v1' WHERE user_id = $1", [A.userId]);
  assert.deepEqual([(await s.store.sellerStatus({ userId: A.userId })).seller.state, (await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses], ['SIGNATURE_REQUIRED', []]);
  await s.store.startOnboarding({ userId: A.userId, legalName: 'Ana Seller', accept: true, termsVersion: 'v3' });
  assert.equal((await s.store.sellerStatus({ userId: A.userId })).seller.state, 'READY');

  // País del comprador: obligatorio y dentro de la lista; con la lista vacía la tienda está cerrada. Lo mismo para vender.
  await rejects(s.buy(A, beat, 'BASIC', 2900, { country: undefined }), 'INPUT_INVALID', (e) => e.detail.reason === 'COUNTRY');
  await rejects(s.buy(A, beat, 'BASIC', 2900, { country: 'FR' }), 'COUNTRY_NOT_AVAILABLE', (e) => e.detail.role === 'BUYER');
  const closed = shop({ buyers: '', sellers: '' });
  await rejects(closed.buy(A, beat, 'BASIC', 2900), 'COUNTRY_NOT_AVAILABLE');
  assert.deepEqual([(await closed.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses, (await closed.store.sellerStatus({ userId: A.userId })).seller.state], [[], 'COUNTRY_NOT_AVAILABLE']);
  await rejects(closed.store.startOnboarding({ userId: N.userId, country: 'MX', legalName: 'New Seller', accept: true, termsVersion: 'v3' }), 'COUNTRY_NOT_AVAILABLE');
  assert.equal((await one('SELECT count(*)::int AS n FROM store_orders WHERE seller_user_id = $1', [A.userId])).n, 0);

  // Exclusiva: nunca «perpetual»; 15 años si el productor está en México; y cuántas licencias anteriores siguen vivas, antes de pagar.
  const first = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(first);
  const refunded = await s.buy(A, beat, 'BASIC', 2900);
  await s.pay(refunded);
  await s.send('charge.refunded', { id: 'ch_l', payment_intent: s.paidEvent(refunded)[0].payment_intent, refunded: true }, { account: A.account });
  await s.buy(A, beat, 'BASIC', 2900); // sin pagar: no cuenta
  const offer = await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' });
  const ex = offer.licenses.find((l) => l.tier === 'EXCLUSIVE');
  assert.deepEqual([offer.priorLicenses, ex.term, ex.limits.termYears, offer.buyerCountries, offer.seller.country], [1, '15 years', 15, ['ES', 'MX', 'US'], 'MX']);
  const usOffer = (await s.store.offer({ handle: U.handle, beatId: uBeat, limitKey: 'o' })).licenses[0];
  assert.deepEqual([usOffer.term, usOffer.limits.termYears, usOffer.highlights], ['As long as copyright lasts', null, ['There are no limits of quantity.', 'Term: As long as copyright lasts.']]);
  assert.ok(!JSON.stringify([offer, usOffer]).toLowerCase().includes('perpetual'));
  const exOrder = await s.buy(A, beat, 'EXCLUSIVE', 49900);
  const text = (await orderRow(exOrder.orderId)).terms_text;
  for (const piece of ['This license lasts 15 years from the Effective Date.', 'On the Effective Date, 1 earlier licenses of the Beat sold through BeatGaler are active.', 'one or more new songs', 'There are no limits of quantity.']) assert.ok(text.includes(piece), piece);
  assert.ok(!/\{\{|perpetual|Audio stream:/i.test(text));
  assert.equal(JSON.parse((await orderRow(exOrder.orderId)).license_json).priorLicenses, 1);
  assert.ok((await orderRow((await s.buy(U, uBeat, 'EXCLUSIVE', 49900)).orderId)).terms_text.includes('as long as copyright in the Beat lasts'));

  // Retirada por derechos de autor (operador): la venta se detiene; las descargas de lo comprado solo se pausan si el operador lo decide.
  const token = s.tokenOf(first);
  const B = await nativeLibrary(pool);
  const holdId = `mh-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO moderation_holds(hold_id, target_owner_id, target_kind, target_id) VALUES ($1, $2, 'BEAT', $3)", [holdId, A.userId, beat]);
  await rejects(s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' }), 'NOT_FOUND');
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOUND');
  assert.deepEqual(await accessOf(s, token, ['MASTER']), ['MASTER:yes'], 'the hold alone does not pause what was bought');
  const desk = createModerationDesk({ pool });
  const cli = createModerationCli({ pool, confirm: async () => true });
  assert.equal((await cli.run(['purchases', holdId, 'pause', '--moderator', 'owner'])).result.mode, 'dry-run');
  assert.deepEqual(await accessOf(s, token, ['MASTER']), ['MASTER:yes']);
  assert.deepEqual((await cli.run(['purchases', holdId, 'pause', '--moderator', 'owner', '--apply'])).result.result, { holdId, pausePurchases: true });
  await rejects(s.delivery.access({ token, slots: ['MASTER'], originKey: 'o' }), 'ORDER_NOT_AVAILABLE');
  await rejects(s.delivery.claim({ ...hdrOf(B), token }), 'ORDER_NOT_AVAILABLE');
  const pausedOrder = (await s.delivery.open({ token, originKey: 'o' })).order;
  assert.deepEqual([pausedOrder.status, pausedOrder.available, pausedOrder.files], ['PAID', false, []]);
  await desk.pausePurchases({ holdId, pause: false, moderator: 'owner', dryRun: false });
  assert.deepEqual(await accessOf(s, token, ['MASTER']), ['MASTER:yes']);
  await desk.pausePurchases({ holdId, pause: true, moderator: 'owner', dryRun: false });
  await desk.lift({ holdId, moderator: 'owner', reason: 'counter-notice', dryRun: false });
  assert.deepEqual(await accessOf(s, token, ['MASTER']), ['MASTER:yes'], 'lifting the hold ends the pause');
  assert.equal((await s.store.offer({ handle: A.handle, beatId: beat, limitKey: 'o' })).licenses.length, 2);

  // Países tras el pago: el de facturación y el de la tarjeta quedan en el pedido; una tarjeta de un país cerrado y distinto del declarado
  // se anota para el operador sin tocar la venta. Y la consulta de operador: lo vendido en 12 meses por país (y estado en EE. UU.).
  const charge = (order, country) => s.send('charge.succeeded', { id: 'ch_c', payment_intent: s.paidEvent(order)[0].payment_intent, metadata: { beatgaler_order_id: order.orderId }, payment_method_details: { card: { country } } }, { account: A.account });
  await charge(first, 'US');
  const odd = await s.buy(A, beat, 'BASIC', 2900, { country: 'MX' });
  await charge(odd, 'FR'); // el cargo puede llegar antes que el «pagado»
  await s.send('checkout.session.completed', { ...s.paidEvent(odd)[0], customer_details: { address: { country: 'MX' } } }, { account: A.account });
  await s.retryNow(); // el cargo esperaba a que el pedido tuviera su pago
  const facts = async (o) => { const r = await orderRow(o.orderId); return [r.buyer_country, r.billing_country, r.billing_region, r.card_country, r.status]; };
  assert.deepEqual([await facts(first), await facts(odd)], [['US', 'US', 'CA', 'US', 'PAID'], ['MX', 'MX', null, 'FR', 'PAID']]);
  assert.deepEqual((await pool.query("SELECT order_id::text AS id, detail_json FROM store_order_events WHERE kind = 'COUNTRY_MISMATCH'")).rows, [{ id: odd.orderId, detail_json: '{"declared":"MX","card":"FR"}' }]);
  await pool.query('ALTER TABLE store_orders DISABLE TRIGGER USER');
  await pool.query("UPDATE store_orders SET paid_at = now() - interval '13 months' WHERE seller_user_id <> $1 AND paid_at IS NOT NULL", [A.userId]); // lo de otras pruebas, fuera de la ventana
  await pool.query('ALTER TABLE store_orders ENABLE TRIGGER USER');
  // Lo que el operador debe mirar: avisos que no se pudieron aplicar y devoluciones sin terminar (solo lectura).
  await pool.query("INSERT INTO store_webhook_events(event_id, event_type, account_id, payload, state, attempts, last_error_code) VALUES ('evt_stuck_1', 'charge.refunded', $1, '{}', 'FAILED', 12, 'UNEXPECTED')", [A.account]);
  const issues = (await cli.run(['store-issues'])).result;
  assert.deepEqual([issues.mode, issues.failedEvents.filter((e) => e.eventId === 'evt_stuck_1').map((e) => [e.type, e.account, e.attempts, e.code]), issues.pendingRefunds.length,
    (await one("SELECT count(*)::int AS n FROM store_orders WHERE refund_state = 'PENDING'")).n], ['read-only', [['charge.refunded', A.account, 12, 'UNEXPECTED']], 0, 0]);
  assert.deepEqual((await cli.run(['store-sales'])).result.sales, [{ country: 'MX', region: '', orders: 1, amountMinor: 2900 }, { country: 'US', region: 'CA', orders: 1, amountMinor: 2900 }]);

  // Lo que el borrado de la cuenta hace con la tienda del vendedor (0120 store_close_seller; el borrado real, en store-account-close.integration.cjs).
  const pending = (await pool.query("SELECT order_id::text AS id FROM store_orders WHERE seller_user_id = $1 AND status = 'PENDING' ORDER BY created_at", [A.userId])).rows.map((r) => r.id);
  assert.equal(pending.length, 2);
  for (let i = 0; i < 2; i++) await pool.query('SELECT store_close_seller($1)', [A.userId]); // repetirlo no cambia nada
  assert.deepEqual((await pool.query("SELECT order_id::text AS id FROM store_order_events WHERE kind = 'EXPIRED' AND detail_json = '{\"reason\":\"SELLER_CLOSED\"}' ORDER BY event_seq")).rows.map((r) => r.id).sort(), [...pending].sort()); // el cierre no promete orden entre pedidos
  assert.deepEqual([(await s.store.sellerStatus({ userId: A.userId })).seller.state, (await s.store.myListings({ userId: A.userId })).listings,
    (await one("SELECT count(*)::int AS n FROM store_orders WHERE seller_user_id = $1 AND status = 'PENDING'", [A.userId])).n,
    (await one('SELECT count(*)::int AS n FROM store_exclusive_holds WHERE seller_user_id = $1', [A.userId])).n], ['CLOSED', [], 0, 0]);
  await rejects(s.buy(A, beat, 'BASIC', 2900), 'NOT_FOR_SALE');
  // Un pago que llega de un pedido ya cerrado se devuelve entero; lo ya vendido sigue sirviendo, también sin la fila del vendedor.
  await s.pay(exOrder);
  const late = await orderRow(exOrder.orderId);
  assert.deepEqual([late.status, late.refund_state, s.stripe.refunds.map((r) => r.orderId)], ['EXPIRED', 'DONE', [exOrder.orderId]]);
  await pool.query('DELETE FROM store_sellers WHERE user_id = $1', [A.userId]);
  assert.deepEqual(await accessOf(s, token, ['MASTER']), ['MASTER:yes']);
  assert.equal((await s.delivery.open({ token, originKey: 'o' })).order.terms.sha256, (await orderRow(first.orderId)).terms_sha256);
});

// ---------- HTTP ----------
async function serve({ services }) {
  const app = express();
  app.use(createStorePublicRouter({ services, isAllowedOrigin: (o) => o === WEB }));
  app.use(express.json());
  const authenticate = (req, res) => {
    const found = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    if (!found) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return null; }
    return { id: found[1] };
  };
  app.use(createStoreRouter({ services, authenticate, getActor: (_req, user) => ({ userId: user.id, sessionHash: 'a'.repeat(64) }) }));
  app.use((_req, res) => res.status(418).end()); // lo que la tienda deja pasar
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const call = async (method, route, { headers = {}, body, raw } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  return { call, close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); } };
}
const PUB = { 'x-beatgaler-share': '1' };

test('HTTP: bandera apagada → 404 en todo; encendida → oferta pública, checkout con sesión y webhook firmado sobre el cuerpo crudo', async () => {
  assert.deepEqual([readCatalogConfig({}).storeEnabled, readCatalogConfig({ BEATGALER_STORE_ENABLED: 'true' }).storeEnabled, readCatalogConfig({ BEATGALER_STORE_ENABLED: 'true', BEATGALER_DOORS_ENABLED: 'true' }).storeEnabled], [false, false, true]);
  const off = await serve({ services: null });
  try {
    for (const [method, route, opts] of [['GET', '/store/v1/seller', { headers: { authorization: 'Bearer u1' } }], ['POST', '/store/v1/checkout', { headers: { authorization: 'Bearer u1' }, body: {} }],
      ['POST', '/store/v1/public/offer', { headers: PUB, body: {} }], ['POST', '/store/v1/public/orders/open', { headers: PUB, body: {} }], ['POST', '/webhooks/stripe-connect', { body: {} }]]) {
      const r = await off.call(method, route, opts);
      assert.deepEqual([r.status, r.body.code], [404, 'NOT_FOUND'], `${method} ${route}`);
    }
    assert.equal((await off.call('GET', '/catalog/v1/context')).status, 418, 'nothing else is intercepted');
  } finally { await off.close(); }

  const s = shop();
  const A = await s.seller(); const B = await nativeLibrary(pool);
  const beat = await s.forSale(A, 'Wire', { BASIC: null });
  const on = await serve({ services: s });
  try {
    // Público: POST + JSON + cabecera + origen de la Web; sin cookie.
    assert.equal((await on.call('POST', '/store/v1/public/offer', { body: { handle: A.handle, beatId: beat } })).status, 400);
    assert.equal((await on.call('POST', '/store/v1/public/offer', { headers: { ...PUB, origin: 'https://evil.invalid' }, body: { handle: A.handle, beatId: beat } })).status, 403);
    assert.equal((await on.call('GET', '/store/v1/public/offer', { headers: PUB })).status, 404);
    const offer = await on.call('POST', '/store/v1/public/offer', { headers: { ...PUB, origin: WEB }, body: { handle: A.handle, beatId: beat } });
    assert.deepEqual([offer.status, offer.body.licenses.map((l) => l.tier), offer.headers.get('cache-control'), offer.headers.get('set-cookie')], [200, ['BASIC'], 'no-store', null]);
    assert.equal((await on.call('POST', '/store/v1/public/prices', { headers: PUB, body: { handle: A.handle, beatIds: [beat] } })).body.prices[beat].fromMinor, 2900);
    assert.match((await on.call('POST', '/store/v1/public/terms', { headers: PUB, body: { handle: A.handle, beatId: beat, tier: 'BASIC' } })).body.text, /Basic/i);
    // Con sesión: sin ella 401; el importe que mande el cliente de más no cuenta.
    assert.equal((await on.call('POST', '/store/v1/checkout', { body: {} })).status, 401);
    const input = { handle: A.handle, beatId: beat, tier: 'BASIC', priceMinor: 2900, termsVersion: 'v3', accept: true, legalName: 'Bo Buyer', country: 'US', amountMinor: 1, files: ['MP3'], sellerAccountId: 'acct_evil' };
    // Los archivos que dice el cliente solo sirven para negarse si no son los que se entregan: nunca los cambian.
    const greedy = await on.call('POST', '/store/v1/checkout', { headers: { authorization: `Bearer ${B.userId}` }, body: { ...input, files: ['MP3', 'WAV', 'STEMS'] } });
    assert.deepEqual([greedy.status, greedy.body.code, greedy.body.detail.files], [409, 'FILES_CHANGED', ['MP3']]);
    assert.equal((await on.call('POST', '/store/v1/checkout', { headers: { authorization: `Bearer ${B.userId}` }, body: { ...input, files: undefined } })).body.detail.reason, 'FILES');
    // Una pestaña de antes de la v2 no manda los archivos ni los samples: se le dice que cambiaron los términos.
    const old = await on.call('POST', '/store/v1/checkout', { headers: { authorization: `Bearer ${B.userId}` }, body: { ...input, termsVersion: 'v1', files: undefined } });
    assert.deepEqual([old.status, old.body.code, old.body.detail.termsVersion], [409, 'TERMS_CHANGED', 'v3']);
    const bought = await on.call('POST', '/store/v1/checkout', { headers: { authorization: `Bearer ${B.userId}` }, body: input });
    assert.deepEqual([bought.status, Object.keys(bought.body).sort()], [200, ['checkoutUrl', 'orderId', 'orderPath']]);
    const row = await orderRow(bought.body.orderId);
    assert.deepEqual([row.amount_minor, row.files, row.seller_account_id, row.buyer_user_id], [2900, ['MP3'], A.account, B.userId]);
    const guest = await on.call('POST', '/store/v1/public/checkout', { headers: PUB, body: { ...input, email: 'guest@buyer.invalid' } });
    assert.deepEqual([guest.status, (await orderRow(guest.body.orderId)).buyer_user_id], [200, null]);
    assert.equal((await on.call('POST', '/store/v1/public/checkout', { headers: PUB, body: input })).body.detail.reason, 'EMAIL');

    // Webhook: la firma se comprueba sobre los bytes tal como llegaron.
    const [paid, opts] = s.paidEvent(bought.body);
    const raw = JSON.stringify({ id: 'evt_http_1', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), account: opts.account, data: { object: paid } });
    const hook = (body, signature) => on.call('POST', '/webhooks/stripe-connect', { headers: { 'content-type': 'application/json', ...(signature && { 'stripe-signature': signature }) }, raw: body });
    assert.deepEqual([(await hook(raw)).status, (await hook(raw, 't=1,v1=abc')).status, (await hook(`${raw} `, signPayload({ rawBody: Buffer.from(raw), secret: SECRET }))).status], [400, 400, 400]);
    assert.equal((await orderRow(bought.body.orderId)).status, 'PENDING');
    assert.deepEqual([(await hook(raw, signPayload({ rawBody: Buffer.from(raw), secret: SECRET }))).status, (await hook(raw, signPayload({ rawBody: Buffer.from(raw), secret: SECRET }))).status], [200, 200]);
    await s.webhooks.drain();
    assert.equal((await orderRow(bought.body.orderId)).status, 'PAID');

    // El enlace por HTTP, y el claim con la sesión del comprador.
    const token = bought.body.orderPath.split('/').pop();
    const opened = await on.call('POST', '/store/v1/public/orders/open', { headers: PUB, body: { token } });
    assert.deepEqual([opened.status, opened.body.order.files.map((f) => f.slot)], [200, ['MASTER']]);
    const got = await on.call('POST', '/store/v1/public/orders/access', { headers: PUB, body: { token, slots: ['MASTER', 'FILES:0'] } });
    assert.deepEqual(got.body.items.map((i) => Boolean(i.access)), [true, false]);
    assert.equal((await on.call('POST', '/store/v1/public/orders/open', { headers: PUB, body: { token: 'A'.repeat(22) } })).status, 404);
    assert.equal((await on.call('POST', '/store/v1/public/orders/session', { headers: PUB, body: { token } })).status, 503, 'no Direct B in this lab');
    const claim = await on.call('POST', '/store/v1/orders/claim', { headers: { authorization: `Bearer ${B.userId}`, 'x-catalog-era': B.era, 'x-catalog-epoch': B.epoch }, body: { token } });
    assert.deepEqual([claim.status, claim.body.replay], [200, false]);
    assert.equal((await on.call('GET', '/store/v1/orders', { headers: { authorization: `Bearer ${B.userId}` } })).body.orders[0].copyBeatId, claim.body.beatId);
    assert.equal((await on.call('GET', '/store/v1/seller', { headers: { authorization: `Bearer ${A.userId}` } })).body.seller.state, 'READY');
    assert.equal((await on.call('GET', `/store/v1/orders/${bought.body.orderId}/license`, { headers: { authorization: `Bearer ${A.userId}` } })).body.sha256, row.terms_sha256);
  } finally { await on.close(); }
});

test('el correo de una compra que falló se reintenta solo, y el fallo se registra sin el enlace', async (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  let down = true;
  const s = shop({ sendMail: async (msg) => { if (down) throw new Error(`mail provider down for ${msg.token}`); } });
  const A = await s.seller();
  const beat = await s.forSale(A, 'Late mail', { BASIC: null });
  const order = await s.buy(A, beat, 'BASIC', 2900);
  await s.send('checkout.session.completed', ...s.paidEvent(order));
  const pending = await orderRow(order.orderId);
  assert.deepEqual([pending.status, pending.mail_sent_at, s.mails.length], ['PAID', null, 0]);
  const log = printed.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  assert.match(log, /PURCHASE_MAIL_FAILED/);
  assert.ok(!log.includes(s.tokenOf(order)) && !log.includes('bo@buyer.invalid'));

  down = false;
  await pool.query("UPDATE store_orders SET delivered_at = now() - interval '10 minutes' WHERE order_id = $1", [order.orderId]);
  await s.delivery.retryMails();
  await s.delivery.retryMails();
  assert.deepEqual(s.mails.map((mail) => mail.token), [`${WEB}/o/${s.tokenOf(order)}`]);
  assert.notEqual((await orderRow(order.orderId)).mail_sent_at, null);
});
