'use strict';
// T03 — Restricciones de 0041, 0042 y Ola 2 (0051–0055) en PostgreSQL aislado, vía catalog-check.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget(); // sin destino aprobado el archivo falla, no se salta

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  try { return await fn(pool, h); } finally { await pool.end(); await h.cleanup(); }
}

async function withRollback(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try { await fn(client); } finally { await client.query('ROLLBACK'); }
  } finally {
    client.release();
  }
}

async function seedUsers(pool) {
  await pool.query("INSERT INTO users(id, email) VALUES ('u1','u1@fake.invalid'), ('u2','u2@fake.invalid')");
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id) VALUES ('v1','u1','-1001'), ('v2','u2','-1002')");
}

const hash = 'a'.repeat(64);

function insertPack(client, id, { userId = 'u1', status = 'FAILED', seq = null, botId = 'bot-1', randomId = String(id) } = {}) {
  return client.query(`
    INSERT INTO catalog_prefix_packs
      (user_id, pack_id, generation_id, status, base_seq, seq, bot_id, random_id, chat_id,
       message_id, size_bytes, sha256, entry_count, data_bytes, published_at, superseded_at)
    VALUES ($1, $2, 'g1', $3, 0, $4, $5, $6, $7,
            CASE WHEN $4::bigint IS NOT NULL THEN $8::bigint END, 1, $9, 1, 1,
            CASE WHEN $4::bigint IS NOT NULL THEN now() END,
            CASE WHEN $3 = 'SUPERSEDED' THEN now() END)`,
  [userId, `pk-fixture-${id}`, status, seq, botId, randomId, userId === 'u1' ? '-1001' : '-1002', id, hash]);
}

test('0041: unicidad de paquetes de prefijos', (t) => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await seedUsers(pool);
  await pool.query("INSERT INTO catalog_libraries(user_id, vault_id) VALUES ('u1','v1'), ('u2','v2')");

  await t.test('seq: única por biblioteca cuando tiene valor', () => withRollback(pool, async (client) => {
    await insertPack(client, 1, { status: 'SUPERSEDED', seq: 1 });
    await insertPack(client, 2, { status: 'SUPERSEDED', seq: 2 });
    await insertPack(client, 3, { userId: 'u2', status: 'SUPERSEDED', seq: 1 });
    await insertPack(client, 4);
    await insertPack(client, 5);
    await assert.rejects(insertPack(client, 6, { status: 'SUPERSEDED', seq: 1 }), {
      code: '23505', constraint: 'catalog_prefix_packs_seq_idx',
    });
  }));

  await t.test('main: un único PUBLISHED por biblioteca, con histórico SUPERSEDED', () => withRollback(pool, async (client) => {
    await insertPack(client, 1, { status: 'PUBLISHED', seq: 1 });
    await insertPack(client, 2, { status: 'SUPERSEDED', seq: 2 });
    await insertPack(client, 3, { userId: 'u2', status: 'PUBLISHED', seq: 1 });
    await assert.rejects(insertPack(client, 4, { status: 'PUBLISHED', seq: 3 }), {
      code: '23505', constraint: 'catalog_prefix_packs_main_idx',
    });
  }));

  await t.test('build: un único STAGED por biblioteca, con paquetes FAILED', () => withRollback(pool, async (client) => {
    await insertPack(client, 1, { status: 'STAGED' });
    await insertPack(client, 2);
    await insertPack(client, 3, { userId: 'u2', status: 'STAGED' });
    await assert.rejects(insertPack(client, 4, { status: 'STAGED' }), {
      code: '23505', constraint: 'catalog_prefix_packs_build_idx',
    });
  }));

  await t.test('bot/random: pareja única incluso entre bibliotecas', () => withRollback(pool, async (client) => {
    await insertPack(client, 1);
    await insertPack(client, 2);
    await insertPack(client, 3, { botId: 'bot-2', randomId: '1' });
    await assert.rejects(insertPack(client, 4, { userId: 'u2', randomId: '1' }), {
      code: '23505', constraint: 'catalog_prefix_packs_bot_id_random_id_key',
    });
  }));
}));

