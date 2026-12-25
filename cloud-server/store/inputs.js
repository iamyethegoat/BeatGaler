'use strict';
// Lo que la tienda acepta del cliente, comprobado, y los errores que devuelve.

const { CatalogQueryError, inputInvalid } = require('../catalog/cursor');
const licenses = require('./licenses');

const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[^\s@<>"'.]{2,63}$/;

const conflict = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);
const rateLimited = (retryAfterMs) => new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs });
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());
const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;

// Nombre legal para el contrato: una línea, sin llaves (licenses.renderTerms las usa de relleno).
function legalNameOf(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (name.length < 2 || name.length > 120 || /[{}<>]/.test(name)) throw inputInvalid('LEGAL_NAME', { min: 2, max: 120 });
  return name;
}
function emailOf(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (email.length > 320 || !EMAIL_RE.test(email)) throw inputInvalid('EMAIL');
  return email;
}
function tierOf(raw) {
  if (!licenses.isTier(raw)) throw inputInvalid('TIER', { tiers: licenses.TIERS });
  return raw;
}
function priceOf(raw) {
  if (!Number.isSafeInteger(raw) || raw < licenses.PRICE_MIN_MINOR || raw > licenses.PRICE_MAX_MINOR) {
    throw inputInvalid('PRICE', { min: licenses.PRICE_MIN_MINOR, max: licenses.PRICE_MAX_MINOR });
  }
  return raw;
}
function countryOf(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z]{2}$/.test(raw)) throw inputInvalid('COUNTRY');
  return raw.toUpperCase();
}

module.exports = { conflict, rateLimited, iso, isText, legalNameOf, emailOf, tierOf, priceOf, countryOf };
