'use strict';
// Ola 2 — dobles de prueba de las claves de archivo BGE1 y de los cajones. Sin red ni Telegram.
//  - testKeyring/testFileKeys: un anillo de claves fijo con la forma de resolveSecretEnvelopeKeyring.
//  - seedDrawer/testDrawers: un cajón OPEN y drawers.js (writeDrawerFor, recordStored) con un arriendo fijo (leaseForTicket) de TEST_SESSION,
//    para las pruebas que no tratan de sesiones. Las que sí, usan createDrawers con bots sembrados (seedDrawerBots).
//  - withTestKeys: las pruebas que no tratan de claves crean operaciones como antes; el doble añade tamaños en claro y una clave por slot,
//    deterministas por (usuario, clave de idempotencia, slot) para que una repetición idempotente mande lo mismo, y ata cada parte nueva al bot
//    de transporte como lo hará el ticket de la sesión. `size` sigue siendo el tamaño de los bytes guardados, que ahora son los cifrados.
const crypto = require('crypto');
const { createFileKeys, cipherSizeOf } = require('../../catalog/file-keys.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');
const { writeDrawerFor, recordStored } = require('../../catalog/drawers.js');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const TEST_KEK = sha256('beatgaler-test-kek-v1');

function testKeyring(versions = { 1: TEST_KEK }, activeKeyVersion = 1) {
  return Object.freeze({
    activeKeyVersion, encryptKey: versions[activeKeyVersion], availableVersions: Object.keys(versions).map(Number),
    resolveKey(v) { const k = versions[v]; if (!k) throw new Error(`Envelope key version ${v} is unavailable.`); return k; },
  });
}
const testFileKeys = (keyring = testKeyring()) => createFileKeys({ keyring });

// Tamaño en claro cuyo cifrado BGE1 mide `cipherSize`, o null si ningún tamaño en claro lo da.
function plainOf(cipherSize) {
  if (!Number.isSafeInteger(cipherSize) || cipherSize <= 16) return null;
  const plain = cipherSize - 16 * Math.ceil(cipherSize / 65_536);
  return plain > 0 && cipherSizeOf(plain) === cipherSize ? plain : null;
}

const DRAWER_CHAT = '-1009000000001';
async function seedDrawer(pool, { familyId = 'A', drawerId = 'dr-test', chatId = DRAWER_CHAT, state = 'OPEN' } = {}) {
  await pool.query('INSERT INTO transport_drawer_families(family_id) VALUES ($1) ON CONFLICT DO NOTHING', [familyId]);
  await pool.query(`INSERT INTO transport_drawers(drawer_id, family_id, chat_id, master_id, state, opened_at) VALUES ($1, $2, $3, 'master-test', $4, now())
    ON CONFLICT DO NOTHING`, [drawerId, familyId, chatId, state]);
  return { drawerId, chatId, familyId };
}

// Bots de transporte de la familia, miembros ACTIVE del cajón (y permitidos por la activación nativa, si la hay).
async function seedDrawerBots(pool, botIds, { familyId = 'A', drawerId = 'dr-test' } = {}) {
  for (const id of botIds) {
    await pool.query("INSERT INTO transport_bots(id, family_id) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET family_id = EXCLUDED.family_id", [id, familyId]);
    await pool.query("INSERT INTO transport_drawer_members(drawer_id, bot_id, state, rights, verified_at) VALUES ($1, $2, 'ACTIVE', 'POST_ONLY', now()) ON CONFLICT DO NOTHING", [drawerId, id]);
  }
  await pool.query("UPDATE catalog_native_activation SET transport_bot_ids = (SELECT jsonb_agg(DISTINCT x)::text FROM (SELECT jsonb_array_elements_text(transport_bot_ids::jsonb) AS x UNION SELECT unnest($1::text[])) u)", [botIds]);
}

// La sesión de las pruebas que no tratan de sesiones: el doble de leaseForTicket la acepta siempre con el bot fijo.
const TEST_SESSION = Object.freeze({ webSessionHash: 'a'.repeat(64), sessionId: 'ds-00000000-0000-4000-8000-000000000000' });
function testDrawers({ botId = 'Bot20' } = {}) {
  return Object.freeze({
    writeDrawerFor, recordStored,
    async leaseForTicket(_client, { userId, webSessionHash, sessionId } = {}) {
      if (!userId || !webSessionHash || !sessionId) throw new CatalogQueryError('SESSION_LEASE_INVALID', 409, 'no live lease for this session', {});
      return { sessionId, userId, botId, familyId: 'A', status: 'ACTIVE' };
    },
  });
}

