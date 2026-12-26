'use strict';
// Validación de la intención de una transferencia (IMPORT o REPLACE): partes, claves y metadatos. Reglas puras, sin SQL.

const { CatalogQueryError, inputInvalid } = require('./cursor');
const { VERSION_RE } = require('./inputs');
const rules = require('./metadata-rules');
const fileKeysMod = require('./file-keys');
const { SHA_RE } = require('./transfer-rows');

const PARTS_MAX = 64;
const INTENT_MAX_BYTES = 64 * 1024;
const SLOT_RE = /^(MASTER|ARTWORK|PROJECT|FILES:[0-9]{1,6})$/;
const ROLES = Object.freeze(['MASTER', 'WAV', 'ARTWORK', 'PROJECT', 'SAMPLES', 'STEMS', 'LOOP']);
const SLOT_ROLE = Object.freeze({ MASTER: ['MASTER'], ARTWORK: ['ARTWORK'], PROJECT: ['PROJECT'] });

// ---------- validación de la intención ----------
// BGE1: cada parte declara su tamaño en claro y su tamaño y hash cifrados (los bytes que guarda Telegram). Dentro de un slot las partes van
// de 0 a n-1 y la parte i lleva el claro [Σ plainSize_j<i, +plainSize_i), cifrado con su partIndex y la clave del slot.
function validateParts(parts) {
  if (!Array.isArray(parts) || parts.length < 1) throw inputInvalid('PARTS_EMPTY');
  if (parts.length > PARTS_MAX) throw inputInvalid('PARTS_TOO_MANY', { max: PARTS_MAX });
  const seenKeys = new Set();
  const seenSlot = new Set();
  const out = [];
  for (const [i, p] of parts.entries()) {
    if (!p || typeof p !== 'object') throw inputInvalid('PART', { index: i });
    const partKey = String(p.partKey ?? `${p.slotKey}:${p.partIndex ?? 0}`);
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(partKey)) throw inputInvalid('PART_KEY', { index: i });
    if (typeof p.slotKey !== 'string' || !SLOT_RE.test(p.slotKey)) throw inputInvalid('SLOT_KEY', { index: i });
    if (!ROLES.includes(p.role)) throw inputInvalid('ROLE', { index: i, allowed: ROLES });
    if (SLOT_ROLE[p.slotKey] && !SLOT_ROLE[p.slotKey].includes(p.role)) throw inputInvalid('ROLE_SLOT_MISMATCH', { index: i });
    const partIndex = p.partIndex ?? 0;
    if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex > 999_999) throw inputInvalid('PART_INDEX', { index: i });
    if (!Number.isSafeInteger(p.size) || p.size <= 0) throw inputInvalid('PART_SIZE', { index: i });
    if (!Number.isSafeInteger(p.plainSize) || p.plainSize <= 0) throw inputInvalid('PLAIN_SIZE', { index: i });
    if (p.size !== fileKeysMod.cipherSizeOf(p.plainSize)) throw inputInvalid('CIPHER_SIZE', { index: i });
    if (typeof p.sha256 !== 'string' || !SHA_RE.test(p.sha256)) throw inputInvalid('PART_SHA256', { index: i });
    if (p.filename !== undefined && p.filename !== null && (typeof p.filename !== 'string' || p.filename.length > 512))
      throw inputInvalid('PART_FILENAME', { index: i });
    if (p.mime !== undefined && p.mime !== null && (typeof p.mime !== 'string' || p.mime.length > 128))
      throw inputInvalid('PART_MIME', { index: i });
    if (seenKeys.has(partKey)) throw inputInvalid('PART_KEY_DUPLICATE', { partKey });
    const slotIdx = `${p.slotKey}#${partIndex}`;
    if (seenSlot.has(slotIdx)) throw inputInvalid('PART_SLOT_DUPLICATE', { slotKey: p.slotKey, partIndex });
    seenKeys.add(partKey);
    seenSlot.add(slotIdx);
    out.push({
      partKey,
      slotKey: p.slotKey,
      role: p.role,
      partIndex,
      plainSize: p.plainSize,
      size: p.size,
      sha256: p.sha256,
      filename: p.filename ?? null,
      mime: p.mime ?? null,
    });
  }
  const counts = new Map();
  for (const p of out) counts.set(p.slotKey, (counts.get(p.slotKey) || 0) + 1);
  for (const p of out) if (p.partIndex >= counts.get(p.slotKey)) throw inputInvalid('PART_INDEX_GAP', { slotKey: p.slotKey });
  return out;
}
// Una clave por slot, ni más ni menos. La clave en crudo se valida aquí, pero no entra en la intención, en su hash ni en intent_json.
function validateKeys(keys, parts) {
  const slots = new Set(parts.map((p) => p.slotKey));
  if (!Array.isArray(keys) || keys.length !== slots.size) throw inputInvalid('KEYS');
  const seenSlot = new Set();
  const seenId = new Set();
  const out = [];
  for (const k of keys) {
    if (!k || typeof k !== 'object' || !slots.has(k.slotKey) || seenSlot.has(k.slotKey)) throw inputInvalid('KEYS');
    if (!fileKeysMod.isKeyId(k.keyId) || seenId.has(k.keyId)) throw inputInvalid('KEY_ID', { slotKey: k.slotKey });
    if (!fileKeysMod.decodeRawKey(k.key)) throw inputInvalid('KEY_BYTES', { slotKey: k.slotKey });
    if (typeof k.plainSha256 !== 'string' || !SHA_RE.test(k.plainSha256)) throw inputInvalid('PLAIN_SHA256', { slotKey: k.slotKey });
    seenSlot.add(k.slotKey);
    seenId.add(k.keyId);
    out.push({ slotKey: k.slotKey, keyId: k.keyId, plainSha256: k.plainSha256 });
  }
  return out.sort((a, b) => (a.slotKey < b.slotKey ? -1 : 1));
}
// `artworkRemoval` (con historial): un REPLACE admite `metadata.artwork: null` = retirar la portada en la misma versión, como el PATCH.
function validateIntent(input, { artworkRemoval = false } = {}) {
  const kind = input?.kind;
  if (!['IMPORT', 'REPLACE', 'PURGE'].includes(kind)) throw inputInvalid('OPERATION_KIND');
  if (kind === 'PURGE')
    throw new CatalogQueryError(
      'INPUT_INVALID',
      400,
      'PURGE is a durable purge intent handled by catalog/purge.js (POST /operations {kind: PURGE})',
      { reason: 'PURGE_ROUTE' },
    );
  const parts = validateParts(input.parts);
  const keys = validateKeys(input.keys, parts);
  if (kind === 'IMPORT' && !parts.some((p) => p.slotKey === 'MASTER')) throw inputInvalid('IMPORT_REQUIRES_MASTER');
  let metadata = null;
  if (input.metadata !== undefined && input.metadata !== null) {
    const v = rules.validatePatch(input.metadata, { allowArtworkRemoval: artworkRemoval && kind === 'REPLACE' });
    if (!v.ok) throw inputInvalid('METADATA', { errors: v.errors });
    metadata = v.set;
    if ('artwork' in metadata && (metadata.crop != null || parts.some((p) => p.slotKey === 'ARTWORK')))
      throw inputInvalid('ARTWORK_REMOVED_AND_SET');
  }
  if (kind === 'IMPORT' && (!metadata || typeof metadata.name !== 'string')) throw inputInvalid('IMPORT_REQUIRES_NAME');
  let beatId = null;
  let expectedVersion = null;
  if (kind === 'REPLACE') {
    if (typeof input.beatId !== 'string' || !input.beatId) throw inputInvalid('BEAT_ID');
    beatId = input.beatId;
    if (!VERSION_RE.test(String(input.expectedVersion ?? ''))) throw inputInvalid('EXPECTED_VERSION');
    expectedVersion = String(input.expectedVersion);
  }
  // T5 (límite + 1): el beat que un invitado trae al crear su cuenta entra aunque la biblioteca esté llena, hasta un beat por encima del límite y
  // nunca más. La marca viaja en el intent (y en su hash) solo cuando es cierta, así que un import corriente no cambia.
  if (input.guest !== undefined && (typeof input.guest !== 'boolean' || kind !== 'IMPORT')) throw inputInvalid('GUEST');
  const intent = { kind, parts, keys, metadata, beatId, expectedVersion, ...(input.guest === true ? { guest: true } : {}) };
  if (Buffer.byteLength(JSON.stringify(intent), 'utf8') > INTENT_MAX_BYTES)
    throw new CatalogQueryError('PAYLOAD_TOO_LARGE', 413, 'intent exceeds 64 KiB', { max_bytes: INTENT_MAX_BYTES });
  return intent;
}

module.exports = { PARTS_MAX, validateIntent };
