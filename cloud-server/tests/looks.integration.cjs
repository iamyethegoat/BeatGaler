'use strict';
// Fase 1 (looks/looks.js, migración 0110) contra el PostgreSQL desechable que `node scripts/run-cloud-tests.mjs --integration`
// crea para este archivo (DATABASE_URL). Sin red ni proveedor.
// Cubre: sin perfil creado no hay foto; crear el perfil sortea fondo y silueta al azar entre los 48 tonos y pone el Beta Hat, una vez; equipar solo lo propio y de su lugar, sin quitar fondo ni silueta, a lo sumo 2
// accesorios y con la versión vista; la meta del primer beat; los códigos (una vez por cuenta, usos, vencidos); el regalo con su aviso
// LOOK_GIFT; el relleno de las cuentas de antes; la carga que retira lo que ya no está; las fotos de otras cuentas; las invitaciones
// (cuentan al reclamar el link, por mes en UTC, con premios que rotan cada mes: 0111).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sharedTx } = require('../catalog/library-tx');
const { createInbox } = require('../social/inbox');
const { loadCatalog, parseCatalog, CATALOG_FILE, monthIndex, rotationPick } = require('../looks/catalog');
const { createLooks, syncCatalogInTx, backfillInTx } = require('../looks/looks');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL (a throwaway database from run-cloud-tests --integration) is required');
const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
const inbox = createInbox({ pool });
const looks = createLooks({ pool, inbox });
const inTx = (fn) => sharedTx(pool, 'test', fn);
let n = 0;
const created = async () => { const id = await user(); await looks.start(id); return id; };
async function user() {
  const id = `l${++n}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO users(id, username) VALUES ($1, $2)', [id, `name-${id}`]);
  return id;
}
// 0112: una invitación cuenta con el correo verificado (o Google / X) y 5 beats subidos. Lo que hace falta para eso, a mano.
async function library(id) {
  if ((await pool.query('SELECT 1 FROM catalog_libraries WHERE user_id = $1', [id])).rowCount) return;
  await pool.query('INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ($1, $2, $3)', [`v-${id}`, id, `-100${crypto.randomInt(1e9, 9e9)}`]);
  await pool.query('INSERT INTO catalog_libraries(user_id, vault_id) VALUES ($1, $2)', [id, `v-${id}`]);
  await pool.query("INSERT INTO catalog_generations(user_id, generation_id, snapshot_id) VALUES ($1, 'g', 'snap')", [id]);
}
async function uploads(id, count) {
  await library(id);
  for (let i = 0; i < count; i++) {
    const op = `op-${crypto.randomBytes(5).toString('hex')}`;
    await pool.query(`INSERT INTO catalog_transfer_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key, request_hash,
      intent_json, beat_id, chat_id, sender_id) VALUES ($1, $2, 'g', gen_random_uuid(), 1, 'IMPORT', $2, $3, '{}', $2, '-1010', 'bot')`, [id, op, 'a'.repeat(64)]);
    await pool.query("UPDATE catalog_transfer_operations SET status = 'READY' WHERE user_id = $1 AND operation_id = $2", [id, op]);
    await pool.query("UPDATE catalog_transfer_operations SET status = 'COMMITTED', completed_at = now() WHERE user_id = $1 AND operation_id = $2", [id, op]);
  }
}
const verifyEmail = (id) => pool.query('INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, now())', [id, 'b'.repeat(64)]);
async function realUser() { const id = await user(); await verifyEmail(id); await uploads(id, 5); return id; }
const rejectsCode = (promise, code) => assert.rejects(promise, (e) => e.code === code || e.detail?.reason === code);
// La pieza de cada meta este mes según el archivo (la misma cuenta que look_invite_picks en SQL).
const picks = (at = new Date()) => {
  const { invites } = loadCatalog();
  return Object.fromEntries(invites.tiers.map((t) => [t.target, rotationPick(t.items, monthIndex(invites.epoch, at))]));
};
const monthNow = () => new Date().toISOString().slice(0, 7);
// El catálogo del repositorio sin sus temporadas: la de diciembre 2026 (el gorrito de Navidad) se daría a todas las cuentas de estas
// pruebas; las temporadas tienen sus propias pruebas.
const catalog = () => ({ ...loadCatalog(), seasons: [] });

let early;
test.before(async () => {
  await applyMigrations(pool);
  early = await user(); // nació antes de cargar el catálogo
  await inTx((client) => syncCatalogInTx(client, catalog()));
});
test.after(async () => { await pool.end(); });

test('crear el perfil sortea un fondo y una silueta totalmente al azar entre los 48 tonos (nunca del mismo tono) y el Beta Hat puesto', async () => {
  const tone = new Map((await pool.query('SELECT id, tone FROM look_items WHERE starter')).rows.map((r) => [r.id, r.tone]));
  const seenBg = new Set();
  for (let i = 0; i < 40; i++) {
    const me = await looks.start(await user());
    assert.equal(me.started, true);
    assert.deepEqual(me.layers.map((l) => l.slot), ['BACKGROUND', 'SILHOUETTE', 'HAT']);
    assert.ok(tone.has(me.equipped.BACKGROUND) && tone.has(me.equipped.SILHOUETTE));
    assert.notEqual(tone.get(me.equipped.BACKGROUND), tone.get(me.equipped.SILHOUETTE), 'del mismo tono sería invisible');
    seenBg.add(me.equipped.BACKGROUND);
    assert.equal(me.equipped.HAT, 'hat-beta');
    assert.deepEqual(me.items.map((it) => it.source).sort(), ['STARTER', 'STARTER', 'WELCOME']);
    assert.equal(me.newCount, 3);
    const p = picks();
    assert.deepEqual(me.locked.map((m) => [m.milestoneId, m.metric, m.progress, m.target, m.items.map((it) => it.id)]), [['FIRST_BEAT', 'BEATS_UPLOADED', 0, 1, ['ears-light', 'ears-dark']],
      ['INVITE_1', 'INVITES_MONTH', 0, 1, [p[1]]], ['INVITE_3', 'INVITES_MONTH', 0, 3, [p[3]]], ['INVITE_10', 'INVITES_MONTH', 0, 10, [p[10]]]]);
    assert.equal(me.invite.handle, null, 'sin perfil público todavía, no hay link');
    assert.deepEqual([me.invite.joined, me.invite.joinedThisMonth, me.invite.month], [0, 0, monthNow()]);
    assert.deepEqual(me.invite.tiers.map((t) => [t.target, t.item.id, t.owned]), [[1, p[1], false], [3, p[3], false], [10, p[10], false]]);
  }
  assert.ok(seenBg.size > 15, `al azar: ${seenBg.size} fondos distintos en 40 cuentas`);
});

test('cambiar un tono en el catálogo cambia la foto de quien lo tiene, sin tocar su cuenta', async () => {
  const id = await created();
  const me = await looks.me(id);
  const tone = me.equipped.BACKGROUND.slice(3);
  const d = JSON.parse(require('node:fs').readFileSync(CATALOG_FILE, 'utf8'));
  d.colors.overrides = { [tone]: '#123456' };
  const summary = await inTx((client) => syncCatalogInTx(client, parseCatalog(d)));
  assert.deepEqual(summary.updated.sort(), [`bg-${tone}`, `sil-${tone}`]);
  const after = await looks.me(id);
  assert.equal(after.equipped.BACKGROUND, me.equipped.BACKGROUND);
  assert.equal(after.layers[0].asset.color, '#123456');
  await inTx((client) => syncCatalogInTx(client, catalog()));
  assert.notEqual((await looks.me(id)).layers[0].asset.color, '#123456');
});

test('sin crear el perfil no hay foto; crearlo la sortea una sola vez', async () => {
  const id = await user();
  const before = await looks.me(id);
  assert.deepEqual([before.created, before.layers, before.version], [false, [], '0.0']);
  assert.deepEqual(await looks.looksOf([id]), {}, 'nadie ve una foto que no existe');
  const first = await looks.start(id);
  const again = await looks.start(id);
  assert.deepEqual([first.started, again.started], [true, false]);
  assert.deepEqual([before.setup, first.setup], ['NONE', 'STARTED'], 'si cierra a medias, retoma con la misma foto');
  assert.deepEqual(await looks.finish(id), { setup: 'DONE' });
  assert.deepEqual(await looks.finish(id), { setup: 'DONE' });
  assert.equal((await looks.me(id)).setup, 'DONE');
  await rejectsCode(looks.finish(await user()), 'NOT_FOUND');
  assert.deepEqual(again.equipped, first.equipped);
  assert.equal((await looks.me(id)).created, true);
  // Una cuenta provisional tampoco tiene foto al terminar su registro: la crea cuando quiere.
  const p = `p-${crypto.randomBytes(4).toString('hex')}`;
  await pool.query('INSERT INTO users(id, provisional_id) VALUES ($1, $2)', [p, `signup:${p}`]);
  await pool.query('UPDATE users SET provisional_id = NULL, username = $2 WHERE id = $1', [p, `name-${p}`]);
  assert.equal((await pool.query('SELECT 1 FROM look_profiles WHERE user_id = $1', [p])).rowCount, 0);
});

test('equipar: solo lo tuyo y de su lugar, fondo y silueta no se quitan, la versión vista manda', async () => {
  const id = await created();
  let me = await looks.me(id);
  const otherBg = (await pool.query("SELECT id FROM look_items WHERE slot = 'BACKGROUND' AND id <> $1 LIMIT 1", [me.equipped.BACKGROUND])).rows[0].id;
  await rejectsCode(looks.equip(id, { version: me.version, changes: { BACKGROUND: otherBg } }), 'ITEM_NOT_OWNED');
  await rejectsCode(looks.equip(id, { version: me.version, changes: { HAT: me.equipped.BACKGROUND } }), 'ITEM_NOT_OWNED');
  await rejectsCode(looks.equip(id, { version: me.version, changes: { SILHOUETTE: null } }), 'ITEM');
  await rejectsCode(looks.equip(id, { version: me.version, changes: { BODY: 'x' } }), 'SLOT');
  const off = await looks.equip(id, { version: me.version, changes: { HAT: null } });
  assert.deepEqual(off.layers.map((l) => l.slot), ['BACKGROUND', 'SILHOUETTE']);
  await rejectsCode(looks.equip(id, { version: me.version, changes: { HAT: 'hat-beta' } }), 'LOOK_VERSION_CONFLICT');
  const on = await looks.equip(id, { version: off.version, changes: { HAT: 'hat-beta' } });
  assert.equal(on.equipped.HAT, 'hat-beta');
  me = await looks.me(id);
  assert.equal(me.version, on.version);
});

test('el primer beat regala los audífonos y se pueden poner; a lo sumo 2 accesorios', async () => {
  const id = await user();
  await pool.query("SELECT look_reach($1, 'FIRST_BEAT')", [id]);
  await pool.query("SELECT look_reach($1, 'FIRST_BEAT')", [id]); // idempotente
  assert.equal((await looks.me(id)).items.length, 2, 'las piezas llegan aunque aún no haya creado su perfil');
  let me = await looks.start(id);
  assert.deepEqual(me.items.filter((it) => it.source === 'MILESTONE').map((it) => it.id).sort(), ['ears-dark', 'ears-light']);
  assert.ok(!me.locked.some((m) => m.milestoneId === 'FIRST_BEAT'));
  const r = await looks.equip(id, { version: me.version, changes: { EARS: 'ears-dark' } });
  assert.deepEqual(r.layers.map((l) => l.slot), ['BACKGROUND', 'SILHOUETTE', 'HAT', 'EARS'], 'los audífonos van sobre el gorro');
  // Un tercer accesorio no cabe (piezas de prueba en otras zonas).
  await pool.query(`INSERT INTO look_items(id, slot, name, asset_json) VALUES ('test-neck','NECK','Cadena','{"kind":"SVG","src":"/looks/test.svg"}'),
    ('test-eyes','EYES','Lentes','{"kind":"SVG","src":"/looks/test.svg"}') ON CONFLICT DO NOTHING`);
  await pool.query("SELECT look_grant($1, 'test-neck', 'GIFT', NULL), look_grant($1, 'test-eyes', 'GIFT', NULL)", [id]);
  me = await looks.me(id);
  const two = await looks.equip(id, { version: me.version, changes: { NECK: 'test-neck' } });
  await rejectsCode(looks.equip(id, { version: two.version, changes: { EYES: 'test-eyes' } }), 'TOO_MANY_ACCESSORIES');
  await assert.rejects(pool.query("INSERT INTO look_profile_slots(user_id, slot, item_id) VALUES ($1, 'EYES', 'test-eyes')", [id]), { code: 'BGN04' }, 'la base también lo impide');
  await pool.query("UPDATE look_items SET state = 'RETIRED' WHERE id IN ('test-neck','test-eyes')"); // fuera del catálogo de prueba
});

test('las piezas nuevas se marcan vistas', async () => {
  const id = await created();
  const before = await looks.me(id);
  assert.equal(before.newCount, 3);
  assert.deepEqual(await looks.markSeen(id), { seen: 3 });
  const after = await looks.me(id);
  assert.equal(after.newCount, 0);
  assert.ok(BigInt(after.version) > BigInt(before.version));
  assert.deepEqual(await looks.markSeen(id), { seen: 0 });
});

test('códigos: se canjean una vez por cuenta, hasta sus usos y antes de vencer; uno malo no dice por qué', async () => {
  const { code } = await inTx((client) => looks.createCodeInTx(client, { itemId: 'ears-light', maxUses: 2 }));
  const stored = (await pool.query('SELECT code_hash FROM look_codes')).rows.map((r) => r.code_hash);
  assert.ok(!stored.includes(code), 'solo se guarda el hash');
  const a = await user(); const b = await user(); const c = await user();
  assert.deepEqual(await looks.redeem(a, code.toLowerCase().replace(/(.{5})/, '$1-')), { itemId: 'ears-light', granted: true });
  assert.deepEqual(await looks.redeem(a, code), { itemId: 'ears-light', granted: false }, 'otra vez: nada nuevo, sin gastar un uso');
  assert.deepEqual(await looks.redeem(b, code), { itemId: 'ears-light', granted: true });
  await rejectsCode(looks.redeem(c, code), 'CODE_NOT_FOUND');
  await rejectsCode(looks.redeem(c, 'NOPE2345'), 'CODE_NOT_FOUND');
  await rejectsCode(looks.redeem(c, '!!'), 'CODE_NOT_FOUND');
  const old = await inTx((client) => looks.createCodeInTx(client, { itemId: 'ears-dark', maxUses: 5, expiresAt: '2000-01-01T00:00:00Z' }));
  await rejectsCode(looks.redeem(c, old.code), 'CODE_NOT_FOUND');
  assert.equal((await looks.me(a)).items.find((it) => it.id === 'ears-light').source, 'CODE');
});

test('un regalo del dueño llega con su aviso en el Inbox; uno repetido no avisa', async () => {
  const id = await user();
  assert.deepEqual(await inTx((client) => looks.giftInTx(client, { userId: id, itemId: 'ears-dark', note: 'gracias' })), { granted: true });
  assert.deepEqual(await inTx((client) => looks.giftInTx(client, { userId: id, itemId: 'ears-dark' })), { granted: false });
  const { items } = await inbox.list(id);
  assert.deepEqual(items.map((i) => [i.kind, i.actorUserId, i.subject]), [['LOOK_GIFT', null, { itemId: 'ears-dark', name: 'Headphones (dark)', slot: 'EARS',
    asset: { kind: 'SVG', src: '/looks/ears-dark.svg' } }]]);
  await looks.me(id);
  assert.equal((await inbox.list(id)).items.length, 1, 'leer /me no vuelve a avisar del regalo');
  await rejectsCode(inTx((client) => looks.giftInTx(client, { userId: id, itemId: 'missing' })), 'NOT_FOUND');
});

test('el relleno pone al día las cuentas de antes: Beta Hat a quien ya creó su perfil y la meta del primer beat si ya tenían beats', async () => {
  // Una cuenta que ya tenía su foto pero no el Beta Hat (llegó antes de esta pieza) y un beat en su biblioteca.
  const veteran = await created();
  await pool.query("DELETE FROM look_user_items WHERE user_id = $1 AND item_id = 'hat-beta'", [veteran]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ($1, $2, '-1009')", [`v-${veteran}`, veteran]);
  await pool.query('INSERT INTO catalog_libraries(user_id, vault_id) VALUES ($1, $2)', [veteran, `v-${veteran}`]);
  await pool.query("INSERT INTO catalog_generations(user_id, generation_id, snapshot_id) VALUES ($1, 'g', 'snap')", [veteran]);
  await pool.query(`INSERT INTO catalog_beats(user_id,generation_id,beat_id,state,manual_rank,legacy_json,legacy_sha256,legacy_export_bytes,
    bpm_sort_class,name_display,name_search,key_display,key_search,bpm_display,rating_display)
    VALUES ($1,'g','song','ACTIVE',1,'{}',encode(sha256(convert_to('{}','UTF8')),'hex'),2,3,'Song','song','','','',0)`, [veteran]);
  const first = await inTx((client) => backfillInTx(client));
  assert.ok(first.welcome >= 1 && first.milestones >= 2, JSON.stringify(first));
  const v = await looks.me(veteran);
  assert.equal(v.equipped.HAT, 'hat-beta', 'el Beta Hat se pone si el lugar está libre');
  assert.ok(!v.locked.some((m) => m.milestoneId === 'FIRST_BEAT'), 'ya tenía un beat: tiene los audífonos');
  assert.equal((await looks.me(early)).created, false, 'el relleno no crea la foto de nadie');
  assert.deepEqual(await inTx((client) => backfillInTx(client)), { welcome: 0, milestones: 0 }, 'idempotente');
});

// 0113: la causa de los audífonos bloqueados. Las metas solo se daban al subir un beat nuevo y las cuentas de antes dependían de un
// relleno a mano; ahora /me da lo que ya toca al leerse, con la misma medida para el avance y para regalar.
async function beatsInLibrary(id, count) {
  await library(id);
  for (let i = 0; i < count; i++) {
    await pool.query(`INSERT INTO catalog_beats(user_id,generation_id,beat_id,state,manual_rank,legacy_json,legacy_sha256,legacy_export_bytes,
      bpm_sort_class,name_display,name_search,key_display,key_search,bpm_display,rating_display)
      VALUES ($1,'g',$2,'ACTIVE',$3,'{}',encode(sha256(convert_to('{}','UTF8')),'hex'),2,3,'Song','song','','','',0)`, [id, `b${i}-${crypto.randomBytes(3).toString('hex')}`, i + 1]);
  }
}
test('quien ya tiene beats (aunque vengan de una biblioteca mudada, sin subidas registradas) tiene los audífonos al leer /me, sin relleno', async () => {
  const id = await created();
  await beatsInLibrary(id, 1);
  const me = await looks.me(id);
  const ears = me.items.filter((it) => it.id.startsWith('ears-'));
  assert.deepEqual(ears.map((it) => [it.id, it.source, it.isNew, it.unlockedBy]).sort(), [
    ['ears-dark', 'MILESTONE', true, { metric: 'BEATS_UPLOADED', target: 1 }], ['ears-light', 'MILESTONE', true, { metric: 'BEATS_UPLOADED', target: 1 }]]);
  assert.ok(!me.locked.some((m) => m.milestoneId === 'FIRST_BEAT'));
  const notices = (await inbox.list(id)).items.filter((i) => i.kind === 'LOOK_UNLOCK');
  assert.deepEqual(notices.map((i) => i.subject.itemId).sort(), ['ears-dark', 'ears-light'], 'un aviso por pieza en el Inbox');
  await looks.me(id);
  assert.equal((await inbox.list(id)).items.filter((i) => i.kind === 'LOOK_UNLOCK').length, 2, 'una sola vez');
  assert.equal((await inbox.list(await created())).items.length, 0, 'la foto de inicio y el Beta Hat no avisan');
});

test('el avance de una meta usa la misma medida con la que se regala', async () => {
  await pool.query(`INSERT INTO look_items(id, slot, name, asset_json) VALUES ('test-ten','STICKER','Diez','{"kind":"SVG","src":"/looks/test.svg"}') ON CONFLICT DO NOTHING`);
  await pool.query("INSERT INTO look_milestones(id, metric, target, sort) VALUES ('TEST_TEN', 'BEATS_UPLOADED', 3, 99) ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO look_milestone_items(milestone_id, item_id) VALUES ('TEST_TEN', 'test-ten') ON CONFLICT DO NOTHING");
  try {
    const id = await created();
    await beatsInLibrary(id, 2);
    assert.equal((await looks.me(id)).locked.find((m) => m.milestoneId === 'TEST_TEN').progress, 2, 'dos beats de la biblioteca');
    await uploads(id, 3); // subidas confirmadas: la mayor de las dos medidas
    const me = await looks.me(id);
    assert.ok(!me.locked.some((m) => m.milestoneId === 'TEST_TEN'));
    assert.ok(me.items.some((it) => it.id === 'test-ten' && it.source === 'MILESTONE'));
  } finally {
    await pool.query("UPDATE look_milestones SET state = 'RETIRED' WHERE id = 'TEST_TEN'");
    await pool.query("UPDATE look_items SET state = 'RETIRED' WHERE id = 'test-ten'");
  }
});

test('la pieza de temporada: la recibe quien entra a la app ese mes, una vez, con su aviso; nunca sale con candado', async () => {
  await pool.query(`INSERT INTO look_items(id, slot, name, asset_json) VALUES ('test-season','HAT','Gorro del mes','{"kind":"SVG","src":"/looks/test.svg"}') ON CONFLICT DO NOTHING`);
  const before = await user();
  assert.ok(!(await looks.me(before)).items.some((it) => it.id === 'test-season'), 'sin temporada cargada no hay nada');
  await pool.query("INSERT INTO look_seasons(month, item_id) VALUES ((look_month_start(now()) AT TIME ZONE 'UTC')::date, 'test-season')");
  await pool.query("INSERT INTO look_seasons(month, item_id) VALUES (((look_month_start(now()) AT TIME ZONE 'UTC') + interval '1 month')::date, 'hat-spikes')");
  try {
    const me = await looks.me(before);
    const season = me.items.find((it) => it.id === 'test-season');
    assert.deepEqual([season.source, season.unlockedBy, season.isNew], ['SEASON', { metric: 'SEASON', target: 1 }, true]);
    assert.ok(!me.items.some((it) => it.id === 'hat-spikes'), 'la del mes que viene, aún no');
    assert.ok(!me.locked.some((m) => m.items.some((it) => it.id === 'test-season')), 'una pieza de temporada no se ve con candado');
    await looks.me(before);
    assert.deepEqual((await inbox.list(before)).items.map((i) => [i.kind, i.subject.itemId]), [['LOOK_UNLOCK', 'test-season']]);
  } finally {
    await pool.query('DELETE FROM look_seasons');
    await pool.query("UPDATE look_items SET state = 'RETIRED' WHERE id = 'test-season'");
  }
});

test('el catálogo carga las temporadas y las reemplaza enteras', async () => {
  const parsed = catalog();
  const withSeason = { ...parsed, items: [...parsed.items, { id: 'test-xmas', slot: 'HAT', name: 'Navidad', assetJson: '{"kind":"SVG","src":"/looks/test-xmas.svg"}', tone: null,
    starter: false, welcome: false, retired: false, sort: 50 }], seasons: [{ month: '2026-12', item: 'test-xmas' }] };
  const summary = await inTx((client) => syncCatalogInTx(client, withSeason));
  assert.deepEqual(summary.seasons, { '2026-12': 'test-xmas' });
  assert.deepEqual((await pool.query("SELECT to_char(month, 'YYYY-MM') AS m, item_id FROM look_seasons")).rows, [{ m: '2026-12', item_id: 'test-xmas' }]);
  const back = await inTx((client) => syncCatalogInTx(client, parsed));
  assert.deepEqual(back.retired, ['test-xmas']);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM look_seasons')).rows[0].n, 0);
});

test('cargar el catálogo otra vez retira lo que ya no está y nadie pierde lo que tiene', async () => {
  const id = await user();
  await pool.query("SELECT look_grant($1, 'ears-light', 'GIFT', NULL)", [id]);
  const parsed = catalog();
  const without = { items: parsed.items.filter((i) => i.id !== 'ears-light'), milestones: parsed.milestones.map((m) => ({ ...m, items: m.items.filter((x) => x !== 'ears-light') })) };
  const summary = await inTx((client) => syncCatalogInTx(client, without));
  assert.deepEqual(summary.retired, ['ears-light']);
  assert.ok((await looks.me(id)).items.some((it) => it.id === 'ears-light'), 'quien la tiene la conserva');
  const other = await user();
  assert.equal((await pool.query("SELECT look_grant($1, 'ears-light', 'GIFT', NULL) AS g", [other])).rows[0].g, false, 'una pieza retirada ya no se regala');
  const back = await inTx((client) => syncCatalogInTx(client, parsed));
  assert.deepEqual(back.updated, ['ears-light']);
  assert.deepEqual(back.added, []);
});

test('las fotos de otras cuentas: solo capas, en orden de dibujo; una cuenta sin foto no aparece', async () => {
  const a = await created();
  const id = `np-${crypto.randomBytes(4).toString('hex')}`;
  await pool.query('INSERT INTO users(id, provisional_id) VALUES ($1, $2)', [id, `signup:${id}`]);
  const out = await looks.looksOf([a, id, a]);
  assert.deepEqual(Object.keys(out), [a]);
  assert.deepEqual(out[a].layers.map((l) => l.slot), ['BACKGROUND', 'SILHOUETTE', 'HAT']);
  assert.equal(out[a].layers[2].asset.src, '/looks/hat-beta.svg');
  await rejectsCode(looks.looksOf(Array.from({ length: 61 }, (_, i) => `u${i}`)), 'USER_IDS');
});

test('invitaciones por @: cuentan cuando la cuenta invitada tiene el correo verificado y 5 beats subidos (0112); premios de 1 y 3 del mes; nada de trampas', async () => {
  const host = await created();
  // El link es el @ del perfil público.
  const doorId = `door-${crypto.randomUUID()}`;
  await library(host);
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode) VALUES ($1, $2, 'PROFILE', 'OPEN')", [host, doorId]);
  await pool.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, profile_door_id) VALUES ($1, $2, $3, $4)', [host, `pf-${crypto.randomUUID()}`, 'goat_host', doorId]);
  const code = (await looks.me(host)).invite.handle;
  assert.equal(code, 'goat_host');
  assert.deepEqual((await looks.me(host)).invite.qualify, { verifiedEmail: true, beats: 5 });
  const p = picks();
  const v0 = (await looks.me(host)).version;
  // 1) Reclama sin cumplir: queda pendiente; 4 beats y el correo no bastan; el 5.º beat la hace contar.
  const a = await user();
  assert.deepEqual(await looks.claimInvite(a, `@${code.toUpperCase()}`), { claimed: true, counted: false, freeMonth: true });
  let me = await looks.me(host);
  assert.deepEqual([me.invite.joined, me.invite.joinedThisMonth, me.invite.pending], [0, 0, 1], 'crear la cuenta ya no basta');
  await verifyEmail(a); await uploads(a, 4);
  assert.equal((await looks.me(host)).invite.joined, 0, 'con 4 beats todavía no');
  await uploads(a, 1);
  me = await looks.me(host);
  assert.deepEqual([me.invite.joined, me.invite.joinedThisMonth, me.invite.pending], [1, 1, 0], 'el 5.º beat confirmado la hace contar');
  assert.ok(BigInt(me.version) > BigInt(v0), 'el ETag de /me cambia con el conteo');
  assert.equal(me.items.find((it) => it.id === p[1]).source, 'MILESTONE');
  assert.equal((await pool.query('SELECT source_ref FROM look_user_items WHERE user_id = $1 AND item_id = $2', [host, p[1]])).rows[0].source_ref, `INVITE_1_${monthNow()}`);
  assert.deepEqual(me.invite.tiers.map((t) => [t.target, t.owned]), [[1, true], [3, false], [10, false]]);
  // 2) Sube 5 beats sin verificar: cuenta al verificar el correo.
  const b = await user();
  await uploads(b, 5);
  assert.deepEqual(await looks.claimInvite(b, code), { claimed: true, counted: false, freeMonth: true });
  assert.equal((await looks.me(host)).invite.joined, 1, 'sin correo verificado no cuenta');
  await verifyEmail(b);
  assert.equal((await looks.me(host)).invite.joined, 2, 'al verificar el correo cuenta');
  // 3) Entró con Google y ya subió 5: cuenta al reclamar.
  const c = await user();
  await pool.query("INSERT INTO provider_identities(id, user_id, provider, provider_subject) VALUES ($1, $2, 'google', $1)", [`pi-${c}`, c]);
  await uploads(c, 5);
  assert.deepEqual(await looks.claimInvite(c, code), { claimed: true, counted: true, freeMonth: true });
  me = await looks.me(host);
  assert.deepEqual([me.invite.joined, me.invite.joinedThisMonth], [3, 3]);
  assert.ok(me.items.some((it) => it.id === p[3] && it.source === 'MILESTONE'));
  // Trampas.
  assert.deepEqual(await looks.claimInvite(a, code), { claimed: false, counted: false, freeMonth: false }, 'una por cuenta');
  await rejectsCode(looks.claimInvite(host, code), 'INVITE_NOT_VALID');
  await rejectsCode(looks.claimInvite(await user(), 'nobody_here'), 'INVITE_NOT_FOUND');
  await rejectsCode(looks.claimInvite(await user(), '!!'), 'INVITE_NOT_FOUND');
  const old = await user();
  await pool.query("UPDATE users SET created_at = now() - interval '30 days' WHERE id = $1", [old]);
  await rejectsCode(looks.claimInvite(old, code), 'INVITE_NOT_VALID');
  assert.equal((await looks.me(host)).invite.joined, 3, 'los rechazos no cuentan');
  assert.deepEqual(me.locked.map((m) => [m.milestoneId, m.metric, m.progress, m.target, m.items.map((it) => it.id)]), [['FIRST_BEAT', 'BEATS_UPLOADED', 0, 1, ['ears-light', 'ears-dark']],
    ['INVITE_10', 'INVITES_MONTH', 3, 10, [p[10]]]]);
  const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
  assert.equal(me.locked[1].resetsAt, nextMonth);
  assert.equal(me.invite.resetsAt, nextMonth);
  assert.equal((await pool.query('SELECT look_invite_rewards($1) AS n', [host])).rows[0].n, 0, 'idempotente: una vez por meta y mes');
  assert.equal((await pool.query('SELECT look_invite_qualify($1) AS n', [a])).rows[0].n, 0, 'contar dos veces no regala más');
  assert.equal((await pool.query('SELECT look_invite_paid($1) AS n', [a])).rows[0].n, 0, 'sin meta de pago en el catálogo todavía');
  assert.equal((await looks.me(host)).invite.paid, 1);
  // Más subidas o crear su perfil después no vuelven a contar.
  await uploads(a, 2); await looks.start(a);
  assert.equal((await looks.me(host)).invite.joined, 3);
});

test('el conteo se reinicia cada mes (UTC) y los premios rotan; lo ganado se queda', async () => {
  const host = (await pool.query("SELECT user_id FROM catalog_public_profiles WHERE handle = 'goat_host'")).rows[0].user_id;
  const before = (await looks.me(host)).items.map((it) => it.id);
  // Las 3 invitaciones pasan al mes anterior y la rotación avanza un mes (epoch un mes antes).
  await pool.query("UPDATE look_invites SET joined_at = look_month_start(now()) - interval '1 day' WHERE inviter_id = $1", [host]);
  await pool.query("UPDATE look_invite_settings SET epoch = (epoch - interval '1 month')::date");
  const { invites } = loadCatalog();
  const next = Object.fromEntries(invites.tiers.map((t) => [t.target, rotationPick(t.items, monthIndex(invites.epoch, new Date()) + 1)]));
  let me = await looks.me(host);
  assert.deepEqual([me.invite.joined, me.invite.joinedThisMonth], [3, 0], 'el mes nuevo empieza en 0');
  assert.deepEqual(me.invite.tiers.map((t) => t.item.id), [next[1], next[3], next[10]], 'las piezas del mes rotan');
  assert.ok(before.every((id) => me.items.some((it) => it.id === id)), 'nadie pierde lo ganado');
  assert.deepEqual(await looks.claimInvite(await realUser(), 'goat_host'), { claimed: true, counted: true, freeMonth: true });
  me = await looks.me(host);
  assert.equal(me.invite.joinedThisMonth, 1);
  assert.ok(me.items.some((it) => it.id === next[1]), 'el premio de 1 de este mes');
  // Antes de epoch, o muchos meses después, la rotación da la vuelta igual en SQL y en el archivo.
  for (const epoch of ['2020-01-01', '2031-07-01']) {
    await pool.query('UPDATE look_invite_settings SET epoch = $1::date', [epoch]);
    const sql = Object.fromEntries((await pool.query('SELECT target, item_id FROM look_invite_picks(now())')).rows.map((r) => [r.target, r.item_id]));
    const js = Object.fromEntries(invites.tiers.map((t) => [t.target, rotationPick(t.items, monthIndex(epoch.slice(0, 7), new Date()))]));
    assert.deepEqual(sql, js, epoch);
  }
  // Cargar el catálogo deja la rotación como dice el archivo; sin la sección, no hay premios del mes.
  const summary = await inTx((client) => syncCatalogInTx(client, catalog()));
  assert.deepEqual(summary.invites, { epoch: '2026-12', tiers: { 1: 4, 3: 7, 10: 3 } });
  const none = await inTx((client) => syncCatalogInTx(client, { ...catalog(), invites: null }));
  assert.equal(none.invites, null);
  me = await looks.me(host);
  assert.deepEqual([me.invite.tiers, me.locked.filter((m) => m.metric === 'INVITES_MONTH')], [[], []]);
  await inTx((client) => syncCatalogInTx(client, catalog()));
});

test('si el invitador cambia su @, lo contado sigue siendo suyo y el link viejo sigue llevando a él hasta que otro toma ese nombre', async () => {
  const host = (await pool.query("SELECT user_id FROM catalog_public_profiles WHERE handle = 'goat_host'")).rows[0].user_id;
  await pool.query("UPDATE catalog_public_profiles SET handle = 'goat_new' WHERE user_id = $1", [host]);
  assert.equal((await looks.me(host)).invite.joined, 4, 'las 3 del mes pasado y 1 de este');
  assert.deepEqual(await looks.claimInvite(await user(), 'goat_host'), { claimed: true, counted: false, freeMonth: true });
  await rejectsCode(looks.claimInvite(host, 'goat_host'), 'INVITE_NOT_VALID');
  assert.deepEqual(await looks.claimInvite(await user(), 'goat_new'), { claimed: true, counted: false, freeMonth: true });
  assert.equal((await looks.me(host)).invite.pending, 2, 'las dos son suyas');
});

test('la paleta para la Web: los 48 tonos del sorteo (fondo y silueta) y las piezas dibujadas activas, sin nada de ninguna cuenta', async () => {
  const { tones, pieces } = await looks.palette();
  assert.equal(tones.length, 48);
  for (const t of tones) { assert.match(t.background, /^#[0-9A-F]{6}$/); assert.equal(t.background, t.silhouette); }
  const ids = pieces.map((p) => p.id);
  for (const id of ['hat-beta', 'ears-light', 'hat-spikes', 'top-dragon-red', 'sticker-zzz']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.some((id) => id.startsWith('bg-') || id.startsWith('sil-')));
  assert.ok(pieces.every((p) => p.layer && p.asset && p.name));
});
