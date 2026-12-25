'use strict';
// Ola 2 · T1 — traslado a los cajones contra PostgreSQL real aislado (`node scripts/catalog-check.cjs integration`) con el Telegram doble detrás del
// adaptador real del operador: simulación sin efectos, confirmación obligatoria, mover deja clave y objeto cifrado verificables, sha distinto
// = STOP-DATA sin tocar el archivo, envío incierto = búsqueda antes de cualquier reenvío, corte y reanudación sin duplicar, cierre de la
// biblioteca (CURRENT → RETIRED, época + 1, MAIN sin clave → SUPERSEDED), bloqueos previos y ninguna clave en la salida.
// FAKE: no es evidencia de Telegram real (el ensayo real es M1).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const codec = require('../../catalog/beat-projection.js');
const { createOperatorTelegram } = require('../../operator/telegram-file-io.js');
const { createMoveToDrawersCli } = require('../../operator/move-to-drawers.js');
const { acquireMasterLock } = require('../../master-storage.js');
const { createFakeTelegramServer, rpcError, netError } = require('../helpers/catalog-fake-mtproto.cjs');
const { DRAWER_CHAT, seedDrawer, testKeyring, testFileKeys, bge1ReadPlain } = require('../helpers/catalog-file-keys.cjs');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
const { Api } = require(path.join(__dirname, '..', '..', 'node_modules', 'telegram'));
const bigInt = require(path.join(__dirname, '..', '..', 'node_modules', 'big-integer'));
db.validateAdminTarget();
const sdk = { Api, bigInt };
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const H = crypto.createHash('sha256').update('x').digest('hex');
const MASTER_TG = '999';
const LEGACY_BOT_TG = '20';
let seq = 0;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bytesOf = (seed, n) => { const out = Buffer.alloc(n); for (let i = 0; i < n; i += 32) crypto.createHash('sha256').update(`${seed}|${i}`).digest().copy(out, i); return out; };

async function withDb(fn, { drawer = true } = {}) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 6 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [H]);
    if (drawer) await seedDrawer(pool);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
const peerOf = (chatId) => new Api.InputPeerChannel({ channelId: bigInt(String(chatId).replace(/^-100/, '')), accessHash: bigInt('7') });
const resolvePeer = async (chatId) => ({ peer: peerOf(chatId), channel: true });

