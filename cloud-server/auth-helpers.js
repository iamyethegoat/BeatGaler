'use strict';

const crypto = require('node:crypto');

// The legacy accounts file that the cutover tools still read (cutover-snapshot-bundle, postgres-cutover-preparation).
const ACCOUNTS_FILE_NAME = 'accounts-data.json';

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function validEmailAsProvided(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function bearerTokenOptionalRequest(req) {
  const raw = String(req?.headers?.authorization || '');
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function sha256String(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function sha256Bytes(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

module.exports = {
  ACCOUNTS_FILE_NAME,
  normalizeEmail,
  validEmailAsProvided,
  bearerTokenOptionalRequest,
  sha256String,
  sha256Bytes,
};