// BGE1 del lado del navegador, solo para pruebas (réplica de catalogFileCipher.ts): AES-256-GCM por trozos de 65.520 bytes en claro, IV =
// partIndex‖chunkIndex y AAD = "BGE1"‖keyId‖partIndex‖chunkIndex‖último‖plainSize. El Cloud nunca cifra ni descifra bytes de archivos.
const PLAIN_CHUNK = 65_520;
function gcmParams(keyId, partIndex, chunkIndex, chunks, plainSize) {
  const iv = Buffer.alloc(12); iv.writeUInt32BE(partIndex, 0); iv.writeBigUInt64BE(BigInt(chunkIndex), 4);
  const aad = Buffer.alloc(41); Buffer.from('BGE1', 'ascii').copy(aad, 0); Buffer.from(keyId.replace(/-/g, ''), 'hex').copy(aad, 4);
  aad.writeUInt32BE(partIndex, 20); aad.writeBigUInt64BE(BigInt(chunkIndex), 24); aad[32] = chunkIndex === chunks - 1 ? 1 : 0; aad.writeBigUInt64BE(BigInt(plainSize), 33);
  return { iv, aad };
}
function bge1Encrypt(rawKey, keyId, plain, partIndex = 0) {
  const chunks = Math.ceil(plain.length / PLAIN_CHUNK); const out = [];
  for (let i = 0; i < chunks; i++) {
    const { iv, aad } = gcmParams(keyId, partIndex, i, chunks, plain.length);
    const c = crypto.createCipheriv('aes-256-gcm', rawKey, iv); c.setAAD(aad);
    out.push(c.update(plain.subarray(i * PLAIN_CHUNK, (i + 1) * PLAIN_CHUNK)), c.final(), c.getAuthTag());
  }
  return Buffer.concat(out);
}
// Descifra el claro [offset, offset+length) leyendo solo los trozos cifrados que lo cubren (`readCipher(offset, length)`).
async function bge1ReadPlain(rawKey, keyId, plainSize, offset, length, readCipher, partIndex = 0) {
  const chunks = Math.ceil(plainSize / PLAIN_CHUNK); const first = Math.floor(offset / PLAIN_CHUNK); const last = Math.floor((offset + length - 1) / PLAIN_CHUNK);
  const cipherStart = first * (PLAIN_CHUNK + 16); const cipherEnd = Math.min(cipherSizeOf(plainSize), (last + 1) * (PLAIN_CHUNK + 16));
  const body = await readCipher(cipherStart, cipherEnd - cipherStart); const plain = [];
  for (let i = first; i <= last; i++) {
    const at = (i - first) * (PLAIN_CHUNK + 16); const n = Math.min(PLAIN_CHUNK, plainSize - i * PLAIN_CHUNK);
    const { iv, aad } = gcmParams(keyId, partIndex, i, chunks, plainSize);
    const d = crypto.createDecipheriv('aes-256-gcm', rawKey, iv); d.setAAD(aad); d.setAuthTag(body.subarray(at + n, at + n + 16));
    plain.push(d.update(body.subarray(at, at + n)), d.final());
  }
  const all = Buffer.concat(plain); const skip = offset - first * PLAIN_CHUNK;
  return all.subarray(skip, skip + length);
}

function uuidOf(seed) {
  const h = sha256(seed).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function keysFor(parts, seed) {
  const slots = [...new Set(parts.map((p) => p && p.slotKey).filter((s) => typeof s === 'string'))];
  return slots.map((slotKey) => ({
    slotKey, keyId: uuidOf(`id|${seed}|${slotKey}`), key: sha256(`key|${seed}|${slotKey}`).toString('base64url'),
    plainSha256: sha256(`plain|${slotKey}|${parts.filter((p) => p && p.slotKey === slotKey).map((p) => p.sha256).join(',')}`).toString('hex'),
  }));
}
function keyedIntent(intent, seed) {
  if (!intent || !Array.isArray(intent.parts) || intent.keys !== undefined) return intent;
  const parts = intent.parts.map((p) => (p && typeof p === 'object' && p.plainSize === undefined && plainOf(p.size) !== null ? { ...p, plainSize: plainOf(p.size) } : p));
  return { ...intent, parts, keys: keysFor(parts, seed) };
}

function withTestKeys(ops, { bindTo = 'Bot20' } = {}) {
  return Object.freeze({
    ...ops,
    async createOperation(args = {}) {
      const op = await ops.createOperation({ ...args, intent: keyedIntent(args.intent, `${args.userId}|${args.idempotencyKey}`) });
      if (bindTo && op.created) {
        for (const p of op.parts) await ops.bindSender({ userId: args.userId, era: args.era, epoch: args.epoch, operationId: op.operationId, partKey: p.partKey, senderId: bindTo });
      }
      return op;
    },
  });
}

// El servicio de operaciones con cajones y claves de prueba, envuelto por withTestKeys (para las pruebas que no tratan de claves).
const keyedOperations = (operations, options = {}) => withTestKeys(operations.createCatalogOperations({ drawers: testDrawers(), fileKeys: testFileKeys(), ...options }));

module.exports = { TEST_KEK, DRAWER_CHAT, TEST_SESSION, testKeyring, testFileKeys, plainOf, seedDrawer, seedDrawerBots, testDrawers, keyedIntent, withTestKeys, keyedOperations, bge1Encrypt, bge1ReadPlain };