// Biblioteca de antes de la Ola 2: chat privado CURRENT y archivos en claro, enviados de verdad al doble por el bot de transporte viejo.
// `files`: [{ slot, role, parts: [Buffer], declaredSha? }] por beat. Las partes viejas no tienen plain_size (marca de archivo en claro).
async function legacyLibrary(pool, server, beats, { mainPack = true } = {}) {
  const n = ++seq; const userId = `u${n}`; const vaultId = `v-${userId}`; const chatId = `-100${7000 + n}`;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [userId, `${userId}@fake.invalid`]);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [vaultId, userId, chatId]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [vaultId]);
  const ctx = (await auth(pool).provisionLibrary({ userId })).context;
  const gen = ctx.generation_id;
  await pool.query("INSERT INTO catalog_library_chats(provider, chat_id, user_id, vault_id, state) VALUES ('telegram', $1, $2, $3, 'CURRENT')", [chatId, userId, vaultId]);
  const legacy = createOperatorTelegram({ client: server.session({ selfId: LEGACY_BOT_TG }), sdk, senderId: LEGACY_BOT_TG, resolvePeer });
  const files = [];
  let rank = 0;
  for (const beat of beats) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await codec.insertBeatDoc(client, [userId, gen, beat.beatId], codec.beatRowsFromDoc(codec.nativeBeatDocument(beat.beatId, { name: beat.beatId })), { manualRank: String(1000 * ++rank), hasArtwork: beat.files.some((f) => f.slot === 'ARTWORK') });
      if (beat.state === 'TRASH') await client.query("UPDATE catalog_beats SET state = 'TRASH' WHERE user_id = $1 AND generation_id = $2 AND beat_id = $3", [userId, gen, beat.beatId]);
      await client.query(`UPDATE catalog_libraries SET ${beat.state === 'TRASH' ? 'trash_count = trash_count' : 'active_count = active_count'} + 1 WHERE user_id = $1`, [userId]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    for (const f of beat.files) {
      const fileId = `fl-${beat.beatId}-${f.slot.replace(':', '_')}`;
      const total = f.parts.reduce((s, p) => s + p.length, 0);
      const filename = `${beat.beatId}-${f.slot.replace(':', '_')}.bin`;
      await pool.query(`INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime, size_bytes, declared_sha256, verified_sha256, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'application/x-test',$8,$9,$9,'VERIFIED')`, [userId, gen, fileId, beat.beatId, f.role, `$.${f.slot.toLowerCase()}`, filename, total, f.parts.length === 1 ? (f.declaredSha ?? sha(f.parts[0])) : null]);
      const messages = [];
      for (const [i, part] of f.parts.entries()) {
        const r = await legacy.sendPart({ operationId: 'legacy-upload', partKey: `${f.slot}:${i}`, randomId: crypto.randomBytes(8).readBigInt64BE(0).toString(), chatId, file: { name: filename, buffer: part }, mimeType: 'application/x-test', fileName: filename });
        const partSha = i === 0 && f.declaredSha ? f.declaredSha : sha(part);
        const objectId = `tg:${chatId}:${r.messageId}`;
        await pool.query("INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id, verified_at, status) VALUES ($1,$2,'telegram',$3,$4,$5,$6,now(),'PRESENT')", [userId, objectId, chatId, r.messageId, r.documentId, LEGACY_BOT_TG]);
        await pool.query('INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, declared_sha256, verified_sha256) VALUES ($1,$2,$3,$4,$5,$6,$6)', [userId, gen, fileId, i, part.length, partSha]);
        await pool.query(`INSERT INTO catalog_part_locations(user_id, generation_id, file_id, part_index, location, reference_class, object_id, provider, locator, verification_level, checksum_sha256, verified_at)
          VALUES ($1,$2,$3,$4,'PRIMARY','KNOWN',$5,'telegram',$6,'PROVIDER',$7,now())`, [userId, gen, fileId, i, objectId, `direct:${r.messageId}`, partSha]);
        messages.push(r.messageId);
      }
      await pool.query('INSERT INTO catalog_current_files(user_id, generation_id, beat_id, slot_key, file_id) VALUES ($1,$2,$3,$4,$5)', [userId, gen, beat.beatId, f.slot, fileId]);
      files.push({ beatId: beat.beatId, slot: f.slot, fileId, plain: Buffer.concat(f.parts), parts: f.parts, messages });
    }
  }
  if (mainPack) {
    await pool.query(`INSERT INTO catalog_prefix_packs(user_id, pack_id, generation_id, status, base_seq, seq, random_id, bot_id, chat_id, message_id, size_bytes, sha256, entry_count, data_bytes, published_at)
      VALUES ($1, $2, $3, 'PUBLISHED', 0, 1, $4, 'Bot20', $5, 1, 10, $6, 1, 10, now())`, [userId, `pk-legacy-${n}0000`, gen, String(1000 + n), chatId, H]);
  }
  return { userId, chatId, gen, files };
}

// MASTER doble sobre el mismo servidor: subidas de `File` (como gramjs) y fallos en el envío n-ésimo. `sends` registra cada SendMedia y
// cada búsqueda en orden, con la hora del reloj de la prueba.
function masterClient(server, clock, sendFaults = new Map()) {
  const raw = server.session({ selfId: MASTER_TG });
  const rpcs = []; let sendN = 0;
  const client = {
    ...raw,
    async uploadFile({ file, ...rest } = {}) {
      return raw.uploadFile({ ...rest, file: file instanceof File ? { name: file.name, buffer: Buffer.from(await file.arrayBuffer()) } : file });
    },
    async invoke(request) {
      const cls = request && request.className;
      if (cls === 'messages.Search') rpcs.push({ rpc: 'search', at: clock.now() });
      if (cls !== 'messages.SendMedia') return raw.invoke(request);
      const fault = sendFaults.get(++sendN);
      rpcs.push({ rpc: 'send', at: clock.now(), randomId: request.randomId.toString(), fault: fault ?? null });
      if (fault === 'drop') throw netError('Not connected', 'ECONNRESET'); // sin efecto, pero el cliente no lo sabe
      const result = await raw.invoke(request);
      if (fault === 'lose') throw netError('Timeout', 'ETIMEDOUT'); // efecto hecho, respuesta perdida
      if (fault === 'crash') throw rpcError('AUTH_KEY_UNREGISTERED', 401); // efecto hecho y la ejecución se detiene (corte)
      return result;
    },
  };
  return { client, rpcs };
}

