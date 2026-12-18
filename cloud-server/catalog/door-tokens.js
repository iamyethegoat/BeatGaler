'use strict';
// Ola 3 · S2 — tokens de las puertas PACK y LINK (DISENO-OLA3 §0.2, §3.1). Puro: sin SQL, sin red y sin reloj.
// El token se DERIVA: HMAC-SHA256 de una clave del anillo del servidor sobre `${ownerId}|${doorId}`, recortado a 16 bytes (128 bits,
// 22 caracteres base64url). Así solo se guarda su sha256 (access_doors.token_hash) y la versión de la clave (token_kek_version), y el dueño
// puede volver a copiar su enlace cuando quiera: se recalcula. K(v) = HKDF-SHA256(anillo(v), salt vacío, info 'bg-door-token:v1', 32).
// El token nunca va a logs, a errores ni a access_door_requests.result_json.

const crypto = require('crypto');

const TOKEN_BYTES = 16;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const HKDF_INFO = 'bg-door-token:v1';

const tokenHashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const sharePath = (kind, token) => (kind === 'PACK' ? `/p/${token}` : `/l/${token}`);

function createDoorTokens({ keyring } = {}) {
  if (!keyring || typeof keyring.resolveKey !== 'function' || !Number.isInteger(keyring.activeKeyVersion)) {
    throw new Error('createDoorTokens requires the server keyring { activeKeyVersion, resolveKey }');
  }
  const keys = new Map(); // versión → K(v); el anillo no cambia mientras vive el proceso

  function keyOf(version) {
    if (!keys.has(version)) keys.set(version, Buffer.from(crypto.hkdfSync('sha256', keyring.resolveKey(version), Buffer.alloc(0), HKDF_INFO, 32)));
    return keys.get(version);
  }

  function tokenFor({ ownerId, doorId, kekVersion = keyring.activeKeyVersion } = {}) {
    if (typeof ownerId !== 'string' || !ownerId || typeof doorId !== 'string' || !doorId) throw new TypeError('tokenFor requires ownerId and doorId');
    if (!Number.isInteger(kekVersion) || kekVersion <= 0) throw new TypeError('tokenFor requires a positive kekVersion');
    const token = crypto.createHmac('sha256', keyOf(kekVersion)).update(`${ownerId}|${doorId}`).digest().subarray(0, TOKEN_BYTES).toString('base64url');
    return { token, tokenHash: tokenHashOf(token), kekVersion };
  }

  return Object.freeze({ tokenFor });
}

module.exports = { TOKEN_BYTES, TOKEN_RE, createDoorTokens, tokenHashOf, sharePath };
