'use strict';
// Migraciones 0060 (Quick Packs y enlaces) y 0061 (arriendos de visitante) contra PostgreSQL aislado (solo CI:
// `node scripts/catalog-check.cjs integration`). Estado PAUSED, token fijo, REVOKED definitivo, tablas laterales con su tipo de puerta, techo de
// 500 beats por puerta, papel del bot de cada arriendo, semilla de tipos y checksums del runner. 0084: archivo de las elecciones de descarga
// retiradas y su vuelta atrás (ADR 0005).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const { DOOR_KINDS } = require('../../catalog/doors.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget(); // sin destino aprobado el archivo falla, no se salta
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const SHARE_MIGRATIONS = ['0060', '0061'];

async function withDb(fn, { upTo = null } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  try {
    await mig.applyMigrations(pool, upTo ? mig.listMigrations().filter((m) => m.version <= upTo) : undefined);
    await pool.query("INSERT INTO users(id, email) VALUES ('u1', 'u1@fake.invalid')");
    await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ('v1', 'u1', '-1001')");
    await pool.query("INSERT INTO catalog_libraries(user_id, vault_id) VALUES ('u1', 'v1')");
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
// 'OK' o el SQLSTATE (también los diferidos al COMMIT).
async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    try { await fn(c); await c.query('COMMIT'); return 'OK'; } catch (e) { await c.query('ROLLBACK').catch(() => {}); return e.code || e.message; }
  } finally { c.release(); }
}
const one = (pool, sql, params) => tx(pool, (c) => c.query(sql, params));
// La vuelta atrás del ADR 0005 es del paso 0083 → 0084 (servidor viejo de 0083); las migraciones posteriores no entran en ese paso.
const through0084 = () => mig.listMigrations().filter((m) => m.version <= '0084');
const doorId = (n) => `door-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const door = (pool, n, kind, { mode = kind === 'INBOX' ? 'RESTRICTED' : 'OPEN', token = ['PACK', 'LINK'].includes(kind), kek = token ? 1 : null } = {}) => one(pool,
  'INSERT INTO access_doors(owner_user_id, door_id, kind, mode, token_hash, token_kek_version) VALUES ($1, $2, $3, $4, $5, $6)',
  ['u1', doorId(n), kind, mode, token ? sha(`token-${n}`) : null, kek]);
const setDoor = (pool, n, set) => one(pool, `UPDATE access_doors SET ${set} WHERE door_id = $1`, [doorId(n)]);
// 0084: what its archive holds, in a fixed order.
const archived = async (pool) => (await pool.query(`SELECT source_table, owner_user_id, item_id, column_name, value FROM catalog_access_0084_archive
  ORDER BY source_table, item_id COLLATE "C"`)).rows;
// n beats (b-<from>…) en una sola sentencia.
const addBeats = (q, n, count, from = 0) => q.query(`INSERT INTO access_door_beats(owner_user_id, door_id, beat_id, position)
  SELECT 'u1', $1, 'b-' || g, g FROM generate_series($2::int, $2::int + $3::int - 1) g`, [doorId(n), from, count]);
const beatCount = async (pool, n) => (await pool.query('SELECT count(*)::int AS n FROM access_door_beats WHERE door_id = $1', [doorId(n)])).rows[0].n;

test('0060: PAUSED va y vuelve en PACK y LINK; no existe en un tipo sin token; REVOKED es definitivo; el token y su clave no cambian una vez puestos', () => withDb(async (pool) => {
  const checks = (await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'access_doors'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%PAUSED%'`)).rows;
  assert.deepEqual(checks, [{ conname: 'access_doors_state_check' }], 'la restricción de 0054 se sustituye con su mismo nombre');
  for (const [n, kind] of [[1, 'PACK'], [2, 'LINK']]) {
    assert.equal(await door(pool, n, kind), 'OK');
    assert.equal(await setDoor(pool, n, "state = 'PAUSED', version = version + 1"), 'OK', `${kind} se apaga`);
    assert.equal(await setDoor(pool, n, "state = 'ACTIVE', version = version + 1"), 'OK', `${kind} se vuelve a encender con el mismo enlace`);
  }
  assert.equal(await setDoor(pool, 1, "state = 'NOPE'"), '23514');
  assert.equal(await door(pool, 3, 'INBOX'), 'OK');
  assert.equal(await setDoor(pool, 3, "state = 'PAUSED'"), 'BGN04', 'una puerta sin token no se apaga');
  assert.equal(await one(pool, "INSERT INTO access_doors(owner_user_id, door_id, kind, mode, state) VALUES ('u1', $1, 'PROFILE', 'OPEN', 'PAUSED')", [doorId(4)]), 'BGN04');
  // REVOKED no vuelve: ni a ACTIVE ni a PAUSED
  assert.equal(await setDoor(pool, 2, "state = 'REVOKED', revoked_at = now()"), 'OK');
  assert.equal(await setDoor(pool, 2, "state = 'ACTIVE', revoked_at = NULL"), 'BGN04');
  assert.equal(await setDoor(pool, 2, "state = 'PAUSED', revoked_at = NULL"), 'BGN04');
  // el token es fijo: ni otro hash ni otra versión de clave; un token nuevo nombra siempre su clave
  assert.equal(await setDoor(pool, 1, `token_hash = '${sha('other')}'`), 'BGN04');
  assert.equal(await setDoor(pool, 1, 'token_kek_version = 2'), 'BGN04');
  assert.equal(await setDoor(pool, 1, 'token_kek_version = NULL'), 'BGN04');
  assert.equal(await setDoor(pool, 1, 'token_hash = NULL'), 'BGN04');
  assert.equal(await door(pool, 5, 'LINK', { kek: null }), '23514', 'access_doors_token_kek_check');
  assert.equal(await door(pool, 6, 'LINK', { kek: 0 }), '23514', 'una versión de clave es positiva');
  assert.equal(await setDoor(pool, 1, "version = version + 1, expires_at = now() + interval '7 days'"), 'OK', 'lo demás sigue cambiando');
}));