test('0042: la activación acepta REUSED_UNROTATED y ROTATED y rechaza un valor inválido', () => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await withRollback(pool, async (client) => {
    const inserted = await client.query(`
      INSERT INTO catalog_native_activation
        (environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ('lab', 'run-1', '["Bot20"]', 'REUSED_UNROTATED', $1, '[]')
      RETURNING direct_token_exposure`, [hash]);
    assert.deepEqual(inserted.rows, [{ direct_token_exposure: 'REUSED_UNROTATED' }]);

    const updateExposure = (value) => client.query(`
      UPDATE catalog_native_activation SET direct_token_exposure = $1
      WHERE environment_id = 'lab' RETURNING direct_token_exposure`, [value]);
    assert.deepEqual((await updateExposure('ROTATED')).rows, [{ direct_token_exposure: 'ROTATED' }]);
    await assert.rejects(updateExposure('UNKNOWN'), {
      code: '23514', constraint: 'catalog_native_activation_direct_token_exposure_check',
    });
  });
}));

// ---------- Ola 2 (0051–0054): drawers, file keys, drawer storage and doors ----------
// Each statement runs in its own transaction; the result is 'OK' or the SQLSTATE.
async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try { await fn(client); await client.query('COMMIT'); return 'OK'; } catch (error) { await client.query('ROLLBACK').catch(() => {}); return error.code || error.message; }
  } finally { client.release(); }
}
const one = (pool, sql, params) => tx(pool, (client) => client.query(sql, params));

// A native library (POSTGRES, ACTIVE NATIVE generation g1), with its CURRENT chat when given: every native guard applies to it.
async function nativeLibrary(pool, userId, vaultId, chatId) {
  assert.equal(await tx(pool, async (c) => {
    await c.query("INSERT INTO catalog_libraries(user_id, vault_id, authority, active_generation_id) VALUES ($1, $2, 'POSTGRES', 'g1')", [userId, vaultId]);
    await c.query("INSERT INTO catalog_generations(user_id, generation_id, snapshot_id, origin, status, source_hash, validated_at) VALUES ($1, 'g1', 'native:1', 'NATIVE', 'ACTIVE', $2, now())", [userId, hash]);
    if (chatId) await c.query("INSERT INTO catalog_library_chats(provider, chat_id, user_id, vault_id, state) VALUES ('telegram', $1, $2, $3, 'CURRENT')", [chatId, userId, vaultId]);
  }), 'OK');
}

test('0051/0053: a native media object goes to its CURRENT chat or to a live drawer, never to a foreign chat', () => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await seedUsers(pool);
  await nativeLibrary(pool, 'u1', 'v1', '-1001');
  await nativeLibrary(pool, 'u2', 'v2', '-1002');
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20')");
  assert.deepEqual((await pool.query('SELECT role, family_id FROM transport_bots')).rows, [{ role: 'TRANSPORT', family_id: null }], 'existing bots stay plain transport bots');
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  const drawer = (id, chat, state) => one(pool, "INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state) VALUES ($1, 'A', $2, 'master', $3)", [id, chat, state]);
  assert.equal(await drawer('dr-group', '-4001', 'OPEN'), '23514', 'a drawer is a channel');
  for (const [id, chat, state] of [['dr-open', '-1003000000001', 'OPEN'], ['dr-sealed', '-1003000000002', 'SEALED'],
    ['dr-new', '-1003000000003', 'PROVISIONING'], ['dr-gone', '-1003000000004', 'RETIRED'], ['dr-clash', '-1002', 'OPEN']]) {
    assert.equal(await drawer(id, chat, state), 'OK', id);
  }
  const put = (chat, n, user = 'u1') => one(pool, "INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, status) VALUES ($1, $2, 'telegram', $3, $4, 'PRESENT')", [user, `m${n}`, chat, n]);
  assert.equal(await put('-1001', 1), 'OK', 'own CURRENT chat, as before');
  assert.equal(await put('-1003000000001', 2), 'OK', 'OPEN drawer');
  assert.equal(await put('-1003000000002', 3), 'OK', 'SEALED drawer (an operation that began before the seal)');
  assert.equal(await put('-1003000000001', 4, 'u2'), 'OK', 'the same drawer serves another library');
  assert.equal(await put('-1003000000003', 5), 'BGN04', 'PROVISIONING drawer');
  assert.equal(await put('-1003000000004', 6), 'BGN04', 'RETIRED drawer');
  assert.equal(await put('-1009', 7), 'BGN04', 'unknown chat');
  assert.equal(await put('-1002', 8), 'BGN04', "another library's chat, even when registered as a drawer by mistake");
}));

