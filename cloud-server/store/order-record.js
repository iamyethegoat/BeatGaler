'use strict';
// Un pedido por dentro: su enlace personal (derivado, nunca guardado), el correo del comprador (cifrado), el titular de sus claves y su
// historial.

const crypto = require('crypto');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');

const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const ORDER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const orderHolder = (orderId) => `order:${orderId}`;
const orderPath = (token) => `/o/${token}`;

// El enlace personal de un pedido se DERIVA (como los de packs y enlaces): HMAC de una clave del anillo del servidor sobre el id del pedido,
// 128 bits. Solo se guarda su sha256; el Cloud puede volver a calcularlo para el correo o para «mis compras».
function createOrderTokens({ keyring }) {
  if (!keyring || typeof keyring.resolveKey !== 'function' || !Number.isInteger(keyring.activeKeyVersion)) {
    throw new Error('the store requires the server keyring');
  }
  const keys = new Map();
  const keyOf = (v) => {
    if (!keys.has(v)) keys.set(v, Buffer.from(crypto.hkdfSync('sha256', keyring.resolveKey(v), Buffer.alloc(0), 'bg-store-order-token:v1', 32)));
    return keys.get(v);
  };
  const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
  function tokenFor(orderId, kekVersion = keyring.activeKeyVersion) {
    const token = crypto.createHmac('sha256', keyOf(kekVersion)).update(orderId).digest().subarray(0, 16).toString('base64url');
    return { token, tokenHash: hashOf(token), kekVersion };
  }
  return Object.freeze({ tokenFor, hashOf });
}

// El correo del comprador, cifrado con el anillo del servidor y ligado a su pedido.
function createEmailBox({ keyring }) {
  const aad = (orderId) => `bg-store-buyer-email:v1|${orderId}`;
  return Object.freeze({
    seal(orderId, email) {
      const s = encryptSecretForStorage(email, { key: keyring.encryptKey, keyVersion: keyring.activeKeyVersion, aad: aad(orderId) });
      return `${s.keyVersion}.${s.nonce.toString('base64url')}.${s.ciphertext.toString('base64url')}`;
    },
    open(orderId, stored) {
      const [v, nonce, ciphertext] = String(stored).split('.');
      return decryptSecretFromStorage({ nonce: Buffer.from(nonce, 'base64url'), ciphertext: Buffer.from(ciphertext, 'base64url'), keyVersion: Number(v) },
        { resolveKey: keyring.resolveKey, aad: aad(orderId) });
    },
  });
}

// Un paso de un pedido, con hora, IP y navegador: la prueba de entrega ante una disputa.
function recordEvent(client, orderId, kind, { ip = null, ua = null, detail = {} } = {}) {
  return client.query('INSERT INTO store_order_events(order_id, kind, ip, ua, detail_json) VALUES ($1, $2, $3, $4, $5)',
    [orderId, kind, ip ? String(ip).slice(0, 64) : null, ua ? String(ua).slice(0, 512) : null, JSON.stringify(detail)]);
}

module.exports = { TOKEN_RE, ORDER_ID_RE, orderHolder, orderPath, createOrderTokens, createEmailBox, recordEvent };
