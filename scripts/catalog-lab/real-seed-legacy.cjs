'use strict';
// M1 (Ola 2) · LAB REAL: siembra una biblioteca ANTIGUA como las de producción antes de T1: chat privado CURRENT (el primer chat del
// descriptor, testborrar) con los archivos EN CLARO enviados por el bot del descriptor, y sus filas SQL VERIFIED sin clave (como
// tests/catalog/move-to-drawers.integration.cjs, pero con Telegram real). Solo envía mensajes nuevos; nunca borra nada.
// Exige LAB_REAL=1, descriptor vigente con su aprobación, que ese chat no sea cajón y que no exista ya la biblioteca antigua.
// Guarda la cuenta (correo y contraseña aleatorios del LAB) en lab.env.json como `accountLegacy` (LAB_ACCOUNT=accountLegacy en las sondas).
//   LAB_REAL=1 LAB_REAL_DESCRIPTOR=… BEATGALER_T11_SANDBOX_APPROVAL=… LAB_REAL_CRED_DIR=… node scripts/catalog-lab/real-seed-legacy.cjs
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('./lab-env.cjs');
const R = path.join(L.ROOT, 'cloud-server') + '/';
const S = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox.cjs'));
const { createRealDeps } = require(path.join(L.ROOT, 'scripts', 'catalog-transport-sandbox-real.cjs'));
const { Pool } = require(R + 'node_modules/pg');
const authority = require(R + 'catalog/authority');
const codec = require(R + 'catalog/beat-projection');
const { createOperatorTelegram } = require(R + 'operator/telegram-file-io');
const { hashPassword } = require(R + 'password-kdf');
const { deterministicId } = require(R + 'legacy-import-executor');

if (process.env.LAB_REAL !== '1') throw new Error('real-seed-legacy: LAB_REAL=1 requerido');
const d = S.loadDescriptor(process.env.LAB_REAL_DESCRIPTOR, { env: process.env, execute: true });
const cfg = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
if (!new RegExp(`@127\\.0\\.0\\.1:${cfg.db.port}/lab_br_`).test(cfg.databaseUrl)) throw new Error('real-seed-legacy: la base no es la del LAB');
const CHAT = String(d.chats[0]);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bytesOf = (seed, n) => { const out = Buffer.alloc(n); for (let i = 0; i < n; i += 32) crypto.createHash('sha256').update(`${seed}|${i}`).digest().copy(out, i); return out; };