test('0052/0054: file keys and beats keep their owner; keys go only ACTIVE → DESTROYED; staged keys never change; per-part sizes', () => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await seedUsers(pool);
  await nativeLibrary(pool, 'u1', 'v1', '-1001');
  await nativeLibrary(pool, 'u2', 'v2', '-1002');
  await pool.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, manual_rank, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
    VALUES ('u1', 'g1', 'b-1', 'ACTIVE', 1, '{}', encode(sha256(convert_to('{}', 'UTF8')), 'hex'), 2, 'Untitled', 'untitled', '', '', '', 0)`);
  assert.equal(await one(pool, "UPDATE catalog_beats SET user_id = 'u2' WHERE beat_id = 'b-1'"), 'BGN04', 'a beat owner is immutable');
  assert.equal(await one(pool, "UPDATE catalog_beats SET user_id = 'u1', version = version + 1 WHERE beat_id = 'b-1'"), 'OK', 'an unchanged owner passes');

  // Each part has its own final chunk: encrypted = plain + 16·ceil(plain / 65520). NULL plain_size is a plaintext part, as before.
  await pool.query(`INSERT INTO catalog_transfer_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key, request_hash, intent_json, beat_id, chat_id, sender_id)
    VALUES ('u1', 'top-1', 'g1', gen_random_uuid(), 1, 'IMPORT', 'idem-1', $1, '{}', 'b-1', '-1001', 'Bot20')`, [hash]);
  const opPart = (i, declared, plain) => one(pool, `INSERT INTO catalog_operation_parts(user_id, operation_id, part_key, slot_key, role, part_index, declared_size, random_id, sender_id, chat_id, plain_size)
    VALUES ('u1', 'top-1', $1, 'PROJECT', 'PROJECT', $2, $3, $4, 'Bot20', '-1001', $5)`, [`PROJECT:${i}`, i, declared, String(i + 1), plain]);
  assert.equal(await opPart(0, 524288, 524160), 'OK', 'one upload part = 8 chunks');
  assert.equal(await opPart(1, 65536, 65520), 'OK');
  assert.equal(await opPart(2, 65553, 65521), 'OK', 'one byte past a chunk adds a 16-byte tag');
  assert.equal(await opPart(3, 17, 1), 'OK');
  assert.equal(await opPart(4, 123, null), 'OK', 'plaintext part');
  assert.equal(await opPart(5, 65520, 65520), '23514', 'declared size is not the encrypted size');
  assert.equal(await opPart(5, 16, 0), '23514', 'an empty part is not encrypted');
  await pool.query("INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, size_bytes) VALUES ('u1', 'g1', 'f1', 'b-1', 'PROJECT', '$.project', 524305)");
  const filePart = (i, size, plain) => one(pool, 'INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, plain_size) VALUES ($1, $2, $3, $4, $5, $6)', ['u1', 'g1', 'f1', i, size, plain]);
  assert.equal(await filePart(0, 524288, 524160), 'OK');
  assert.equal(await filePart(1, 17, 1), 'OK');
  assert.equal(await filePart(2, null, null), 'OK', 'legacy part without size');
  assert.equal(await filePart(3, null, 5), '23514', 'an encrypted part has its size');
  assert.equal(await filePart(3, 5, 5), '23514');
  const pack = (id, keyColumns) => one(pool, `INSERT INTO catalog_prefix_packs(user_id, pack_id, generation_id, status, base_seq, random_id, bot_id, chat_id, size_bytes, sha256, entry_count, data_bytes, key_id, scheme, wrapped_key, kek_version, plain_size)
    VALUES ('u1', $1, 'g1', 'FAILED', 0, $2, 'Bot20', '-1001', $3, $4, 1, 1, $5, $6, $7, $8, $9)`, [`pk-fixture-${id}`, String(id), ...keyColumns]);
  assert.equal(await pack(1, [17, hash, crypto.randomUUID(), 'BGE1', 'wrapped', 1, 1]), 'OK', 'encrypted MAIN');
  assert.equal(await pack(2, [1, hash, null, null, null, null, null]), 'OK', 'plaintext MAIN, as before');
  assert.equal(await pack(3, [17, hash, crypto.randomUUID(), 'BGE1', null, 1, 1]), '23514', 'a key is complete or absent');
  assert.equal(await pack(4, [16, hash, crypto.randomUUID(), 'BGE1', 'wrapped', 1, 1]), '23514', 'size is the encrypted size');

  // Staged keys (C7.8 extended) never change; they go with their operation.
  const stagedKey = crypto.randomUUID();
  await pool.query("INSERT INTO catalog_operation_keys(user_id, operation_id, slot_key, key_id, scheme, wrapped_key, kek_version, plain_sha256) VALUES ('u1', 'top-1', 'PROJECT', $1, 'BGE1', 'wrapped', 1, $2)", [stagedKey, hash]);
  assert.equal(await one(pool, "UPDATE catalog_operation_keys SET kek_version = 2 WHERE operation_id = 'top-1'"), 'BGN04');
  assert.equal(await one(pool, "INSERT INTO catalog_operation_keys(user_id, operation_id, slot_key, key_id, scheme, wrapped_key, kek_version) VALUES ('u1', 'top-1', 'MASTER', $1, 'BGE1', 'w', 1)", [stagedKey]), '23505', 'a key id names one key');

  // Installed keys: fixed identity and owner; the wrapped copy may be re-wrapped; ACTIVE → DESTROYED drops it and never comes back.
  const keyId = crypto.randomUUID();
  await pool.query("INSERT INTO catalog_file_keys(key_id, user_id, generation_id, file_id, beat_id, scheme, wrapped_key, kek_version, plain_sha256) VALUES ($1, 'u1', 'g1', 'f1', 'b-1', 'BGE1', 'wrapped', 1, $2)", [keyId, hash]);
  const update = (set) => one(pool, `UPDATE catalog_file_keys SET ${set} WHERE key_id = $1`, [keyId]);
  for (const set of ["user_id = 'u2'", "beat_id = 'b-2'", "file_id = 'f2'", "generation_id = 'g2'", 'key_id = gen_random_uuid()', "plain_sha256 = repeat('b', 64)"]) {
    assert.equal(await update(set), 'BGN04', set);
  }
  assert.equal(await update("wrapped_key = 'rewrapped', kek_version = 2"), 'OK', 'KEK rotation re-wraps the key');
  assert.equal(await one(pool, "INSERT INTO catalog_file_keys(key_id, user_id, generation_id, file_id, beat_id, scheme, wrapped_key, kek_version) VALUES (gen_random_uuid(), 'u1', 'g1', 'f1', 'b-1', 'BGE1', 'w', 1)"), '23505', 'one key per file version');
  assert.equal(await one(pool, 'DELETE FROM catalog_file_keys WHERE key_id = $1', [keyId]), 'BGC02', 'an ACTIVE key is not deleted');
  assert.equal(await update("state = 'DESTROYED', destroyed_at = now()"), '23514', 'destroying drops the wrapped copy');
  assert.equal(await update("state = 'DESTROYED', destroyed_at = now(), destroy_reason = 'ACCOUNT_DELETED', wrapped_key = NULL, kek_version = NULL"), 'OK');
  assert.equal(await update("state = 'ACTIVE', destroyed_at = NULL, wrapped_key = 'wrapped', kek_version = 1"), 'BGN04', 'a destroyed key never comes back');
  // 0083: one hold per file of the holder, with its own wrap; identity fixed, releasing drops the wrap and is final.
  const hold = () => one(pool, "INSERT INTO catalog_key_holds(key_id, holder_user_id, holder_generation_id, holder_file_id, reason, wrapped_key, kek_version) VALUES ($1, 'u2', 'g2', 'cp-1', 'SAVED', 'held', 1)", [keyId]);
  assert.equal(await one(pool, "INSERT INTO catalog_key_holds(key_id, holder_user_id, holder_generation_id, holder_file_id, reason) VALUES ($1, 'u2', 'g2', 'cp-1', 'SAVED')", [keyId]), '23514', 'an ACTIVE hold carries its wrap');
  assert.equal(await hold(), 'OK');
  assert.equal(await hold(), '23505', 'one hold per file of the holder');
  const updateHold = (set) => one(pool, `UPDATE catalog_key_holds SET ${set} WHERE key_id = $1`, [keyId]);
  for (const set of ["holder_user_id = 'u3'", "holder_file_id = 'cp-2'", "reason = 'PURCHASED'", 'key_id = gen_random_uuid()']) assert.equal(await updateHold(set), 'BGN04', set);
  assert.equal(await updateHold("state = 'RELEASED', released_at = now()"), '23514', 'releasing drops the wrap');
  assert.equal(await one(pool, 'DELETE FROM catalog_file_keys WHERE key_id = $1', [keyId]), 'BGC02', 'an ACTIVE hold keeps the key');
  assert.equal(await updateHold("state = 'RELEASED', released_at = now(), wrapped_key = NULL, kek_version = NULL"), 'OK');
  assert.equal(await updateHold("state = 'ACTIVE', released_at = NULL, wrapped_key = 'held', kek_version = 1"), 'BGN04', 'a released hold never comes back');
  assert.equal(await one(pool, 'DELETE FROM catalog_file_keys WHERE key_id = $1', [keyId]), 'OK', 'destroyed and not held');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_key_holds')).rows[0].n, 0, 'released holds go with the key');
  assert.equal(await tx(pool, async (c) => {
    await c.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [hash]);
    await c.query('TRUNCATE catalog_file_keys CASCADE');
  }), 'BGC02', 'no TRUNCATE in a native environment');
}));

test('0053: a library moves to drawers when its CURRENT chat retires; then it writes only to live drawers and its chat stays frozen', () => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await seedUsers(pool);
  await nativeLibrary(pool, 'u1', 'v1', '-1001');
  await pool.query("INSERT INTO transport_drawer_families(family_id) VALUES ('A')");
  await pool.query("INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state) VALUES ('dr-open', 'A', '-1003000000001', 'master', 'OPEN')");
  const put = (chat, n, user = 'u1') => one(pool, "INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, status) VALUES ($1, $2, 'telegram', $3, $4, 'PRESENT')", [user, `m${n}`, chat, n]);
  assert.equal(await put('-1001', 1), 'OK', 'a file already in the private chat');
  assert.equal(await put('-1003000000001', 2), 'OK', 'the move copies it to a drawer while the chat is still CURRENT');

  // The move ends by retiring the CURRENT chat. From then on the library lives in drawers.
  assert.equal(await one(pool, "UPDATE catalog_library_chats SET state = 'RETIRED', retired_at = now() WHERE user_id = 'u1' AND state = 'CURRENT'"), 'OK');
  assert.equal(await put('-1001', 3), 'BGN04', 'the retired chat takes nothing new');
  assert.equal(await put('-1003000000001', 4), 'OK', 'drawers only');
  assert.equal(await one(pool, "UPDATE catalog_media_objects SET status = 'DELETING' WHERE object_id = 'm1'"), 'OK', 'rows in the retired chat stay valid');
  assert.equal(await one(pool, "UPDATE vaults SET telegram_chat_id = NULL WHERE user_id = 'u1'"), 'BGR03', 'the old chat stays on the vault as history');

  // A library created after Ola 2: a vault without a private chat and no library chat at all.
  await pool.query("INSERT INTO users(id, email) VALUES ('u3', 'u3@fake.invalid'), ('u4', 'u4@fake.invalid')");
  assert.equal(await one(pool, "INSERT INTO vaults(id, user_id) VALUES ('v3', 'u3'), ('v4', 'u4')"), 'OK', 'NULL chats do not collide');
  await nativeLibrary(pool, 'u3', 'v3', null);
  assert.equal(await put('-1003000000001', 5, 'u3'), 'OK');
  assert.equal(await put('-1009', 6, 'u3'), 'BGN04', 'no other chat');
  await pool.query("INSERT INTO catalog_chat_rebinds(rebind_id, user_id, vault_id, from_chat_id, to_chat_id) VALUES ('rb-1', 'u3', 'v3', '-1009', '-1008')");
  assert.equal(await one(pool, "UPDATE vaults SET telegram_chat_id = '-1008' WHERE user_id = 'u3'"), 'BGR03', 'a vault without a chat never gets one back');
  assert.equal(await one(pool, "UPDATE vaults SET telegram_chat_id = '-1007' WHERE user_id = 'u4'"), 'OK', 'a vault without a native library is not guarded, as before');
}));

test('0054: the door kind decides what a door may be; owner, id and kind are fixed', () => withDb(async (pool) => {
  await mig.applyMigrations(pool);
  await seedUsers(pool);
  await nativeLibrary(pool, 'u1', 'v1', '-1001');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM access_door_kinds')).rows[0].n, 6, 'seeded (catalog-doors.test.cjs compares the rows with DOOR_KINDS)');
  const doorId = (n) => `door-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  const token = (n) => crypto.createHash('sha256').update(`token-${n}`).digest('hex');
  const door = (n, kind, mode, tokenHash = null) => one(pool, "INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version) VALUES ('u1', $1, $2, $3, 'LISTEN', $4, $5)",
    [doorId(n), kind, mode, tokenHash, tokenHash && 1]); // 0060: un token nombra la versión de su clave
  assert.equal(await door(1, 'NOPE', 'OPEN'), '23503', 'unknown kind');
  for (const kind of ['PURCHASE', 'COWORK', 'INBOX']) assert.equal(await door(1, kind, 'OPEN', token(1)), 'BGN04', `${kind} admits only members`);
  for (const kind of ['PACK', 'LINK']) assert.equal(await door(1, kind, 'OPEN'), 'BGN04', `${kind} needs its token`);
  assert.equal(await door(1, 'INBOX', 'RESTRICTED'), 'OK');
  assert.equal(await door(2, 'LINK', 'OPEN', token(2)), 'OK');
  assert.equal(await door(3, 'PROFILE', 'OPEN'), 'OK', 'a PROFILE door is open and has no token');
  assert.equal(await door(4, 'PACK', 'RESTRICTED', token(2)), '23505', 'a token opens one door');
  const update = (n, set) => one(pool, `UPDATE access_doors SET ${set} WHERE door_id = $1`, [doorId(n)]);
  assert.equal(await update(1, "mode = 'OPEN'"), 'BGN04', 'the kind rules hold on update');
  assert.equal(await update(2, 'token_hash = NULL'), 'BGN04');
  assert.equal(await update(2, "kind = 'PROFILE', token_hash = NULL"), 'BGN04', 'kind is fixed');
  assert.equal(await update(2, "owner_user_id = 'u2'"), 'BGN04', 'owner is fixed');
  assert.equal(await update(2, `door_id = '${doorId(9)}'`), 'BGN04', 'id is fixed');
  assert.equal(await update(2, "state = 'REVOKED', revoked_at = now(), version = version + 1"), 'OK');
  const member = (userId, emailHash) => one(pool, "INSERT INTO access_door_members(owner_user_id, door_id, member_user_id, member_email_hash) VALUES ('u1', $1, $2, $3)", [doorId(1), userId, emailHash]);
  assert.equal(await member('u2', null), 'OK');
  assert.equal(await member('u2', null), '23505', 'one row per account');
  assert.equal(await member(null, token(9)), 'OK');
  assert.equal(await member(null, token(9)), '23505', 'one row per e-mail hash');
  assert.equal(await member('u3', token(8)), '23514', 'an account or an e-mail hash, not both');
}));