test('0060: el nombre del pack va solo en una puerta PACK y el enlace solo en una LINK; un enlace por beat y por puerta; borrar la puerta los borra', () => withDb(async (pool) => {
  assert.equal(await door(pool, 1, 'PACK'), 'OK');
  assert.equal(await door(pool, 2, 'LINK'), 'OK');
  assert.equal(await door(pool, 3, 'LINK'), 'OK');
  const pack = (n, title = 'Quick Pack') => one(pool, "INSERT INTO access_door_packs(owner_user_id, door_id, title) VALUES ('u1', $1, $2)", [doorId(n), title]);
  const link = (n, beatId) => one(pool, "INSERT INTO access_door_links(owner_user_id, beat_id, door_id) VALUES ('u1', $1, $2)", [beatId, doorId(n)]);
  assert.equal(await pack(2), 'BGN04', 'un pack con una puerta LINK');
  assert.equal(await pack(9), '23503', 'una puerta que no existe la rechaza la clave ajena');
  for (const bad of ['', ' padded', 'x'.repeat(81), 'tab\there']) assert.equal(await pack(1, bad), '23514', JSON.stringify(bad));
  assert.equal(await pack(1, 'x'.repeat(80)), 'OK');
  assert.equal(await link(1, 'b-1'), 'BGN04', 'un enlace con una puerta PACK');
  assert.equal(await link(2, 'b-1'), 'OK');
  assert.equal(await link(3, 'b-1'), '23505', 'segundo enlace del mismo beat');
  assert.equal(await link(2, 'b-2'), '23505', 'una puerta LINK es de un solo beat');
  assert.equal(await one(pool, "UPDATE access_door_links SET door_id = $1 WHERE door_id = $2", [doorId(1), doorId(2)]), 'BGN04', 'tampoco al cambiar de puerta');
  for (const counter of ['plays', 'downloads', 'saves']) {
    assert.equal(await one(pool, `INSERT INTO access_door_stats(owner_user_id, door_id, ${counter}) VALUES ('u1', $1, -1)`, [doorId(1)]), '23514', counter);
  }
  assert.equal(await one(pool, "INSERT INTO access_door_stats(owner_user_id, door_id) VALUES ('u1', $1), ('u1', $2)", [doorId(1), doorId(2)]), 'OK');
  await pool.query('DELETE FROM access_doors WHERE door_id = ANY($1::text[])', [[doorId(1), doorId(2)]]);
  const left = await pool.query('SELECT (SELECT count(*) FROM access_door_packs)::int AS p, (SELECT count(*) FROM access_door_links)::int AS l, (SELECT count(*) FROM access_door_stats)::int AS s');
  assert.deepEqual(left.rows[0], { p: 0, l: 0, s: 0 });
}));

