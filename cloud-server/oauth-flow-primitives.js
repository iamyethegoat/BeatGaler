'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');

// A flow id, and the secret of its cookie: 32 random bytes in base64url.
const FLOW_ID = /^[A-Za-z0-9_-]{43}$/;

function randomSecret(randomBytes) {
  const bytes = randomBytes(32);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new TypeError('OAuth requires 32 random bytes');
  return bytes.toString('base64url');
}

function secretHash(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('OAuth secret is required');
  return createHash('sha256').update(value).digest('hex');
}

function sameHash(a, b) {
  const sha256 = /^[a-f0-9]{64}$/;
  return typeof a === 'string' && typeof b === 'string' && sha256.test(a) && sha256.test(b)
    && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function remainingMs({ startedAt, now, limitMs }) {
  return Math.max(0, limitMs - Math.max(0, now - startedAt));
}

// The browser that comes back is the one that started if its flow cookie hashes to what the flow kept. Synchronous.
function proveFlowCookie({ expectedHash, proof }) {
  return typeof proof === 'string' && FLOW_ID.test(proof) && sameHash(secretHash(proof), expectedHash);
}

module.exports = { FLOW_ID, proveFlowCookie, randomSecret, secretHash, sameHash, remainingMs };