function harness(pool, server, { sendFaults, answer = 'all' } = {}) {
  const clock = { t: 1_000_000, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const master = masterClient(server, clock, sendFaults);
  const logs = []; const asked = []; let opened = 0; let closed = 0;
  const cli = createMoveToDrawersCli({
    pool,
    openMaster: async () => { opened++; return { senderId: MASTER_TG, telegram: createOperatorTelegram({ client: master.client, sdk, senderId: MASTER_TG, resolvePeer }), close: async () => { closed++; } }; },
    loadKeyring: async () => testKeyring(),
    confirm: async ({ target }) => { asked.push(target); return target === answer; },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now(), sleep: (ms) => clock.sleep(ms),
  });
  return { cli, clock, rpcs: master.rpcs, logs, asked, opened: () => opened, closed: () => closed };
}

const TABLES = ['catalog_libraries', 'catalog_library_chats', 'catalog_beats', 'catalog_file_versions', 'catalog_file_parts', 'catalog_current_files', 'catalog_media_objects',
  'catalog_part_locations', 'catalog_transfer_operations', 'catalog_operation_parts', 'catalog_operation_keys', 'catalog_file_keys', 'catalog_prefix_packs', 'catalog_jobs', 'transport_drawers'];
async function tableHash(pool) {
  const out = {};
  for (const t of TABLES) out[t] = (await pool.query(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`)).rows[0].h;
  return JSON.stringify(out);
}
const libraryRow = async (pool, userId) => (await pool.query('SELECT authority_epoch::text AS epoch, revision::text AS revision FROM catalog_libraries WHERE user_id = $1', [userId])).rows[0];
const chatState = async (pool, chatId) => (await pool.query('SELECT state, retired_at IS NOT NULL AS retired FROM catalog_library_chats WHERE chat_id = $1', [chatId])).rows[0];
const mainStatus = async (pool, userId) => (await pool.query('SELECT status FROM catalog_prefix_packs WHERE user_id = $1 ORDER BY pack_id', [userId])).rows.map((r) => r.status);
const movesOf = async (pool, userId) => (await pool.query("SELECT operation_id, status, beat_id FROM catalog_transfer_operations WHERE user_id = $1 AND idempotency_key LIKE 't1-move:%' ORDER BY created_at", [userId])).rows;

// Lo que dejó el traslado para un slot: archivo vigente con clave, partes cifradas en el cajón; descifradas con la clave (desenvuelta con el
// anillo del servidor) y una implementación BGE1 independiente (Node crypto) dan los bytes originales.
async function readMovedSlot(pool, server, lib, slot) {
  const f = lib.files.find((x) => `${x.beatId}/${x.slot}` === slot);
  const cur = (await pool.query(`SELECT cf.file_id, k.key_id::text AS key_id, k.wrapped_key, k.kek_version, k.plain_sha256, fv.status
    FROM catalog_current_files cf JOIN catalog_file_keys k ON k.user_id = cf.user_id AND k.generation_id = cf.generation_id AND k.file_id = cf.file_id
    JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
    WHERE cf.user_id = $1 AND cf.beat_id = $2 AND cf.slot_key = $3`, [lib.userId, f.beatId, f.slot])).rows[0];
  assert.ok(cur, `${slot}: archivo vigente con clave`);
  assert.notEqual(cur.file_id, f.fileId, `${slot}: el archivo vigente es la versión nueva`);
  const parts = (await pool.query(`SELECT p.part_index, p.size_bytes::text AS size, p.plain_size::text AS plain, o.chat_id, o.message_id::text AS message_id
    FROM catalog_file_parts p JOIN catalog_part_locations l ON l.user_id = p.user_id AND l.generation_id = p.generation_id AND l.file_id = p.file_id AND l.part_index = p.part_index AND l.location = 'PRIMARY'
    JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id WHERE p.user_id = $1 AND p.file_id = $2 ORDER BY p.part_index`, [lib.userId, cur.file_id])).rows;
  const raw = testFileKeys().unwrapFileKey({ keyId: cur.key_id, ownerId: lib.userId, wrappedKey: cur.wrapped_key, kekVersion: cur.kek_version });
  const reader = createOperatorTelegram({ client: server.session({ selfId: MASTER_TG }), sdk, senderId: MASTER_TG, resolvePeer });
  const plain = [];
  for (const p of parts) {
    assert.equal(p.chat_id, DRAWER_CHAT, `${slot}: la parte está en el cajón`);
    const chunks = []; for await (const c of await reader.downloadPart({ chatId: p.chat_id, messageId: Number(p.message_id) })) chunks.push(c);
    const cipher = Buffer.concat(chunks);
    assert.equal(cipher.length, Number(p.size));
    assert.equal(p.plain, String(f.parts[p.part_index].length), `${slot}: plain_size de la parte`);
    assert.notDeepEqual(cipher.subarray(0, 64), f.parts[p.part_index].subarray(0, 64), `${slot}: en el cajón no hay bytes en claro`);
    plain.push(await bge1ReadPlain(raw, cur.key_id, Number(p.plain), 0, Number(p.plain), async (o, len) => cipher.subarray(o, o + len), p.part_index));
  }
  return { cur, raw, plain: Buffer.concat(plain), file: f };
}

const BEATS = () => [
  { beatId: 'b-one', files: [
    { slot: 'MASTER', role: 'MASTER', parts: [bytesOf('one-master', 150_000)] }, // tres trozos BGE1
    { slot: 'ARTWORK', role: 'ARTWORK', parts: [bytesOf('one-art', 5_000)] },
  ] },
  { beatId: 'b-two', files: [
    { slot: 'PROJECT', role: 'PROJECT', parts: [bytesOf('two-p0', 70_000), bytesOf('two-p1', 30_000)] }, // dos partes
    { slot: 'FILES:0', role: 'STEMS', parts: [bytesOf('two-stems', 9_000)] },
  ] },
];

test('simulacro sin efectos, --apply exige escribir el objetivo, y mover deja clave y objeto cifrado verificables; la biblioteca se cierra (CURRENT → RETIRED, época + 1, MAIN → SUPERSEDED); los mensajes viejos siguen; ninguna clave en la salida; repetir no hace nada', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, BEATS());
  const before = await libraryRow(pool, lib.userId);
  const oldMessages = server.messages().filter((m) => m.peer === `channel:${lib.chatId.slice(4)}`);
  assert.equal(oldMessages.length, 5);

  // Simulacro: descarga y comprueba con MASTER, no escribe nada ni envía nada.
  const h = harness(pool, server, { answer: lib.userId });
  const snap = await tableHash(pool);
  const sendsBefore = server.counters().sends;
  const dry = await h.cli.run([]);
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.result.mode, 'dry-run');
  assert.deepEqual(dry.result.blockers, []);
  assert.deepEqual(dry.result.libraries.map((l) => [l.userId, l.alreadyMoved, l.toMove, l.resume, l.stopData.length, l.blocked.length, l.close.currentChats, l.close.keylessMains]), [[lib.userId, 0, 4, 0, 0, 0, 1, 1]]);
  assert.equal(await tableHash(pool), snap, 'el simulacro no escribe');
  assert.equal(server.counters().sends, sendsBefore, 'el simulacro no envía');
  assert.ok(server.counters().downloads > 0, 'el simulacro descarga y comprueba los bytes');
  assert.equal(h.closed(), h.opened(), 'MASTER se cierra');

  // --apply sin confirmar el objetivo exacto: nada.
  const refused = harness(pool, server, { answer: 'otro' });
  await assert.rejects(refused.cli.run(['--user', lib.userId, '--apply']), (e) => {
    const d = refused.cli.describeError(e); return d.code === 'NOT_CONFIRMED' && d.stop === 'STOP-APPROVAL' && d.exit_code === 3;
  });
  assert.deepEqual(refused.asked, [lib.userId], 'se pide escribir el id de la biblioteca');
  assert.equal(refused.opened(), 0, 'sin confirmación ni se abre MASTER');
  assert.equal(await tableHash(pool), snap);

  // --apply confirmado.
  const out = await h.cli.run(['--user', lib.userId, '--apply']);
  assert.equal(out.exitCode, 0, JSON.stringify(out.result));
  const rep = out.result.libraries[0];
  assert.deepEqual([out.result.mode, out.result.target, rep.moved.length, rep.alreadyMoved, rep.stopData.length, rep.uncertain.length, rep.blocked.length], ['apply', lib.userId, 4, 0, 0, 0, 0]);
  assert.deepEqual(rep.close, { state: 'CLOSED', retiredChats: 1, supersededMains: 1, epoch: String(Number(before.epoch) + 1) });

  for (const f of lib.files) {
    const moved = await readMovedSlot(pool, server, lib, `${f.beatId}/${f.slot}`);
    assert.deepEqual(moved.plain, f.plain, `${f.slot}: la clave descifra el objeto del cajón y da los bytes originales`);
    assert.equal(moved.cur.plain_sha256, sha(f.plain));
    assert.equal(moved.cur.status, 'VERIFIED');
    // Ninguna clave (en crudo ni envuelta) en el informe ni en los registros.
    const text = JSON.stringify({ result: out.result, logs: h.logs, dry: dry.result });
    for (const secret of [moved.raw.toString('base64url'), moved.raw.toString('hex'), moved.raw.toString('base64'), moved.cur.wrapped_key]) assert.ok(!text.includes(secret), 'la clave no aparece en la salida');
    const old = (await pool.query('SELECT status FROM catalog_file_versions WHERE user_id = $1 AND file_id = $2', [lib.userId, f.fileId])).rows[0];
    assert.equal(old.status, 'RETIRED', 'la versión vieja queda RETIRED');
  }
  const sentToDrawer = server.messages().filter((m) => m.peer === `channel:${DRAWER_CHAT.slice(4)}`);
  assert.equal(sentToDrawer.length, 5, 'una sola copia por parte en el cajón');
  assert.ok(sentToDrawer.every((m) => m.sender === MASTER_TG), 'publica MASTER');
  assert.deepEqual(server.messages().filter((m) => m.peer === `channel:${lib.chatId.slice(4)}`).map((m) => m.id), oldMessages.map((m) => m.id), 'los mensajes viejos siguen');
  assert.equal(server.counters().deletes, 0, 'nunca borra');
  const oldObjects = (await pool.query("SELECT count(*)::int AS n FROM catalog_media_objects WHERE user_id = $1 AND chat_id = $2 AND status = 'PRESENT'", [lib.userId, lib.chatId])).rows[0].n;
  assert.equal(oldObjects, 5, 'los objetos viejos siguen PRESENT');
  // Ritmo: como mucho un envío por segundo (por defecto).
  const sendTimes = h.rpcs.filter((r) => r.rpc === 'send').map((r) => r.at);
  for (let i = 1; i < sendTimes.length; i++) assert.ok(sendTimes[i] - sendTimes[i - 1] >= 1000, 'un envío por segundo como mucho');

  assert.deepEqual(await chatState(pool, lib.chatId), { state: 'RETIRED', retired: true });
  const after = await libraryRow(pool, lib.userId);
  assert.equal(after.epoch, String(Number(before.epoch) + 1));
  assert.deepEqual(await mainStatus(pool, lib.userId), ['SUPERSEDED']);
  assert.equal((await movesOf(pool, lib.userId)).every((m) => m.status === 'COMMITTED'), true);
  assert.equal(h.closed(), h.opened(), 'MASTER se cierra');

  // Repetir: todo ya movido, nada que enviar, biblioteca ya cerrada.
  const snap2 = await tableHash(pool);
  const again = await harness(pool, server, { answer: 'all' }).cli.run(['--apply']);
  assert.equal(again.exitCode, 0);
  assert.deepEqual(again.result.libraries.map((l) => [l.alreadyMoved, l.moved.length, l.close.state]), [[4, 0, 'ALREADY']]);
  assert.equal(await tableHash(pool), snap2);
  assert.equal(server.messages().filter((m) => m.peer === `channel:${DRAWER_CHAT.slice(4)}`).length, 5);
}));

test('sha distinto del de PostgreSQL = STOP-DATA y ese archivo no se toca; un beat en la papelera se informa; la biblioteca sigue abierta (chat CURRENT, misma época)', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, [
    { beatId: 'b-good', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('good', 4_000)] }] },
    { beatId: 'b-bad', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('bad', 4_000)], declaredSha: sha(Buffer.from('otra cosa')) }] },
    { beatId: 'b-trash', state: 'TRASH', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('trash', 4_000)] }] },
  ]);
  const before = await libraryRow(pool, lib.userId);
  const h = harness(pool, server);
  const dry = await h.cli.run([]);
  assert.equal(dry.exitCode, 3);
  const d = dry.result.libraries[0];
  assert.deepEqual([d.toMove, d.stopData.map((x) => [x.beatId, x.reason]), d.blocked.map((x) => [x.beatId, x.reason])], [1, [['b-bad', 'SHA_MISMATCH']], [['b-trash', 'BEAT_IN_TRASH']]]);

  const out = await h.cli.run(['--apply']);
  assert.equal(out.exitCode, 3);
  const rep = out.result.libraries[0];
  assert.deepEqual(rep.moved.map((x) => x.beatId), ['b-good']);
  assert.deepEqual(rep.stopData.map((x) => [x.beatId, x.slotKey, x.reason]), [['b-bad', 'MASTER', 'SHA_MISMATCH']]);
  assert.deepEqual(rep.blocked.map((x) => [x.beatId, x.reason]), [['b-trash', 'BEAT_IN_TRASH']]);
  assert.deepEqual(rep.close, { state: 'OPEN', reason: 'FILES_LEFT', left: 2 });
  const bad = lib.files.find((f) => f.beatId === 'b-bad');
  const cur = (await pool.query("SELECT cf.file_id, fv.status FROM catalog_current_files cf JOIN catalog_file_versions fv USING (user_id, generation_id, file_id) WHERE cf.user_id = $1 AND cf.beat_id = 'b-bad'", [lib.userId])).rows[0];
  assert.deepEqual(cur, { file_id: bad.fileId, status: 'VERIFIED' }, 'el archivo con sha distinto sigue igual');
  assert.deepEqual((await movesOf(pool, lib.userId)).map((m) => m.beat_id), ['b-good'], 'sin operación para el archivo parado');
  assert.equal(server.messages().filter((m) => m.peer === `channel:${DRAWER_CHAT.slice(4)}`).length, 1, 'solo se envió el archivo bueno');
  assert.deepEqual(await chatState(pool, lib.chatId), { state: 'CURRENT', retired: false });
  assert.equal((await libraryRow(pool, lib.userId)).epoch, before.epoch);
  assert.deepEqual(await mainStatus(pool, lib.userId), ['PUBLISHED']);
}));

test('envío incierto: antes de cualquier reenvío MASTER busca la parte en el cajón; si llegó, se adopta; si no está, se reenvía una vez; una sola copia', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, [
    { beatId: 'b-lost', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('lost', 3_000)] }] },
    { beatId: 'b-drop', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('drop', 3_000)] }] },
  ], { mainPack: false });
  // Envío 1 (b-drop, por orden de beat): sin efecto; envío 3 (b-lost tras el reenvío de b-drop): efecto con la respuesta perdida.
  const h = harness(pool, server, { sendFaults: new Map([[1, 'drop'], [3, 'lose']]) });
  const out = await h.cli.run(['--apply']);
  assert.equal(out.exitCode, 0, JSON.stringify(out.result));
  assert.deepEqual(out.result.libraries[0].moved.map((x) => x.beatId), ['b-drop', 'b-lost']);
  assert.deepEqual(h.rpcs.map((r) => r.rpc + (r.fault ? `:${r.fault}` : '')), ['send:drop', 'search', 'send', 'send:lose', 'search'], 'cada envío incierto busca antes de reenviar; el que llegó no se reenvía');
  const [first, , resend] = h.rpcs;
  assert.equal(resend.randomId, first.randomId, 'el reenvío usa el random_id persistido');
  for (const f of lib.files) assert.deepEqual((await readMovedSlot(pool, server, lib, `${f.beatId}/${f.slot}`)).plain, f.plain);
  const drawer = server.messages().filter((m) => m.peer === `channel:${DRAWER_CHAT.slice(4)}`);
  assert.equal(drawer.length, 2, 'una sola copia por parte');
  assert.ok(h.logs.some((l) => l.event === 'part.send-failed' && l.code === 'SEND_UNCERTAIN'));
}));

test('corte tras el efecto y reanudación: la operación abierta se retoma con su clave, la parte enviada se encuentra y se adopta; sin operación ni mensaje duplicados', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, [
    { beatId: 'b-a', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('a', 70_000)] }, { slot: 'ARTWORK', role: 'ARTWORK', parts: [bytesOf('a-art', 2_000)] }] },
  ]);
  const before = await libraryRow(pool, lib.userId);
  // Envío 2 (MASTER de b-a, tras ARTWORK): llega a Telegram y la ejecución se para (MASTER revocado = detenerlo todo).
  const cut = harness(pool, server, { sendFaults: new Map([[2, 'crash']]) });
  const first = await cut.cli.run(['--apply']);
  assert.equal(first.exitCode, 3);
  assert.deepEqual(first.result.aborted, { code: 'CREDENTIAL_REVOKED', userId: lib.userId });
  const r1 = first.result.libraries[0];
  assert.deepEqual([r1.moved.map((x) => x.slotKey), r1.uncertain.map((x) => [x.slotKey, x.reason]), r1.close], [['ARTWORK'], [['MASTER', 'CREDENTIAL_REVOKED']], null]);
  assert.equal(cut.closed(), cut.opened(), 'MASTER se cierra también al detenerse');
  const opsBefore = await movesOf(pool, lib.userId);
  assert.deepEqual(opsBefore.map((o) => o.status), ['COMMITTED', 'TRANSFERRING']);
  assert.deepEqual(await chatState(pool, lib.chatId), { state: 'CURRENT', retired: false }, 'una ejecución detenida no cierra la biblioteca');

  // El simulacro cuenta la operación abierta como reanudación.
  const dry = await harness(pool, server).cli.run([]);
  assert.deepEqual(dry.result.libraries.map((l) => [l.alreadyMoved, l.toMove, l.resume]), [[1, 0, 1]]);

  const resume = harness(pool, server);
  const second = await resume.cli.run(['--apply']);
  assert.equal(second.exitCode, 0, JSON.stringify(second.result));
  assert.deepEqual(second.result.libraries[0].moved.map((x) => [x.slotKey, x.operationId]), [['MASTER', opsBefore[1].operation_id]], 'se retoma la misma operación');
  assert.deepEqual(resume.rpcs.map((r) => r.rpc), ['search'], 'la parte enviada se busca y se adopta: ningún envío');
  assert.deepEqual((await movesOf(pool, lib.userId)).map((o) => o.status), ['COMMITTED', 'COMMITTED'], 'sin operación duplicada');
  assert.equal(server.messages().filter((m) => m.peer === `channel:${DRAWER_CHAT.slice(4)}`).length, 2, 'sin mensaje duplicado');
  for (const f of lib.files) assert.deepEqual((await readMovedSlot(pool, server, lib, `${f.beatId}/${f.slot}`)).plain, f.plain);
  assert.deepEqual(second.result.libraries[0].close, { state: 'CLOSED', retiredChats: 1, supersededMains: 1, epoch: String(Number(before.epoch) + 1) });
}));

test('antes de mover: una cuarentena de flush abierta o la falta de cajones bloquean sin preguntar ni escribir; --user desconocido es STOP-DATA; una biblioteca sin archivos solo se cierra', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, [{ beatId: 'b-q', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('q', 1_000)] }] }]);
  const empty = await legacyLibrary(pool, server, [], { mainPack: false });
  await pool.query("INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256) VALUES ($1, 'telegram_chat_id', $2)", [lib.userId, H]);
  const snap = await tableHash(pool);
  const h = harness(pool, server);
  const dry = await h.cli.run([]);
  assert.equal(dry.exitCode, 3);
  assert.deepEqual(dry.result.blockers, [{ code: 'FLUSH_QUARANTINE_OPEN', users: 1 }]);
  await assert.rejects(h.cli.run(['--apply']), (e) => {
    const d = h.cli.describeError(e); return d.code === 'MOVE_BLOCKED' && d.stop === 'STOP-DATA' && d.detail.blockers[0].code === 'FLUSH_QUARANTINE_OPEN';
  });
  assert.deepEqual(h.asked, [], 'con un bloqueo no se pide confirmación');
  assert.equal(await tableHash(pool), snap);

  await assert.rejects(h.cli.run(['--user', 'nadie']), (e) => h.cli.describeError(e).code === 'LIBRARY_NOT_FOUND');

  await pool.query("UPDATE control_plane_flush_quarantine SET resolved_at = now(), resolution = 'REVERTED'");
  const only = await harness(pool, server, { answer: empty.userId }).cli.run(['--user', empty.userId, '--apply']);
  assert.equal(only.exitCode, 0);
  assert.deepEqual(only.result.libraries.map((l) => [l.moved.length, l.close.state, l.close.retiredChats]), [[0, 'CLOSED', 1]]);
  assert.deepEqual(await chatState(pool, empty.chatId), { state: 'RETIRED', retired: true });
  assert.deepEqual(await chatState(pool, lib.chatId), { state: 'CURRENT', retired: false }, 'solo la biblioteca pedida');
}));

test('cerrojo MASTER: con MASTER en manos de otro proceso (el monitor) el simulacro y el traslado se paran con MASTER_BUSY sin escribir; al soltarlo, vuelve a estar libre', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  const lib = await legacyLibrary(pool, server, [{ beatId: 'b-l', files: [{ slot: 'MASTER', role: 'MASTER', parts: [bytesOf('l', 1_000)] }] }]);
  const h = harness(pool, server, { answer: lib.userId });
  let opened = 0;
  // Como el openMasterSession real: el cerrojo antes de MASTER (aquí el MASTER es el doble del harness).
  const cli = createMoveToDrawersCli({ pool, openMaster: async () => { await acquireMasterLock(pool); opened++; throw new Error('unreachable: the lock is held'); },
    loadKeyring: async () => testKeyring(), confirm: async () => true });
  const monitor = await acquireMasterLock(pool); // en otra conexión: otro proceso
  const snap = await tableHash(pool);
  await assert.rejects(cli.run([]), (e) => {
    assert.deepEqual(cli.describeError(e), { stop: 'STOP-ENV', code: 'MASTER_BUSY', message: e.message, detail: {}, exit_code: 3 });
    return true;
  });
  const applied = await cli.run(['--user', lib.userId, '--apply']);
  assert.equal(applied.exitCode, 3);
  assert.deepEqual(applied.result.aborted, { code: 'MASTER_BUSY', userId: lib.userId });
  assert.deepEqual(applied.result.libraries[0].blocked.map((x) => x.reason), ['MASTER_BUSY']);
  assert.equal(opened, 0);
  assert.equal(await tableHash(pool), snap, 'nada escrito');
  await assert.rejects(acquireMasterLock(pool), { code: 'MASTER_BUSY' }, 'el monitor tampoco entra dos veces');
  await monitor();
  await (await acquireMasterLock(pool))();
  assert.equal((await h.cli.run([])).exitCode, 0, 'libre otra vez');
}));

test('sin cajones abiertos el traslado no empieza', () => withDb(async (pool) => {
  const server = createFakeTelegramServer();
  await legacyLibrary(pool, server, [], { mainPack: false });
  const h = harness(pool, server);
  const dry = await h.cli.run([]);
  assert.deepEqual(dry.result.blockers, [{ code: 'DRAWERS_NOT_READY', reason: 'NO_FAMILY' }]);
  await assert.rejects(h.cli.run(['--apply']), (e) => h.cli.describeError(e).code === 'MOVE_BLOCKED');
  assert.deepEqual(h.asked, []);
}, { drawer: false }));
