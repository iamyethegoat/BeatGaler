'use strict';
// T19-N — Backup/restore PostgreSQL contra PostgreSQL efimero y proveedor Telegram FAKE (node scripts/catalog-check.cjs integration). NATIVO s11 / TAREAS T19:
// backup en A, purge posterior, restore aislado con restore_hold + epoca+1, journal externo, bytes, backup corrupto/ausente, proveedor inaccesible,
// restore previo a la activacion (STOP-DATA). FAKE/LAB: no es G4 ni evidencia de proveedor real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const db = require('../helpers/catalog-test-db.cjs');
const { DRAWER_CHAT, seedDrawer, testFileKeys, testKeyring, keyedOperations } = require('../helpers/catalog-file-keys.cjs'); // Ola 2: cajones y claves de prueba
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const operations = require('../../catalog/operations.js');
const queries = require('../../catalog/queries.js');
const commands = require('../../catalog/commands.js');
const { createCatalogWorker } = require('../../catalog/worker.js');
const g = require('../../catalog/transport-gateway.js');
const telegramOp = require('../../operator/telegram-file-io.js');
const { createDirectSeeder } = require('../helpers/catalog-direct-seeder.cjs'); // E77: los archivos se siembran como el navegador (Direct B)
const mediaMod = require('../../catalog/media.js');
const purgeMod = require('../../catalog/purge.js');
const backupMod = require('../../catalog/backup.js');
const journalMod = require('../../catalog-deletion-journal.js');
const { createFakeTelegramServer } = require('../helpers/catalog-fake-mtproto.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const H = crypto.createHash('sha256').update('x').digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-t19-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

async function withDb(fn, { max = 10 } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    await seedDrawer(pool);
    return await fn(pool, h);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
function modules(pool, { server = createFakeTelegramServer(), journal = journalMod.createMemoryDeletionJournal(), gatewayWrap = (x) => x } = {}) {
  const a = auth(pool);
  const client = server.session({ selfId: '20' });
  const gateway = gatewayWrap({ ...telegramOp.createOperatorTelegram({ client, sdk, senderId: '20', botId: 'Bot20', resolvePeer: async (chatId) => ({ peer: peerOf(chatId), channel: true }) }), client });
  const ops = keyedOperations(operations, { pool, authority: a, resolveAccess: async () => ({ maxBeats: null }) });
  const q = queries.createCatalogQueries({ pool, authority: a, cursorKeys: [{ kid: 'k', secret: crypto.randomBytes(32) }] });
  const cmd = commands.createCatalogCommands({ pool, authority: a });
  const transport = createDirectSeeder({ pool, authority: a, operations: ops, browser: gateway });
  const purge = purgeMod.createCatalogPurge({ pool, authority: a, gateway, journal });
  const media = mediaMod.createCatalogMedia({ pool, authority: a, fileKeys: testFileKeys() });
  const worker = createCatalogWorker({ pool, operations: ops, queries: q, commands: cmd, transport: gateway, purge, owner: 'w', options: { globalConcurrency: 2, renewEveryMs: 100_000, stepsPerClaim: 4 } });
  return { a, pool, ops, q, cmd, gateway, transport, worker, purge, media, server, journal, client };
}
async function nativeLibrary(pool, { cleanup = true, hold = false } = {}) {
  const id = `u${++seq}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, `${id}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${id}`, id, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${id}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId: id })).context;
  // flags de propietario (T24): en el laboratorio se fijan directamente y se etiquetan como tales
  await pool.query('UPDATE catalog_libraries SET cleanup_enabled = $2, restore_hold = $3 WHERE user_id = $1', [id, cleanup, hold]);
  return { userId: id, era: ctx.authority_era, epoch: ctx.authority_epoch, generationId: ctx.generation_id, chatId: `-100${seq}` };
}
const hdrOf = (lib) => ({ userId: lib.userId, era: lib.era, epoch: lib.epoch });
const part = (k, bytes, idx = 0, slot = 'MASTER', role = 'MASTER') => ({ partKey: k, slotKey: slot, role, partIndex: idx, size: bytes.length, sha256: sha(bytes), filename: `${k}.bin`, mime: 'application/octet-stream' });
// Importa un beat con N partes MASTER a través del transporte real (gateway fake) y lo confirma; devuelve beatId y fileId.
async function importBeat(m, lib, name, sizes) {
  const hdr = hdrOf(lib); const bytes = sizes.map((n, i) => Buffer.alloc(n, 65 + i));
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT', parts: bytes.map((b, i) => part(`m${i}`, b, i)), metadata: { name } } });
  for (const [i, b] of bytes.entries()) { const cap = await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: `m${i}` }); assert.equal((await m.transport.uploadPart({ ...hdr, token: cap.token, stream: Readable.from([b]), contentLength: b.length })).status, 200); }
  await drain(m.worker, m.pool, lib, { kinds: ['TRANSFER_VERIFY'] });
  assert.equal((await m.ops.commitOperation({ ...hdr, operationId: op.operationId })).status, 200);
  const fileId = (await m.pool.query("SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'MASTER'", [lib.userId, op.beatId])).rows[0].file_id;
  return { beatId: op.beatId, fileId, operationId: op.operationId };
}
async function drain(worker, pool, lib, { kinds = null, rounds = 60 } = {}) {
  for (let i = 0; i < rounds; i++) {
    await pool.query("UPDATE catalog_jobs SET next_attempt_at = now() WHERE user_id = $1 AND state = 'QUEUED'", [lib.userId]);
    await worker.runOnce({ kinds });
    const pending = (await pool.query(`SELECT count(*)::int AS n FROM catalog_jobs WHERE user_id = $1 AND state IN ('QUEUED', 'LEASED')${kinds ? ' AND kind = ANY($2::text[])' : ''}`, kinds ? [lib.userId, kinds] : [lib.userId])).rows[0].n;
    if (pending === 0) return i + 1;
  }
  return rounds;
}
const counts = async (pool, uid) => (await pool.query('SELECT active_count::int AS active, trash_count::int AS trash, purging_count::int AS purging, pending_count::int AS pending FROM catalog_libraries WHERE user_id = $1', [uid])).rows[0];
const beatState = async (pool, uid, beatId) => (await pool.query('SELECT state FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [uid, beatId])).rows[0]?.state ?? null;
const objects = async (pool, uid) => (await pool.query('SELECT object_id, status FROM catalog_media_objects WHERE user_id = $1 ORDER BY object_id', [uid])).rows;
const purgeObjects = async (pool, uid, purgeId) => (await pool.query('SELECT object_id, status, block_reason, attempts, journal_ref IS NOT NULL AS journaled FROM catalog_purge_objects WHERE user_id = $1 AND purge_id = $2 ORDER BY object_id', [uid, purgeId])).rows;
const trashAll = async (m, lib, beatIds) => { const rows = (await m.pool.query('SELECT beat_id, version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = ANY($2::text[])', [lib.userId, beatIds])).rows; await m.cmd.trashBeats({ ...hdrOf(lib), idempotencyKey: key(), items: rows.map((r) => ({ beatId: r.beat_id, expectedVersion: r.v })) }); };
const rejects = (p, code, extra = () => true) => assert.rejects(p, (e) => { assert.equal(e.code, code, `código esperado ${code}, recibido ${e.code}: ${e.message}`); return extra(e); });

// Destino de restore: instancia aislada, migrada y VACÍA (sin la activación ni el bot que añade withDb).
async function withTarget(fn) {
  const h = await db.createCatalogTestDb(); const pool = new Pool({ ...h.config, max: 6 });
  try { await mig.applyMigrations(pool); return await fn(pool, h); } finally { await pool.end(); await h.cleanup(); }
}
const gwRandom = () => require('../../catalog/transport-gateway.js').newRandomId();
const bkOf = (pool) => backupMod.createCatalogBackup({ pool });
const tableCount = async (pool, t) => (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;

// Escenario común: A (ACTIVE), B (en papelera) y C (ACTIVE) en origen; backup en A; después se trashea C y se purga TODO (B y C) con journal.
async function scenario(src, { store = backupMod.createMemoryBackupStore() } = {}) {
  const lib = await nativeLibrary(src); const m = modules(src); const hdr = hdrOf(lib);
  const A = await importBeat(m, lib, 'A', [3000, 1500]); const B = await importBeat(m, lib, 'B', [800]); const C = await importBeat(m, lib, 'C', [700]);
  await trashAll(m, lib, [B.beatId]);
  const op = await m.ops.createOperation({ ...hdr, idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('m0', Buffer.alloc(100, 7))], metadata: { name: 'pending' } } });
  await m.transport.issueUploadCapability({ ...hdr, operationId: op.operationId, partKey: 'm0' }); // capacidad viva al hacer el backup
  const bk = bkOf(src);
  const t0 = Date.now(); const made = await bk.createBackup({ store, backupId: 'bkA' }); const backupMs = Date.now() - t0;
  // ---- después de A ----
  const D = await importBeat(m, lib, 'D', [400]);
  await trashAll(m, lib, [C.beatId]);
  const p = await m.purge.requestPurge({ ...hdr, idempotencyKey: 'purge-after-A' });
  await drain(m.worker, m.pool, lib);
  assert.equal((await m.purge.getPurge({ userId: lib.userId, purgeId: p.purgeId })).status, 'PURGED');
  assert.ok((await m.journal.list(lib.userId)).length >= 2, 'journal externo posterior a A');
  return { lib, m, A, B, C, D, store, bk, made, backupMs, hdr };
}

test('backup en A → purge posterior → restore aislado: estado de A, restore_hold + época+1, capacidades revocadas, workers apagados, época vieja rechazada', () => withDb(async (src) => {
  const S = await scenario(src);
  assert.equal(S.made.activated, true);
  assert.equal((await S.bk.verifyBackup({ store: S.store, backupId: 'bkA' })).ok, true);
  await withTarget(async (dst) => {
    const dbk = bkOf(dst);
    const r = await dbk.restoreBackup({ store: S.store, backupId: 'bkA', restoreId: 'rs1' });
    assert.equal(r.status, 'HELD'); assert.equal(r.librariesEpochBumped, 1); assert.ok(r.rows > 0);
    assert.equal(await beatState(dst, S.lib.userId, S.D.beatId), null, 'D es posterior a A');
    assert.deepEqual([await beatState(dst, S.lib.userId, S.C.beatId), await beatState(dst, S.lib.userId, S.B.beatId)], ['ACTIVE', 'TRASH']);
    assert.ok((await objects(dst, S.lib.userId)).every((o) => o.status === 'PRESENT'), 'restore no marca DELETED ni infiere nada');
    const lib = (await dst.query('SELECT authority_epoch::text AS e, restore_hold FROM catalog_libraries WHERE user_id = $1', [S.lib.userId])).rows[0];
    assert.deepEqual([lib.e, lib.restore_hold], [String(Number(S.lib.epoch) + 1), true]);
    assert.equal((await dst.query("SELECT count(*)::int AS n FROM catalog_transfer_capabilities WHERE status IN ('ISSUED', 'REDEEMED')")).rows[0].n, 0);
    assert.equal((await dst.query("SELECT count(*)::int AS n FROM catalog_transfer_capabilities WHERE status = 'CONSUMED' AND outcome = 'UNCERTAIN' AND last_error = 'RESTORE'")).rows[0].n, 1, 'el ticket directo en curso queda incierto (sin reenvío)');
    const m2 = modules(dst, { server: S.m.server, journal: S.m.journal });
    await assert.rejects(m2.ops.createOperation({ ...S.hdr, idempotencyKey: key(), intent: { kind: 'IMPORT', parts: [part('x', Buffer.alloc(100, 1))], metadata: { name: 'old-client' } } }), (e) => { assert.match(String(e.code), /EPOCH|STALE|AUTHORITY/, `código inesperado ${e.code}`); return true; });
    await dst.query("INSERT INTO catalog_jobs(job_id, user_id, kind, payload_json) VALUES ('held-job', $1, 'OPERATION_STEP', '{}')", [S.lib.userId]);
    assert.deepEqual(await m2.ops.claimJobs({ owner: 'w' }), [], 'workers apagados mientras la corrida está HELD');
    assert.deepEqual((await dbk.openRuns()).map((x) => x.status), ['HELD']);
    await assert.rejects(dbk.releaseRestoreHold({ purge: m2.purge, userId: S.lib.userId }), (e) => e.code === 'RESTORE_NOT_RECONCILED');
    await rejects(dbk.restoreBackup({ store: S.store, backupId: 'bkA', restoreId: 'rs2' }), 'RESTORE_TARGET_NOT_EMPTY');
    console.log(`T19 LAB métricas: backupMs=${S.backupMs} rows=${r.rows} tablas=${r.tables} verifyMs=${r.timings.verifyMs} restoreTotalMs=${r.timings.totalMs}`);
  });
}));

test('reconciliación del journal: B (papelera)=DELETED_CONFIRMED; C (ACTIVE en A)=UNRECOVERABLE bloquea; con copia verificada→BYTES_RESTORED→RECONCILED; bytes alterados=BYTES_MISMATCH', () => withDb(async (src) => {
  const S = await scenario(src);
  await withTarget(async (dst) => {
    const dbk = bkOf(dst); await dbk.restoreBackup({ store: S.store, backupId: 'bkA', restoreId: 'rs1' });
    const m2 = modules(dst, { server: S.m.server, journal: S.m.journal });
    const rec = await dbk.reconcileRestore({ restoreId: 'rs1', journal: S.m.journal, gateway: m2.gateway, reader: m2.gateway });
    const kinds = (await dst.query('SELECT kind FROM catalog_restore_findings WHERE restore_id = $1', ['rs1'])).rows.map((r) => r.kind);
    assert.equal(rec.status, 'BLOCKED');
    assert.ok(kinds.includes('DELETED_CONFIRMED') && kinds.includes('UNRECOVERABLE'), kinds.join(','));
    const objs = await objects(dst, S.lib.userId);
    assert.ok(objs.some((o) => o.status === 'DELETED') && objs.some((o) => o.status === 'PRESENT'), 'el objeto de C no se marca presente ni borrado');
    assert.deepEqual((await dbk.openRuns()).map((x) => x.status), ['BLOCKED']);
    assert.deepEqual(await m2.ops.claimJobs({ owner: 'w' }), []);
    await assert.rejects(dbk.releaseRestoreHold({ purge: m2.purge, userId: S.lib.userId }), (e) => e.code === 'RESTORE_NOT_RECONCILED');
    assert.equal((await dst.query('SELECT restore_hold FROM catalog_libraries WHERE user_id = $1', [S.lib.userId])).rows[0].restore_hold, true);
    const cBytes = Buffer.alloc(700, 65); // importBeat(C): 700 bytes de 'A'
    const wrong = await dbk.reconcileRestore({ restoreId: 'rs1', journal: S.m.journal, gateway: m2.gateway, reader: m2.gateway, checkBytes: false, recoverBytes: async () => { const s = await m2.gateway.sendPart({ operationId: 'rsbad', partKey: 'p0', randomId: gwRandom(), chatId: S.lib.chatId, file: { name: 'c.bin', buffer: Buffer.alloc(700, 66) }, mimeType: 'application/octet-stream', fileName: 'c.bin' }); return { chatId: S.lib.chatId, messageId: s.messageId }; } });
    assert.equal(wrong.status, 'BLOCKED', 'una copia con hash distinto no se acepta');
    const recoverBytes = async ({ sha256 }) => {
      if (sha(cBytes) !== sha256) return null;
      const s = await m2.gateway.sendPart({ operationId: 'rsrec', partKey: 'p0', randomId: gwRandom(), chatId: S.lib.chatId, file: { name: 'c.bin', buffer: cBytes }, mimeType: 'application/octet-stream', fileName: 'c.bin' });
      return { chatId: S.lib.chatId, messageId: s.messageId };
    };
    const rec2 = await dbk.reconcileRestore({ restoreId: 'rs1', journal: S.m.journal, gateway: m2.gateway, reader: m2.gateway, recoverBytes });
    assert.equal(rec2.status, 'RECONCILED', JSON.stringify(rec2.blocking));
    assert.deepEqual(await dbk.openRuns(), []);
    await dst.query("INSERT INTO catalog_jobs(job_id, user_id, kind, payload_json) VALUES ('free-job', $1, 'OPERATION_STEP', '{}')", [S.lib.userId]);
    const claimed = await m2.ops.claimJobs({ owner: 'w' }); assert.ok(claimed.length >= 1 && claimed.some((j) => j.jobId === 'free-job'), 'reconciliada: los workers pueden reclamar (incluidos jobs restaurados)');
    const era = (await dst.query('SELECT authority_era::text AS e FROM catalog_libraries WHERE user_id = $1', [S.lib.userId])).rows[0].e;
    const rel = await dbk.releaseRestoreHold({ purge: m2.purge, userId: S.lib.userId, era, epoch: String(Number(S.lib.epoch) + 1) }).catch((e) => e);
    assert.ok(rel.restoreHold === false || rel.code === 'RESTORE_HOLD_PENDING', `release: ${rel.code || JSON.stringify(rel)}`);
    const ok = await dbk.verifyBytes({ reader: m2.gateway });
    assert.deepEqual([ok.mismatches.length, ok.missing.length], [0, 0]); assert.ok(ok.checked >= 3 && ok.ok === ok.checked);
    S.m.server.truncateDocument(S.m.server.messages().find((x) => x.size === 3000).id, 2900);
    await dst.query("INSERT INTO catalog_restore_runs(restore_id, backup_id, manifest_sha256, source_taken_at, status, libraries_epoch_bumped) VALUES ('rs-bytes', 'bkA', $1, now(), 'HELD', 0)", [sha('x')]);
    const bad = await dbk.reconcileRestore({ restoreId: 'rs-bytes', journal: S.m.journal, gateway: m2.gateway, reader: m2.gateway });
    assert.equal(bad.status, 'BLOCKED'); assert.equal(bad.bytes.mismatches.length, 1);
  });
}));

test('proveedor Telegram inaccesible: sin ausencia probada no se concluye nada (PROVIDER_UNREACHABLE bloquea); verifyBytes propaga el fallo; al recuperarse reconcilia', () => withDb(async (src) => {
  const S = await scenario(src);
  await withTarget(async (dst) => {
    const dbk = bkOf(dst); await dbk.restoreBackup({ store: S.store, backupId: 'bkA', restoreId: 'rs1' });
    const m2 = modules(dst, { server: S.m.server, journal: S.m.journal });
    const boom = async () => { throw Object.assign(new Error('timeout'), { code: 'PROVIDER_TIMEOUT', transient: true }); };
    const down = { ...m2.gateway, probeAbsence: boom, downloadPart: boom };
    const r = await dbk.reconcileRestore({ restoreId: 'rs1', journal: S.m.journal, gateway: down, checkBytes: false });
    assert.equal(r.status, 'BLOCKED'); assert.ok(r.blocking.length >= 1 && r.blocking.every((b) => b.kind === 'PROVIDER_UNREACHABLE'));
    assert.ok((await objects(dst, S.lib.userId)).every((o) => o.status === 'PRESENT'), 'nada cambia sin pruebas');
    await assert.rejects(dbk.verifyBytes({ reader: down }), (e) => e.code === 'PROVIDER_TIMEOUT');
    const again = await dbk.reconcileRestore({ restoreId: 'rs1', journal: S.m.journal, gateway: m2.gateway, reader: m2.gateway, checkBytes: false });
    assert.ok(again.blocking.length >= 1 && again.blocking.every((b) => b.kind === 'UNRECOVERABLE'), 'recuperado el proveedor solo queda C');
  });
}));

test('backup corrupto o ausente: se rechaza ANTES de tocar el destino (BACKUP_CORRUPT / BACKUP_MISSING)', () => withDb(async (src) => {
  const S = await scenario(src);
  const find = (st, suffix) => [...st.files.keys()].find((x) => x.endsWith(suffix));
  const damage = {
    'byte volteado': (st) => { const k = find(st, 'catalog_beats.ndjson'); const b = Buffer.from(st.files.get(k)); b[10] ^= 1; st.files.set(k, b); return 'BACKUP_CORRUPT'; },
    'tabla truncada': (st) => { const k = find(st, 'catalog_media_objects.ndjson'); st.files.set(k, st.files.get(k).subarray(0, 20)); return 'BACKUP_CORRUPT'; },
    'tabla ausente': (st) => { st.files.delete(find(st, 'catalog_part_locations.ndjson')); return 'BACKUP_MISSING'; },
    'manifiesto ausente': (st) => { st.files.delete('bkA/manifest.json'); return 'BACKUP_MISSING'; },
    'manifiesto alterado': (st) => { st.files.set('bkA/manifest.json', Buffer.from(st.files.get('bkA/manifest.json').toString().replace('"rows": ', '"rows": 1'))); return 'BACKUP_CORRUPT'; },
  };
  for (const [label, fn] of Object.entries(damage)) {
    const store = backupMod.createMemoryBackupStore(); for (const [k, v] of S.store.files) store.files.set(k, Buffer.from(v));
    const code = fn(store);
    await withTarget(async (dst) => {
      await assert.rejects(bkOf(dst).restoreBackup({ store, backupId: 'bkA' }), (e) => { assert.equal(e.code, code, label); return true; });
      assert.equal(await tableCount(dst, 'catalog_libraries'), 0, `${label}: destino intacto`);
      assert.equal(await tableCount(dst, 'catalog_restore_runs'), 0);
    });
  }
}));

test('STOP-DATA: backup previo a la activación no se restaura; esquema distinto rechazado; backup por archivos hace roundtrip', () => withDb(async (src) => {
  const S = await scenario(src);
  const store = backupMod.createMemoryBackupStore(); for (const [k, v] of S.store.files) store.files.set(k, Buffer.from(v));
  const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
  const m = JSON.parse(store.files.get('bkA/manifest.json').toString()); delete m.manifest_sha256; m.activation = null;
  m.manifest_sha256 = sha(canon(m)); store.files.set('bkA/manifest.json', Buffer.from(JSON.stringify(m)));
  await withTarget(async (dst) => {
    await assert.rejects(bkOf(dst).restoreBackup({ store, backupId: 'bkA' }), (e) => { assert.equal(e.code, 'RESTORE_BEFORE_ACTIVATION'); return true; });
    assert.equal(await tableCount(dst, 'catalog_libraries'), 0);
  });
  const h = await db.createCatalogTestDb(); const dst = new Pool({ ...h.config, max: 4 });
  try {
    await mig.applyMigrations(dst, mig.listMigrations().slice(0, -1));
    await assert.rejects(bkOf(dst).restoreBackup({ store: S.store, backupId: 'bkA' }), (e) => e.code === 'RESTORE_SCHEMA_MISMATCH');
  } finally { await dst.end(); await h.cleanup(); }
  const fstore = backupMod.createFileBackupStore({ dir: path.join(TMP, 'bk-files') });
  await S.bk.createBackup({ store: fstore, backupId: 'bkF' });
  await withTarget(async (dst2) => {
    const r = await bkOf(dst2).restoreBackup({ store: fstore, backupId: 'bkF' });
    assert.equal(await tableCount(dst2, 'catalog_beats'), await tableCount(src, 'catalog_beats'), 'backup posterior: incluye D y el estado post-purge');
    assert.ok(r.rows > 0);
  });
}));

// Ola 2 · S9 — cajones, arriendos de sesión, auditoría de membresía y puertas.
const OLA2_TABLES = ['transport_drawer_families', 'transport_drawers', 'transport_drawer_members', 'direct_session_leases', 'drawer_membership_events',
  'access_door_kinds', 'access_doors', 'access_door_beats', 'access_door_members', 'access_door_requests'];
test('Ola 2: cajones, arriendos y puertas entran en el backup; tras restaurar los arriendos vivos caducan; la semilla distinta da RESTORE_SEED_MISMATCH', () => withDb(async (src) => {
  const lib = await nativeLibrary(src); const m = modules(src);
  await src.query("INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights, verified_at) VALUES ('dr-test', 'Bot20', 'ACTIVE', 'POST_ONLY', now())");
  const A = await importBeat(m, lib, 'A', [900]);
  const lease = { ACTIVE: `ds-${crypto.randomUUID()}`, RESERVED: `ds-${crypto.randomUUID()}`, RELEASED: `ds-${crypto.randomUUID()}` };
  for (const [status, id] of Object.entries(lease)) {
    await src.query(`INSERT INTO direct_session_leases(session_id, user_id, web_session_hash, bot_id, family_id, status, expires_at, released_at)
      VALUES ($1, $2, $3, 'Bot20', 'A', $4, now() + interval '10 minutes', $5)`, [id, lib.userId, sha('web-session'), status, status === 'RELEASED' ? new Date() : null]);
  }
  await src.query("INSERT INTO drawer_membership_events(drawer_id, bot_id, kind, detail) VALUES ('dr-test', 'Bot20', 'MISSING', 'lab')");
  const doorId = `door-${crypto.randomUUID()}`;
  await src.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, token_hash, token_kek_version) VALUES ($1, $2, 'LINK', 'OPEN', $3, 1)", [lib.userId, doorId, sha('door-token')]);
  await src.query('INSERT INTO access_door_beats(owner_user_id, door_id, beat_id) VALUES ($1, $2, $3)', [lib.userId, doorId, A.beatId]);
  await src.query("INSERT INTO access_door_members(owner_user_id, door_id, member_user_id) VALUES ($1, $2, 'u-friend')", [lib.userId, doorId]);
  await src.query("INSERT INTO access_door_requests(owner_user_id, idempotency_key, request_hash, result_json) VALUES ($1, 'k-door', $2, '{}')", [lib.userId, sha('request')]);

  // verify-bytes lee cada parte con un bot miembro ACTIVE del cajón (SQL), no con el bot del vault.
  const { createOperatorReader } = require('../../../scripts/backup/verify-bytes.cjs');
  const opened = [];
  const reader = createOperatorReader({ pool: src, sdk, clientProvider: { open: async (botId) => { opened.push(botId); return { client: m.client, telegramUserId: '20' }; } } });
  const bytes = await bkOf(src).verifyBytes({ reader, userId: lib.userId });
  assert.deepEqual([bytes.checked, bytes.ok, bytes.mismatches.length, bytes.missing.length, opened], [1, 1, 0, 0, ['Bot20']]);
  await src.query("UPDATE transport_drawer_members SET state = 'MISSING' WHERE drawer_id = 'dr-test'");
  await rejects(bkOf(src).verifyBytes({ reader: createOperatorReader({ pool: src, sdk, clientProvider: { open: async () => assert.fail('sin miembro ACTIVE no se abre ningún bot') } }), userId: lib.userId }), 'CHAT_BOT_UNRESOLVED');
  await src.query("UPDATE transport_drawer_members SET state = 'ACTIVE' WHERE drawer_id = 'dr-test'");

  const store = backupMod.createMemoryBackupStore();
  await bkOf(src).createBackup({ store, backupId: 'bkO2' });
  const names = JSON.parse(store.files.get('bkO2/manifest.json').toString()).tables.map((t) => t.name);
  // 0084: su archivo de elecciones de descarga entra por el prefijo catalog_ (vacío en una base nacida después de 0084).
  for (const t of [...OLA2_TABLES, 'transport_bots', 'catalog_access_0084_archive']) assert.ok(names.includes(t), `${t} entra en el backup`);
  assert.deepEqual(backupMod.SEEDED_TABLES, ['access_door_kinds']);
  const countsOf = async (pool) => Object.fromEntries(await Promise.all(OLA2_TABLES.map(async (t) => [t, await tableCount(pool, t)])));
  const want = await countsOf(src);
  await withTarget(async (dst) => {
    const r = await bkOf(dst).restoreBackup({ store, backupId: 'bkO2', restoreId: 'rsO2' });
    assert.equal(r.status, 'HELD');
    assert.deepEqual(await countsOf(dst), want, 'mismas filas; la semilla de access_door_kinds no se carga dos veces');
    const statuses = Object.fromEntries((await dst.query('SELECT session_id, status FROM direct_session_leases')).rows.map((x) => [x.session_id, x.status]));
    assert.deepEqual(statuses, { [lease.ACTIVE]: 'EXPIRED', [lease.RESERVED]: 'EXPIRED', [lease.RELEASED]: 'RELEASED' }, 'ninguna sesión de antes del backup sigue viva');
    assert.deepEqual((await dst.query("SELECT state FROM transport_drawers WHERE drawer_id = 'dr-test'")).rows, [{ state: 'OPEN' }]);
    await dst.query("INSERT INTO drawer_membership_events(drawer_id, bot_id, kind) VALUES ('dr-test', 'Bot20', 'READDED')"); // la identidad sigue tras restaurar
    assert.equal((await dst.query("SELECT count(*)::int AS n FROM access_door_beats WHERE door_id = $1", [doorId])).rows[0].n, 1);
  });
  const changes = {
    'fila cambiada': "UPDATE access_door_kinds SET priority = 99 WHERE kind = 'PROFILE'",
    'fila de más': "INSERT INTO access_door_kinds(kind, priority, scope, restricted_only, needs_token, grants_all_files, introduced_in) VALUES ('GIFT', 70, 'ITEMS', true, false, false, '0099')",
  };
  for (const [label, change] of Object.entries(changes)) {
    await withTarget(async (dst) => {
      await dst.query(change);
      await assert.rejects(bkOf(dst).restoreBackup({ store, backupId: 'bkO2' }), (e) => { assert.equal(e.code, 'RESTORE_SEED_MISMATCH', label); assert.equal(e.detail.table, 'access_door_kinds'); return true; });
      assert.equal(await tableCount(dst, 'catalog_libraries'), 0, `${label}: destino intacto`);
      assert.equal(await tableCount(dst, 'direct_session_leases'), 0);
      assert.equal(await tableCount(dst, 'catalog_restore_runs'), 0);
    });
  }
}));

// Ola 5 · S9: las copias guardadas viajan con sus retenciones de clave; las tablas social_* quedan fuera del backup.
test('Ola 5: copias guardadas, peticiones y retenciones entran en el backup; tras restaurar la copia sigue abriendo con su clave; social_* fuera', () => withDb(async (src) => {
  const { buildDoors } = require('../../catalog/shared-media.js');
  const { createSavedCopies } = require('../../catalog/saved-copies.js');
  const { createInbox } = require('../../social/inbox.js');
  const A = await nativeLibrary(src); const V = await nativeLibrary(src); const m = modules(src);
  const beat = await importBeat(m, A, 'Shared', [900]);
  const { shares } = buildDoors({ enabled: true, pool: src, authority: m.a, fileKeys: testFileKeys(), keyring: testKeyring(), resolveAccess: async () => ({}) });
  await src.query("INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, $2, 'PRIVATE')", [A.userId, beat.beatId]);
  // Ola 3: el enlace lo crea share-store; el token sale de su ruta /l/<token>.
  const link = { doorToken: (await shares.linkForBeat({ ...hdrOf(A), idempotencyKey: key(), beatId: beat.beatId })).link.path.split('/').pop() };
  const copies = createSavedCopies({ pool: src, authority: m.a, fileKeys: testFileKeys(), resolveAccess: async () => ({ maxBeats: null }), inbox: createInbox({ pool: src }) });
  const saved = await copies.saveCopy({ ...hdrOf(V), idempotencyKey: key(), ownerId: A.userId, beatId: beat.beatId, doorToken: link.doorToken });
  const copyFile = (await src.query("SELECT file_id FROM catalog_current_files WHERE user_id = $1 AND beat_id = $2 AND slot_key = 'MASTER'", [V.userId, saved.beatId])).rows[0].file_id;
  const before = await m.media.issueAccess({ userId: V.userId, fileId: copyFile });
  assert.ok((await tableCount(src, 'social_notifications')) > 0, 'the save left a notice (social_*)');

  const store = backupMod.createMemoryBackupStore();
  await bkOf(src).createBackup({ store, backupId: 'bkO5' });
  const names = JSON.parse(store.files.get('bkO5/manifest.json').toString()).tables.map((t) => t.name);
  const OLA5 = ['catalog_beat_copies', 'catalog_copy_requests', 'catalog_key_holds'];
  for (const t of OLA5) assert.ok(names.includes(t), `${t} entra en el backup`);
  assert.deepEqual(names.filter((t) => t.startsWith('social_')), [], 'social_* stays outside the catalog backup');
  const want = Object.fromEntries(await Promise.all(OLA5.map(async (t) => [t, await tableCount(src, t)])));
  assert.deepEqual(want, { catalog_beat_copies: 1, catalog_copy_requests: 1, catalog_key_holds: 1 });
  await withTarget(async (dst) => {
    assert.equal((await bkOf(dst).restoreBackup({ store, backupId: 'bkO5', restoreId: 'rsO5' })).status, 'HELD');
    assert.deepEqual(Object.fromEntries(await Promise.all(OLA5.map(async (t) => [t, await tableCount(dst, t)]))), want);
    assert.equal(await tableCount(dst, 'social_notifications'), 0);
    const after = await mediaMod.createCatalogMedia({ pool: dst, authority: auth(dst), fileKeys: testFileKeys() }).issueAccess({ userId: V.userId, fileId: copyFile });
    assert.deepEqual([after.encryption.keyId, after.encryption.key], [before.encryption.keyId, before.encryption.key], 'the restored hold still opens the copy');
  });
}));

// Ola 6 · S9: el historial y Cowork viajan en el backup. La amistad (social_*) no, así que la postura del restore (y la de una copia física
// adoptada) cierra todo permiso con su puerta y deja constancia; una operación delegada en vuelo queda FAILED (COWORK_CLOSED) y nunca se
// instala, ni siquiera cuando los workers vuelven tras reconciliar. El historial sigue restaurando y abriendo, con evidencia de bytes.
test('Ola 6 · S9: historial y Cowork entran en el backup; restore y adopción cierran permisos, puertas y operaciones delegadas en vuelo; el historial sigue restaurando y abriendo con sus bytes', () => withDb(async (src) => {
  const graph = require('../../social/graph');
  const { createInbox } = require('../../social/inbox.js');
  const { createCowork } = require('../../catalog/cowork');
  const { createCoworkEdits } = require('../../catalog/cowork-edits');
  const { createCoworkRatings } = require('../../catalog/cowork-ratings');
  const { createFolders } = require('../../catalog/folders');
  const { createHistory } = require('../../catalog/history');
  const { createHistoryMedia } = require('../../catalog/history-media');
  const { createLibraryTx } = require('../../catalog/library-tx.js');
  const { buildDoors } = require('../../catalog/shared-media.js');
  const { createCatalogDirect } = require('../../catalog/direct.js');
  const { catalogLimits } = require('../../access-runtime.js');
  const { testDrawers, keyedIntent, TEST_SESSION } = require('../helpers/catalog-file-keys.cjs');
  const catalogConfig = { historyEnabled: true, coworkEnabled: true };
  const resolveAccess = async () => catalogLimits(null);
  // Las piezas de Cowork sobre una base (origen o destino): puertas, permisos, ediciones y operaciones delegadas con un worker de transporte fake.
  const coworkOn = (pool) => {
    const a = auth(pool); const fileKeys = testFileKeys(); const drawers = testDrawers();
    const libraryTx = createLibraryTx({ pool, authority: a, variant: 'cowork' });
    const ports = { pool, libraryTx, catalogConfig, resolveAccess };
    const { doorStore } = buildDoors({ ...ports, enabled: true, authority: a, keyring: testKeyring(), fileKeys });
    const ops = operations.createCatalogOperations({ pool, authority: a, catalogConfig, cowork: { doorStore, lockUsers: graph.lockUsers }, resolveAccess, drawers, fileKeys });
    let searches = 0;
    const worker = createCatalogWorker({ pool, operations: ops, owner: 'w9', transport: {
      verifyMessage: async (x) => ({ size: x.declaredSize, documentId: String(x.messageId), sha256: x.declaredSha256 }),
      searchByRandomId: async (x) => { searches++; return [{ messageId: 9500 + searches, documentId: String(9500 + searches), size: x.declaredSize, sha256: x.declaredSha256 }]; },
      proveUniqueMatch: async () => true,
    } });
    return { a, ops, worker, fileKeys, libraryTx,
      cw: createCowork({ ...ports, graph, inbox: createInbox({ pool }) }),
      edits: createCoworkEdits({ ...ports, doorStore, lockUsers: graph.lockUsers }),
      ratings: createCoworkRatings(ports),
      direct: createCatalogDirect({ pool, authority: a, operations: ops, drawers, resolveProjectAccess: async () => ({ maxBytes: 1000 }) }).cowork };
  };
  const A = await nativeLibrary(src); const V = await nativeLibrary(src); const W = await nativeLibrary(src);
  const m = modules(src); const s = coworkOn(src);
  const { beatId, fileId: master } = await importBeat(m, A, 'Original', [900]);
  const version = async (pool) => (await pool.query('SELECT version::text AS v FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [A.userId, beatId])).rows[0].v;
  for (const friend of [V, W]) await src.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1::text,$2::text))', [A.userId, friend.userId]);
  // Solo carpetas (decisión del propietario, 19-dic-2026): el beat se comparte por su carpeta.
  const { folder: shared } = await createFolders({ libraryTx: s.libraryTx }).create({ ...hdrOf(A), idempotencyKey: key(), name: 'Session', beatIds: [beatId] });
  const { grantId } = await s.cw.invite({ ...hdrOf(A), friendId: V.userId, folderId: shared.folderId, idempotencyKey: key() });
  const { version: grantVersion } = await s.cw.accept({ ...hdrOf(A), userId: V.userId, grantId, ifMatch: '"1"', idempotencyKey: key() });
  const { grantId: pending } = await s.cw.invite({ ...hdrOf(A), friendId: W.userId, folderId: shared.folderId, idempotencyKey: key() }); // invitación sin aceptar
  // El colaborador renombra: una instantánea del historial (con el MASTER importado) y su autoría.
  await s.edits.patchBeat({ ...hdrOf(A), userId: V.userId, grantId, grantVersion, beatId, ifMatch: `"${await version(src)}"`, idempotencyKey: key(), patch: { name: 'Renamed' } });
  const [snap] = (await src.query('SELECT history_id FROM catalog_beat_history WHERE user_id = $1 AND beat_id = $2', [A.userId, beatId])).rows;
  // Sus estrellas personales sobre el beat (0094): viajan en la copia como cualquier tabla catalog_*.
  await s.ratings.rateBeat({ userId: V.userId, grantId, beatId, rating: 4 });
  // Dos REPLACE delegados en vuelo: uno despachado sin recibo (pudo enviarse) y otro verificado y listo para instalar.
  const h = { ...hdrOf(A), userId: V.userId, grantId, ...TEST_SESSION };
  const prepare = async () => {
    const intent = keyedIntent({ kind: 'REPLACE', beatId, parts: [{ partKey: 'p', slotKey: 'MASTER', role: 'MASTER', size: 100, sha256: H }] }, key());
    const { operationId } = await s.ops.cowork.createOperation({ ...h, grantVersion, ifMatch: `"${await version(src)}"`, idempotencyKey: key(), intent });
    return { ...h, operationId, partKey: 'p' };
  };
  const sent = await prepare(); const ready = await prepare();
  await s.direct.issueSendTicket(sent);
  const { attempt } = await s.direct.issueSendTicket(ready);
  await s.direct.submitReceipt({ ...ready, attempt, receipt: { messageId: 9401, chatId: DRAWER_CHAT, size: 100, documentId: '9401' } });
  await drain(s.worker, src, A, { kinds: ['TRANSFER_VERIFY'] });
  const opState = async (pool, t) => (await pool.query('SELECT status, last_error FROM catalog_transfer_operations WHERE user_id = $1 AND operation_id = $2', [A.userId, t.operationId])).rows[0];
  assert.equal((await opState(src, ready)).status, 'READY');
  assert.notEqual((await opState(src, sent)).status, 'READY');
  const versionBefore = await version(src);

  const store = backupMod.createMemoryBackupStore();
  const made = await bkOf(src).createBackup({ store, backupId: 'bkO6' });
  const names = JSON.parse(store.files.get('bkO6/manifest.json').toString()).tables.map((t) => t.name);
  const OLA6 = ['catalog_beat_history', 'catalog_history_files', 'catalog_edit_audit', 'catalog_cowork', 'catalog_cowork_requests', 'catalog_cowork_operations', 'catalog_personal_ratings'];
  for (const t of OLA6) assert.ok(names.includes(t), `${t} entra en el backup`);
  assert.equal(JSON.parse(store.files.get('bkO6/manifest.json').toString()).tables.find((t) => t.name === 'catalog_personal_ratings').rows, 1, 'the collaborator stars travel');
  // La postura del restore cierra todos los permisos y, con ellos, las estrellas personales (0094): se comparan aparte.
  const countsOf = async (pool) => Object.fromEntries(await Promise.all(OLA6.filter((t) => !['catalog_edit_audit', 'catalog_personal_ratings'].includes(t)).map(async (t) => [t, await tableCount(pool, t)])));
  const want = await countsOf(src);
  for (const [t, n] of Object.entries(want)) assert.ok(n > 0, `${t} tiene filas que viajar`);
  const auditBefore = await tableCount(src, 'catalog_edit_audit');

  // La postura, igual tras un restore NDJSON y tras adoptar una copia física.
  const closedPosture = async (pool) => {
    const grants = (await pool.query('SELECT grant_id::text AS id, state, reason FROM catalog_cowork WHERE user_id = $1 ORDER BY created_at', [A.userId])).rows;
    assert.deepEqual(grants.map((g) => [g.id, g.state, g.reason]), [[grantId, 'CLOSED', 'RESTORE'], [pending, 'CLOSED', 'RESTORE']]);
    assert.deepEqual((await pool.query("SELECT DISTINCT state FROM access_doors WHERE kind = 'COWORK'")).rows, [{ state: 'REVOKED' }]);
    const audit = async (g) => (await pool.query('SELECT action, actor_id FROM catalog_edit_audit WHERE grant_id = $1 ORDER BY to_version', [g])).rows.map((r) => `${r.action}:${r.actor_id}`);
    assert.deepEqual(await audit(grantId), [`INVITE:${A.userId}`, `ACCEPT:${V.userId}`, 'CLOSE:system']);
    assert.deepEqual(await audit(pending), [`INVITE:${A.userId}`, 'CLOSE:system']);
    assert.equal(await tableCount(pool, 'catalog_personal_ratings'), 0, 'every grant closed: the collaborator stars are gone with them');
    for (const t of [sent, ready]) assert.deepEqual(await opState(pool, t), { status: 'FAILED', last_error: 'COWORK_CLOSED' });
    // Lo que pudo enviarse va a reconciliación (sin reenvío); nada se instaló.
    const reconcile = (await pool.query("SELECT payload_json FROM catalog_jobs WHERE user_id = $1 AND operation_id = $2 AND kind = 'TRANSFER_RECONCILE'", [A.userId, sent.operationId])).rows;
    assert.deepEqual(reconcile.map((r) => JSON.parse(r.payload_json)), [{ partKey: 'p' }]);
    assert.equal(await version(pool), versionBefore);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog_media_objects WHERE user_id = $1 AND message_id = 9401', [A.userId])).rows[0].n, 0);
  };

  await withTarget(async (dst) => {
    const dbk = bkOf(dst);
    const { restoreId, status } = await dbk.restoreBackup({ store, backupId: 'bkO6', restoreId: 'rsO6' });
    assert.equal(status, 'HELD');
    assert.deepEqual(await countsOf(dst), want, 'mismas filas de historial y Cowork');
    assert.equal(await tableCount(dst, 'catalog_edit_audit'), auditBefore + 2, 'una fila CLOSE por permiso cerrado');
    assert.equal(await tableCount(dst, 'social_friendships'), 0, 'la amistad no viaja');
    await closedPosture(dst);

    // Reconciliar con lectura real de los bytes (Telegram FAKE): el MASTER vigente y el del historial son el mismo objeto íntegro.
    const reader = telegramOp.createOperatorTelegram({ client: m.server.session({ selfId: '20' }), sdk, senderId: '20', botId: 'Bot20', resolvePeer: async (chatId) => ({ peer: peerOf(chatId), channel: true }) });
    // Sin las claves de archivo no hay prueba de que el historial se pueda abrir: el restore queda BLOCKED aunque los bytes cuadren.
    const blind = await dbk.reconcileRestore({ restoreId, journal: { list: async () => [] }, reader, gateway: reader });
    assert.deepEqual([blind.status, blind.blocking, blind.bytes.missing.length, blind.bytes.mismatches.length], ['BLOCKED', [{ kind: 'HISTORY_VERIFICATION_REQUIRED' }], 0, 0]);
    const rec = await backupMod.createCatalogBackup({ pool: dst, fileKeys: testFileKeys() }).reconcileRestore({ restoreId, journal: { list: async () => [] }, reader, gateway: reader });
    assert.deepEqual([rec.status, rec.bytes.missing.length, rec.bytes.mismatches.length], ['RECONCILED', 0, 0]);
    assert.ok(rec.bytes.ok >= 1);

    // Con los workers de vuelta, la reconciliación del despachado y el commit del listo no instalan nada.
    const d = coworkOn(dst);
    await drain(d.worker, dst, A, { kinds: ['TRANSFER_RECONCILE', 'TRANSFER_VERIFY', 'TRANSFER_COMMIT'] });
    for (const t of [sent, ready]) assert.equal((await opState(dst, t)).status, 'FAILED');
    assert.equal(await version(dst), versionBefore);
    assert.equal((await dst.query("SELECT count(*)::int AS n FROM catalog_edit_audit WHERE user_id = $1 AND action = 'REPLACE'", [A.userId])).rows[0].n, 0);
    const lib = (await dst.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [A.userId])).rows[0];
    assert.equal(lib.epoch, String(Number(A.epoch) + 1));
    const hdr = { userId: A.userId, era: lib.era, epoch: lib.epoch };
    await rejects(d.ops.cowork.commitOperation({ ...hdr, userId: V.userId, grantId, operationId: ready.operationId }), 'NOT_FOUND');

    // El historial sigue: abrir la instantánea (bytes descargados = hash verificado) y restaurarla con la época nueva.
    const historyMedia = createHistoryMedia({ media: mediaMod, libraryTx: createLibraryTx({ pool: dst, authority: auth(dst), variant: 'media' }), catalogConfig, fileKeys: testFileKeys() });
    const access = await historyMedia.issueHistoryAccess({ userId: A.userId, beatId, historyId: snap.history_id, slotKey: 'MASTER' });
    assert.equal(access.fileId, master);
    const want8 = (await dst.query('SELECT coalesce(verified_sha256, declared_sha256) AS sha, size_bytes::int AS size FROM catalog_file_parts WHERE user_id = $1 AND file_id = $2 ORDER BY part_index', [A.userId, master])).rows;
    assert.equal(access.encryption.parts.length, want8.length);
    for (const [i, p] of access.encryption.parts.entries()) {
      const hash = crypto.createHash('sha256'); let size = 0;
      for await (const c of await reader.downloadPart({ chatId: p.chatId, messageId: String(p.messageId) })) { hash.update(c); size += c.length; }
      assert.deepEqual({ sha: hash.digest('hex'), size }, want8[i], `parte ${i} del historial`);
    }
    const restored = await createHistory({ libraryTx: createLibraryTx({ pool: dst, authority: auth(dst), variant: 'history' }), catalogConfig })
      .restore({ ...hdr, beatId, historyId: snap.history_id, ifMatch: `"${versionBefore}"`, idempotencyKey: key() });
    assert.equal(restored.version, String(Number(versionBefore) + 1));
    assert.deepEqual(restored.changed, { fields: ['name'], slots: [] });
    assert.equal((await dst.query('SELECT name_display FROM catalog_beats WHERE user_id = $1 AND beat_id = $2', [A.userId, beatId])).rows[0].name_display, 'Original');
    assert.equal((await dst.query("SELECT actor_id FROM catalog_edit_audit WHERE user_id = $1 AND beat_id = $2 AND action = 'RESTORE'", [A.userId, beatId])).rows[0].actor_id, A.userId);
  });

  // Una copia física (pg_restore) adoptada recibe la misma postura; adoptar dos veces no repite nada.
  assert.equal((await opState(src, ready)).status, 'READY');
  const adopted = await bkOf(src).adoptRestoredDatabase({ backupId: 'bkO6', manifestSha256: made.manifestSha256, takenAt: made.takenAt, restoreId: 'adO6' });
  assert.equal(adopted.status, 'HELD');
  await closedPosture(src);
  assert.equal((await bkOf(src).adoptRestoredDatabase({ backupId: 'bkO6', restoreId: 'adO6b' })).status, 'ALREADY_ADOPTED');
  assert.equal((await src.query('SELECT authority_epoch::text AS e FROM catalog_libraries WHERE user_id = $1', [A.userId])).rows[0].e, String(Number(A.epoch) + 1));
}));