test('0060: ninguna puerta pasa de 500 beats, en una sentencia o en varias; dos sentencias a la vez no se cuelan', () => withDb(async (pool) => {
  for (let n = 1; n <= 4; n++) assert.equal(await door(pool, n, 'PACK'), 'OK');
  assert.equal(await tx(pool, (c) => addBeats(c, 1, 501)), 'BGN04', '501 de una vez');
  assert.equal(await tx(pool, (c) => addBeats(c, 1, 500)), 'OK', '500 pasan');
  assert.equal(await tx(pool, (c) => addBeats(c, 1, 1, 500)), 'BGN04', 'la 501.ª en otra sentencia');
  assert.equal(await tx(pool, (c) => c.query("INSERT INTO access_door_beats(owner_user_id, door_id, beat_id) VALUES ('u1', $1, 'b-0') ON CONFLICT DO NOTHING", [doorId(1)])), 'OK', 'un repetido no suma');
  assert.equal(await beatCount(pool, 1), 500);
  assert.equal(await tx(pool, async (c) => { await addBeats(c, 2, 250); await addBeats(c, 2, 251, 250); }), 'BGN04', 'varias sentencias en una transacción');
  assert.equal(await tx(pool, (c) => c.query(`INSERT INTO access_door_beats(owner_user_id, door_id, beat_id)
    SELECT 'u1', d, 'b-' || g FROM unnest($1::text[]) d, generate_series(1, 500) g`, [[doorId(2), doorId(3)]])), 'OK', 'dos puertas de 500 en la misma sentencia');
  // dos transacciones a la vez añaden 300 cada una a la misma puerta: el bloqueo de la puerta serializa el conteo y solo una confirma
  const [a, b] = [await pool.connect(), await pool.connect()];
  try {
    await a.query('BEGIN'); await b.query('BEGIN');
    await addBeats(a, 4, 300);
    const second = addBeats(b, 4, 300, 300).then(() => b.query('COMMIT')).then(() => 'OK', (e) => e.code);
    await new Promise((r) => setTimeout(r, 200));
    await a.query('COMMIT');
    assert.equal(await second, 'BGN04');
    await b.query('ROLLBACK').catch(() => {});
  } finally { a.release(); b.release(); }
  assert.equal(await beatCount(pool, 4), 300);
}));