test('0055: a part verified after the migration carries its provider document; parts verified before it stay valid', () => withDb(async (pool) => {
  const all = mig.listMigrations();
  await mig.applyMigrations(pool, all.filter((m) => m.version < '0055'));
  await seedUsers(pool);
  await nativeLibrary(pool, 'u1', 'v1', '-1001');
  await pool.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, manual_rank, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
    VALUES ('u1', 'g1', 'b-1', 'ACTIVE', 1, '{}', encode(sha256(convert_to('{}', 'UTF8')), 'hex'), 2, 'Untitled', 'untitled', '', '', '', 0)`);
  await pool.query(`INSERT INTO catalog_transfer_operations(user_id, operation_id, generation_id, authority_era, authority_epoch, kind, idempotency_key, request_hash, intent_json, beat_id, chat_id, sender_id)
    VALUES ('u1', 'top-1', 'g1', gen_random_uuid(), 1, 'IMPORT', 'idem-1', $1, '{}', 'b-1', '-1001', 'Bot20')`, [hash]);
  const part = (i, state, documentId) => one(pool, `INSERT INTO catalog_operation_parts(user_id, operation_id, part_key, slot_key, role, part_index, declared_size, random_id, sender_id, chat_id,
      dispatch_state, receipt_json, provider_message_id, provider_document_id, verified_at, verified_size)
    VALUES ('u1', 'top-1', $1, 'FILES:' || $2, 'WAV', 0, 10, $3, 'Bot20', '-1001', $4, CASE WHEN $4 = 'PENDING' THEN NULL ELSE '{}' END, CASE WHEN $4 = 'PENDING' THEN NULL ELSE 7 END, $5,
      CASE WHEN $4 = 'VERIFIED' THEN now() END, CASE WHEN $4 = 'VERIFIED' THEN 10 END)`, [`p${i}`, String(i), String(i + 1), state, documentId]);
  assert.equal(await part(0, 'VERIFIED', null), 'OK', 'before 0055 a verified part could lack its document');
  await mig.applyMigrations(pool, all);
  assert.equal(await part(1, 'VERIFIED', null), '23514', 'a new verified part needs its document');
  assert.equal(await part(2, 'VERIFIED', '555'), 'OK');
  assert.equal(await part(3, 'RECEIPT', null), 'OK', 'a receipt may still come without a document');
  assert.equal(await part(4, 'PENDING', null), 'OK');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog_operation_parts WHERE part_key = 'p0'")).rows[0].n, 1, 'the old row was not rejected');
}));