(async () => {
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 3 }); pool.on('error', () => {});
  // createRealDeps también conecta MASTER: con el cerrojo MASTER, nunca a la vez que el monitor u otra herramienta.
  const unlock = await require(R + 'master-storage').acquireMasterLock(pool);
  const deps = await createRealDeps(d, { outDir: path.join(L.STATE_DIR, 'seed-legacy'), runId: 'seed-legacy' }).catch(async (e) => { await unlock(); throw e; });
  try {
    if ((await pool.query('SELECT 1 FROM transport_drawers WHERE chat_id = $1', [CHAT])).rowCount) throw new Error('STOP-ISOLATION: el chat antiguo es un cajón');
    if (cfg.accountLegacy) throw new Error('la biblioteca antigua ya existe (accountLegacy en lab.env.json)');
    const mp3 = fs.readFileSync(path.join(L.ROOT, 'tmp', 'gallery-test', 'Galer E2E Beat.mp3'));
    const beats = [
      { beatId: 'b-m1-legacy-1', name: 'M1 Legacy Beat', files: [{ slot: 'MASTER', role: 'MASTER', mime: 'audio/mpeg', ext: 'mp3', parts: [mp3] }] },
      { beatId: 'b-m1-legacy-2', name: 'M1 Legacy Project', files: [
        { slot: 'MASTER', role: 'MASTER', mime: 'audio/mpeg', ext: 'mp3', parts: [mp3.subarray(0, 300_000)] },
        { slot: 'PROJECT', role: 'PROJECT', mime: 'application/zip', ext: 'zip', parts: [bytesOf('m1-legacy-p0', 1_048_576), bytesOf('m1-legacy-p1', 700_001)] }] },
    ];
    // Cuenta y biblioteca con chat privado CURRENT y bot propio, como antes de la Ola 2.
    const userId = `m1leg-${crypto.randomBytes(4).toString('hex')}`; const password = `M1-${crypto.randomBytes(9).toString('base64url')}`; const salt = crypto.randomBytes(16).toString('hex');
    const email = `${userId}@example.test`;
    await pool.query(`INSERT INTO users(id, username, username_source, email, password_hash, password_hash_algorithm, password_salt, created_at, updated_at)
      VALUES ($1, $2, 'user', $3, $4, 'scrypt-v1', $5, now(), now())`, [userId, userId.replace(/[^a-z0-9]/gi, '').slice(0, 20), email, await hashPassword(password, salt), salt]);
    const vaultId = deterministicId('vlt', userId);
    await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id, index_bootstrap_pending) VALUES ($1, $2, $3, $4, true)", [vaultId, userId, CHAT, d.bot.id]);
    const a = authority.createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
    const gen = (await a.provisionLibrary({ userId })).context.generation_id;
    await pool.query("INSERT INTO catalog_library_chats(provider, chat_id, user_id, vault_id, state) VALUES ('telegram', $1, $2, $3, 'CURRENT')", [CHAT, userId, vaultId]);
    const bot = await deps.openBot();
    const resolvePeer = async (chatId) => deps.resolvePeer(bot.client, chatId);
    const legacy = createOperatorTelegram({ client: bot.client, sdk: deps.sdk, senderId: String(d.bot.telegramUserId), resolvePeer });
    const out = [];
    let rank = 0;
    for (const beat of beats) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await codec.insertBeatDoc(c, [userId, gen, beat.beatId], codec.beatRowsFromDoc(codec.nativeBeatDocument(beat.beatId, { name: beat.name })), { manualRank: String(1000 * ++rank), hasArtwork: false });
        await c.query('UPDATE catalog_libraries SET active_count = active_count + 1 WHERE user_id = $1', [userId]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      for (const f of beat.files) {
        const fileId = `fl-${beat.beatId}-${f.slot}`;
        const plain = Buffer.concat(f.parts);
        const filename = `${beat.name}.${f.ext}`;
        await pool.query(`INSERT INTO catalog_file_versions(user_id, generation_id, file_id, beat_id, role, legacy_path, filename, mime, size_bytes, declared_sha256, verified_sha256, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,'VERIFIED')`, [userId, gen, fileId, beat.beatId, f.role, `$.${f.slot.toLowerCase()}`, filename, f.mime, plain.length, f.parts.length === 1 ? sha(plain) : null]);
        const messages = [];
        for (const [i, part] of f.parts.entries()) {
          const r = await legacy.sendPart({ operationId: 'legacy-upload', partKey: `${f.slot}:${i}`, randomId: crypto.randomBytes(8).readBigInt64BE(0).toString(), chatId: CHAT, file: new File([part], filename), mimeType: f.mime, fileName: filename });
          fs.appendFileSync(path.join(L.STATE_DIR, 'ledger.jsonl'), JSON.stringify({ at: new Date().toISOString(), chatId: CHAT, kind: 'seed-legacy', messageId: r.messageId }) + '\n');
          const objectId = `tg:${CHAT}:${r.messageId}`;
          await pool.query("INSERT INTO catalog_media_objects(user_id, object_id, provider, chat_id, message_id, document_id, sender_id, verified_at, status) VALUES ($1,$2,'telegram',$3,$4,$5,$6,now(),'PRESENT')", [userId, objectId, CHAT, r.messageId, r.documentId, String(d.bot.telegramUserId)]);
          await pool.query('INSERT INTO catalog_file_parts(user_id, generation_id, file_id, part_index, size_bytes, declared_sha256, verified_sha256) VALUES ($1,$2,$3,$4,$5,$6,$6)', [userId, gen, fileId, i, part.length, sha(part)]);
          await pool.query(`INSERT INTO catalog_part_locations(user_id, generation_id, file_id, part_index, location, reference_class, object_id, provider, locator, verification_level, checksum_sha256, verified_at)
            VALUES ($1,$2,$3,$4,'PRIMARY','KNOWN',$5,'telegram',$6,'PROVIDER',$7,now())`, [userId, gen, fileId, i, objectId, `direct:${r.messageId}`, sha(part)]);
          messages.push(r.messageId);
        }
        await pool.query('INSERT INTO catalog_current_files(user_id, generation_id, beat_id, slot_key, file_id) VALUES ($1,$2,$3,$4,$5)', [userId, gen, beat.beatId, f.slot, fileId]);
        out.push({ beat: beat.name, slot: f.slot, bytes: plain.length, sha256: sha(plain), parts: f.parts.length, messages });
      }
    }
    const next = JSON.parse(fs.readFileSync(L.CFG_FILE, 'utf8'));
    next.accountLegacy = { userId, email, password, vaultId, chatId: CHAT };
    fs.writeFileSync(L.CFG_FILE, JSON.stringify(next, null, 2));
    console.log(JSON.stringify({ userId, chat: CHAT, files: out }, null, 2));
  } finally { await deps.close().catch(() => {}); await unlock().catch(() => {}); await pool.end().catch(() => {}); }
})().catch((e) => { console.error('SEED_LEGACY_FAIL', e.code || '', String(e.message).replace(S.TOKEN_RE, '<redacted>')); process.exit(1); });
