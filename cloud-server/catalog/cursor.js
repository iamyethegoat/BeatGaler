'use strict';
// T06 — Cursores opacos firmados (C12-DECISION-RECORD §4.2, MATRIZ-V V02 §11).
//  token = base64url(payloadCanónico) + '.' + base64url(HMAC-SHA256(payloadCanónico))
//  - La firma se verifica en tiempo constante antes de confiar en cualquier campo.
//  - HMAC autentica, no cifra: el payload nunca lleva rutas de medios, secretos ni raw.
//  - kid desconocido o firma inválida → 400 CURSOR_INVALID; kid retirado conocido con firma válida → 409 CURSOR_STALE.
//  - Límite de token 16 KiB. Sin expiración temporal: revisión/era/época/generación/perfil invalidan (lo decide queries.js).
// Sin DB ni red.

const crypto = require('crypto');
const { canonicalJson, CatalogAuthorityError } = require('./authority');
const { readCatalogConfig, normalizeKeys, CURSOR_KEYS_ENV } = require('./config');

const CURSOR_VERSION = 1;
const CURSOR_MAX_BYTES = 16 * 1024;

class CatalogQueryError extends CatalogAuthorityError {
  constructor(code, status, message, detail = {}) { super(code, status, message, detail); this.name = 'CatalogQueryError'; }
}
// Errores comunes de los servicios del catálogo: entrada inválida (400) y recurso ajeno o inexistente (404, sin distinguirlos).
const inputInvalid = (reason, extra = {}) => new CatalogQueryError('INPUT_INVALID', 400, `input is invalid (${reason})`, { ...extra, reason });
const notFound = (what) => new CatalogQueryError('NOT_FOUND', 404, `${what} is not accessible`, {});
const invalid = (reason) => new CatalogQueryError('CURSOR_INVALID', 400, 'cursor is invalid', { reason });

const b64u = (buf) => Buffer.from(buf).toString('base64url');
function hmac(secret, text) { return crypto.createHmac('sha256', secret).update(text, 'utf8').digest(); }

// Claves desde el entorno: JSON [{kid, secret(hex|utf8), retired?}]. Sin variable → clave efímera del proceso
// (válida solo en LOCAL/CI de un proceso; T16 exige la variable en entornos activados).
function keysFromConfig(cursorKeys, { allowEphemeral = true, randomBytes = crypto.randomBytes } = {}) {
  if (cursorKeys) {
    if (cursorKeys.error) throw new Error(cursorKeys.error);
    const keys = cursorKeys.keys.map((key) => Object.freeze({ ...key, secret: Buffer.from(key.secret, 'hex') }));
    return { keys, source: 'env' };
  }
  if (!allowEphemeral) throw new Error(`${CURSOR_KEYS_ENV} is required`);
  return { keys: normalizeKeys([{ kid: 'ephemeral', secret: randomBytes(32) }]), source: 'ephemeral' };
}

function keysFromEnv(env, options) {
  return keysFromConfig(readCatalogConfig(env).cursorKeys, options);
}

function createCursorSigner({ keys, activeKid = null } = {}) {
  const ring = normalizeKeys(keys);
  const active = ring.find((k) => (activeKid ? k.kid === activeKid : !k.retired));
  if (!active || active.retired) throw new Error('active cursor key not found or retired');

  function sign(payload) {
    if (!payload || typeof payload !== 'object') throw new Error('cursor payload must be an object');
    const text = canonicalJson({ ...payload, v: CURSOR_VERSION, kid: active.kid });
    const token = `${b64u(text)}.${b64u(hmac(active.secret, text))}`;
    if (Buffer.byteLength(token, 'utf8') > CURSOR_MAX_BYTES) throw new CatalogQueryError('CURSOR_TOO_LARGE', 500, 'signed cursor exceeds 16 KiB', {});
    return token;
  }

  // Devuelve { payload, kid, retired }. Lanza CatalogQueryError 400 CURSOR_INVALID; kid retirado → 409 CURSOR_STALE.
  function verify(token) {
    if (typeof token !== 'string' || !token) throw invalid('FORMAT');
    if (Buffer.byteLength(token, 'utf8') > CURSOR_MAX_BYTES) throw invalid('TOO_LARGE');
    const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!m) throw invalid('FORMAT');
    let text; let payload;
    try { text = Buffer.from(m[1], 'base64url').toString('utf8'); payload = JSON.parse(text); } catch { throw invalid('FORMAT'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('FORMAT');
    if (payload.v !== CURSOR_VERSION) throw invalid('VERSION');
    const key = ring.find((k) => k.kid === payload.kid);
    if (!key) throw invalid('UNKNOWN_KEY');
    // Canonicalización obligatoria: un payload re-serializado de otra forma no es el firmado.
    if (canonicalJson(payload) !== text) throw invalid('NOT_CANONICAL');
    const expected = hmac(key.secret, text);
    const given = Buffer.from(m[2], 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw invalid('SIGNATURE');
    if (key.retired) throw new CatalogQueryError('CURSOR_STALE', 409, 'cursor was signed with a retired key', { reason: 'KEY_RETIRED' });
    return { payload, kid: key.kid };
  }

  return Object.freeze({ sign, verify, activeKid: active.kid, kids: ring.map((k) => k.kid) });
}

module.exports = { CURSOR_VERSION, CURSOR_MAX_BYTES, CURSOR_KEYS_ENV, CatalogQueryError, inputInvalid, notFound, createCursorSigner, keysFromEnv, keysFromConfig, normalizeKeys };