test('0061: un arriendo de visitante usa un bot VISITOR y uno de cuenta un TRANSPORT; el visitante lleva puerta y origen', () => withDb(async (pool) => {
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  await pool.query("INSERT INTO transport_bots(id, family_id, role) VALUES ('Bot20', 'A', 'TRANSPORT'), ('Bot90', 'A', 'VISITOR')");
  let n = 0;
  const lease = (principal, botId, { door = principal === 'VISITOR' ? doorId(1) : null, origin = principal === 'VISITOR' ? sha('ip') : null } = {}) => one(pool,
    `INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, expires_at, principal, door_id, origin_hash)
     VALUES ($1, $2, $3, $4, 'A', 'RESERVED', now() + interval '2 minutes', $5, $6, $7)`,
    [`ds-00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, principal === 'VISITOR' ? `vs-${'a'.repeat(32)}` : 'u1', 'a'.repeat(64), botId, principal, door, origin]);
  assert.equal(await lease('VISITOR', 'Bot20'), 'BGN04', 'visitante con bot TRANSPORT');
  assert.equal(await lease('USER', 'Bot90'), 'BGN04', 'cuenta con bot VISITOR');
  assert.equal(await lease('VISITOR', 'Bot90'), 'OK');
  assert.equal(await lease('USER', 'Bot20'), 'OK');
  assert.equal(await one(pool, "UPDATE direct_session_leases SET bot_id = 'Bot90' WHERE principal = 'USER'"), 'BGN04', 'ni al cambiar de bot');
  assert.equal(await one(pool, "UPDATE direct_session_leases SET principal = 'USER', door_id = NULL, origin_hash = NULL WHERE principal = 'VISITOR'"), 'BGN04', 'ni al cambiar de papel');
  assert.equal(await one(pool, "UPDATE direct_session_leases SET status = 'RELEASED', released_at = now() WHERE principal = 'VISITOR'"), 'OK', 'el estado cambia como siempre');
  assert.equal(await lease('VISITOR', 'Bot90', { door: null }), '23514', 'un visitante entra por una puerta');
  assert.equal(await lease('VISITOR', 'Bot90', { origin: null }), '23514', 'y con su origen');
  assert.equal(await lease('USER', 'Bot20', { door: doorId(1) }), '23514', 'una cuenta no lleva puerta');
  assert.equal(await lease('USER', 'Bot20', { origin: sha('ip') }), '23514', 'ni origen');
  assert.equal(await lease('VISITOR', 'Bot90', { origin: 'not-a-hash' }), '23514');
  assert.equal(await lease('VISITOR', 'Bot90', { door: 'door-x' }), '23514');
  assert.equal(await lease('VISITOR', 'Bot99'), '23503', 'un bot que no existe lo rechaza la clave ajena');
  assert.equal(await lease('ROBOT', 'Bot20'), '23514');
}));

test('semilla de access_door_kinds = DOOR_KINDS tras todas las migraciones', () => withDb(async (pool) => {
  const rows = (await pool.query('SELECT kind, priority, scope, restricted_only, needs_token, requires_friend, grants_all_files FROM access_door_kinds')).rows;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.kind, { priority: r.priority, scope: r.scope, restrictedOnly: r.restricted_only, needsToken: r.needs_token,
    requiresFriend: r.requires_friend, grantsAllFiles: r.grants_all_files }])), JSON.parse(JSON.stringify(DOOR_KINDS)));
  // A new kind states what it opens: grants_all_files has no default.
  assert.equal(await one(pool, "INSERT INTO access_door_kinds(kind, priority, scope, restricted_only, needs_token, introduced_in) VALUES ('GIFT', 5, 'ITEMS', true, false, '0099')"), '23502');
}));

test('runner: 0060 y 0061 sobre una base anterior con datos; checksums registrados, repetición sin cambios y checksum alterado → error', () => withDb(async (pool) => {
  // The fixture predates 0084. Preserve both sharing rows and the original token door.
  await pool.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, downloadable) VALUES ('u1', 'a', 'PUBLIC', false), ('u1', 'b', 'PRIVATE', true)");
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash) VALUES ('u1', $1, 'LINK', 'OPEN', 'LISTEN', $2)", [doorId(1), sha('t')]);
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  await pool.query("INSERT INTO transport_bots(id, family_id) VALUES ('Bot20', 'A')");
  await pool.query(`INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, expires_at)
    VALUES ('ds-00000000-0000-4000-8000-000000000001', 'u1', $1, 'Bot20', 'A', 'ACTIVE', now() + interval '10 minutes')`, ['a'.repeat(64)]);
  const all = mig.listMigrations();
  const up = await mig.applyMigrations(pool);
  assert.deepEqual(up.applied, all.map((m) => m.version).filter((v) => v > '0055'), 'sube todo lo de después de la 0055, sin saltos');
  assert.deepEqual((await pool.query("SELECT beat_id, privacy FROM catalog_beat_sharing WHERE owner_user_id = 'u1' ORDER BY beat_id")).rows,
    [{ beat_id: 'a', privacy: 'PUBLIC' }, { beat_id: 'b', privacy: 'PRIVATE' }]);
  assert.deepEqual(await archived(pool), [
    { source_table: 'access_doors', owner_user_id: 'u1', item_id: doorId(1), column_name: 'rights', value: 'LISTEN' },
    { source_table: 'catalog_beat_sharing', owner_user_id: 'u1', item_id: 'a', column_name: 'downloadable', value: 'false' },
    { source_table: 'catalog_beat_sharing', owner_user_id: 'u1', item_id: 'b', column_name: 'downloadable', value: 'true' },
  ], '0084 keeps the old download choices in its archive');
  assert.deepEqual(up.applied.slice(0, SHARE_MIGRATIONS.length), SHARE_MIGRATIONS);
  assert.deepEqual((await pool.query('SELECT state, token_kek_version FROM access_doors')).rows, [{ state: 'ACTIVE', token_kek_version: null }], 'NOT VALID: la puerta de antes se queda');
  assert.equal(await setDoor(pool, 1, 'token_kek_version = 1'), 'OK', 'una puerta de antes puede recibir su primera versión de clave');
  assert.equal(await setDoor(pool, 1, 'token_kek_version = 2'), 'BGN04');
  assert.deepEqual((await pool.query('SELECT principal, door_id, origin_hash FROM direct_session_leases')).rows, [{ principal: 'USER', door_id: null, origin_hash: null }]);
  const recorded = (await pool.query('SELECT version, checksum_sha256 FROM schema_migrations WHERE version = ANY($1::text[]) ORDER BY version', [SHARE_MIGRATIONS])).rows;
  assert.deepEqual(recorded, all.filter((m) => SHARE_MIGRATIONS.includes(m.version)).map((m) => ({ version: m.version, checksum_sha256: m.checksumSha256 })));
  assert.deepEqual((await mig.applyMigrations(pool)).applied, [], 'repetir no aplica nada');
  await pool.query("UPDATE schema_migrations SET checksum_sha256 = $1 WHERE version = '0061'", [sha('edited')]);
  await assert.rejects(mig.applyMigrations(pool), /0061 checksum mismatch/);
}, { upTo: '0055' }));

test('0084: una base con datos de 0083 archiva sus elecciones de descarga; la vuelta atrás del ADR 0005 las devuelve y 0084 se repite igual', () => withDb(async (pool) => {
  await pool.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy, downloadable) VALUES ('u1', 'a', 'PUBLIC', true), ('u1', 'b', 'PRIVATE', false)");
  await pool.query(`INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version) VALUES
    ('u1', $1, 'LINK', 'OPEN', 'LISTEN', $3, 1), ('u1', $2, 'PROFILE', 'OPEN', 'LISTEN_DOWNLOAD', NULL, NULL)`, [doorId(1), doorId(2), sha('t')]);
  const want = [
    { source_table: 'access_doors', owner_user_id: 'u1', item_id: doorId(1), column_name: 'rights', value: 'LISTEN' },
    { source_table: 'access_doors', owner_user_id: 'u1', item_id: doorId(2), column_name: 'rights', value: 'LISTEN_DOWNLOAD' },
    { source_table: 'catalog_beat_sharing', owner_user_id: 'u1', item_id: 'a', column_name: 'downloadable', value: 'true' },
    { source_table: 'catalog_beat_sharing', owner_user_id: 'u1', item_id: 'b', column_name: 'downloadable', value: 'false' },
  ];
  const dropped = async () => (await pool.query(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public'
    AND (table_name, column_name) IN (('access_doors', 'rights'), ('access_door_kinds', 'download_overrides_beat'), ('catalog_beat_sharing', 'downloadable'))`))
    .rows.map((r) => r.c).sort();
  const allFiles = async () => (await pool.query("SELECT kind FROM access_door_kinds WHERE grants_all_files ORDER BY kind")).rows.map((r) => r.kind);
  assert.deepEqual((await mig.applyMigrations(pool, through0084())).applied, ['0084']);
  assert.deepEqual(await archived(pool), want, 'every door and sharing row keeps its choice, by its primary key');
  assert.deepEqual(await dropped(), []);
  assert.deepEqual(await allFiles(), ['COWORK', 'PURCHASE'], 'only a purchase or a collaboration opens stems and project');

  // A door and a sharing row made after 0084 have no archived choice.
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, token_hash, token_kek_version) VALUES ('u1', $1, 'LINK', 'OPEN', $2, 1)", [doorId(3), sha('t3')]);
  await pool.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ('u1', 'c', 'PRIVATE')");
  const rollback = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'operations', 'rollback-0084.sql'), 'utf8');
  const c = await pool.connect();
  try { await c.query(rollback); } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE version = '0084'")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT to_regclass('catalog_access_0084_archive') AS t")).rows[0].t, null);
  assert.deepEqual(await dropped(), ['access_door_kinds.download_overrides_beat', 'access_doors.rights', 'catalog_beat_sharing.downloadable']);
  assert.deepEqual((await pool.query('SELECT door_id, rights FROM access_doors ORDER BY door_id')).rows,
    [{ door_id: doorId(1), rights: 'LISTEN' }, { door_id: doorId(2), rights: 'LISTEN_DOWNLOAD' }, { door_id: doorId(3), rights: 'LISTEN_DOWNLOAD' }]);
  assert.deepEqual((await pool.query('SELECT beat_id, downloadable FROM catalog_beat_sharing ORDER BY beat_id')).rows,
    [{ beat_id: 'a', downloadable: true }, { beat_id: 'b', downloadable: false }, { beat_id: 'c', downloadable: false }]);
  assert.deepEqual(Object.fromEntries((await pool.query('SELECT kind, download_overrides_beat AS o FROM access_door_kinds')).rows.map((r) => [r.kind, r.o])),
    { PURCHASE: true, COWORK: true, INBOX: false, PACK: true, LINK: false, PROFILE: false }, 'the seed of 0054 and 0060');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'access_door_kinds' AND column_name = 'grants_all_files'")).rows[0].n, 0);

  // 0084 runs again on the rolled-back base and archives the same choices (plus the rows made in between).
  assert.deepEqual((await mig.applyMigrations(pool, through0084())).applied, ['0084']);
  assert.deepEqual(await archived(pool), [...want.slice(0, 2),
    { source_table: 'access_doors', owner_user_id: 'u1', item_id: doorId(3), column_name: 'rights', value: 'LISTEN_DOWNLOAD' },
    ...want.slice(2),
    { source_table: 'catalog_beat_sharing', owner_user_id: 'u1', item_id: 'c', column_name: 'downloadable', value: 'false' }]);
  assert.deepEqual(await allFiles(), ['COWORK', 'PURCHASE']);
}, { upTo: '0083' }));
