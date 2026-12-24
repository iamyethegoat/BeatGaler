'use strict';

const { requiredEnv } = require('../runtime-env');

const NATIVE_FLAG_ENV = 'BEATGALER_CATALOG_NATIVE_ENABLED';
const ACCOUNT_DELETION_FLAG_ENV = 'BEATGALER_ACCOUNT_DELETION_ENABLED';
const CURSOR_KEYS_ENV = 'BEATGALER_CATALOG_CURSOR_KEYS';
const GATEWAY_FLAG = 'BEATGALER_CATALOG_GATEWAY_ENABLED';
const G2_FLAG = 'BEATGALER_CATALOG_G2_APPROVED';
const OWNER_EXCEPTION_FLAG = 'BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED';
const WORKER_FLAG = 'BEATGALER_CATALOG_WORKER_ENABLED';

const trimmed = (value) => String(value || '').trim().toLowerCase();
const isTrue = (value) => trimmed(value) === 'true';

function normalizeKeys(keys, { redactKid = false } = {}) {
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('cursor signer requires at least one key');
  const out = keys.map((k) => {
    if (!k || typeof k.kid !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(k.kid)) throw new Error('cursor key kid must match ^[A-Za-z0-9_-]{1,32}$');
    const raw = Buffer.isBuffer(k.secret) ? null : String(k.secret || '');
    const secret = raw === null ? k.secret : Buffer.from(raw, /^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0 ? 'hex' : 'utf8');
    if (secret.length < 32) {
      const label = redactKid ? 'cursor key' : `cursor key ${k.kid}`;
      throw new Error(`${label} must have at least 32 bytes of secret`);
    }
    return Object.freeze({ kid: k.kid, secret, retired: k.retired === true });
  });
  if (new Set(out.map((k) => k.kid)).size !== out.length) throw new Error('cursor key kids must be unique');
  if (!out.some((k) => !k.retired)) throw new Error('cursor signer needs one active (non-retired) key');
  return out;
}

function readCursorKeys(raw) {
  if (!raw || !String(raw).trim()) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return Object.freeze({ error: `${CURSOR_KEYS_ENV} must be a JSON array` }); }
  try {
    const keys = normalizeKeys(parsed, { redactKid: true }).map((key) => Object.freeze({
      kid: key.kid, secret: key.secret.toString('hex'), retired: key.retired,
    }));
    return Object.freeze({ keys: Object.freeze(keys) });
  } catch (error) {
    return Object.freeze({ error: error.message });
  }
}

function readCatalogConfig(env = requiredEnv()) {
  const deletion = trimmed(env[ACCOUNT_DELETION_FLAG_ENV]);
  const prewarm = env.BEATGALER_CATALOG_DIRECT_PREWARM_BOTS;
  const historyEnabled = isTrue(env.BEATGALER_HISTORY_ENABLED);
  const doorsEnabled = isTrue(env.BEATGALER_DOORS_ENABLED);
  const socialEnabled = doorsEnabled && isTrue(env.BEATGALER_SOCIAL_ENABLED);
  return Object.freeze({
    nativeEnabled: isTrue(env[NATIVE_FLAG_ENV]),
    accountDeletionRequested: deletion === 'true' || deletion === '1',
    // The query factory reports invalid keys only when it mounts, at the existing startup gate.
    cursorKeys: readCursorKeys(env[CURSOR_KEYS_ENV]),
    gatewayEnabled: isTrue(env[GATEWAY_FLAG]),
    g2Approved: isTrue(env[G2_FLAG]),
    reusedBotRiskAccepted: isTrue(env[OWNER_EXCEPTION_FLAG]),
    production: ['production', 'prod'].includes(trimmed(env.BEATGALER_DEPLOYMENT_ENV || env.NODE_ENV)),
    directEnabled: isTrue(env.BEATGALER_CATALOG_DIRECT_ENABLED),
    prefixPacksEnabled: isTrue(env.BEATGALER_CATALOG_PREFIX_PACKS_ENABLED),
    // Shared-access doors stay off by default; while off the door routes answer 404.
    doorsEnabled,
    // Ola 5: friends and the Inbox, off by default; they also need the doors. While off, /social/v1 answers 404.
    socialEnabled,
    historyEnabled,
    coworkEnabled: historyEnabled && socialEnabled && isTrue(env.BEATGALER_COWORK_ENABLED),
    // Ola 8: the layered profile picture (/looks/v1), off by default; while off every /looks/v1 route answers 404.
    looksEnabled: isTrue(env.BEATGALER_LOOKS_ENABLED),
    // Ola 7: the beat store (/store/v1), off by default; it needs the doors. While off every store route answers 404.
    storeEnabled: doorsEnabled && isTrue(env.BEATGALER_STORE_ENABLED),
    // Ola 4: where the moderation alerts go (a new report or appeal). Empty: the alert is skipped; the CLI still lists the reports.
    moderationAlertTo: String(env.BEATGALER_MODERATION_ALERT_TO || '').trim(),
    journalDir: String(env.BEATGALER_CATALOG_JOURNAL_DIR || '').trim(),
    directPrewarmBots: prewarm === undefined || prewarm === '' ? 3 : Number(prewarm),
    // The worker toggle historically folds case without trimming.
    workerEnabled: String(env[WORKER_FLAG] || '').toLowerCase() === 'true',
    workerHealthMs: Number(env.BEATGALER_CATALOG_WORKER_HEALTH_MS || 60_000),
    workerPollMs: Number(env.BEATGALER_CATALOG_WORKER_POLL_MS || 1000),
  });
}

module.exports = {
  readCatalogConfig, normalizeKeys,
  NATIVE_FLAG_ENV, ACCOUNT_DELETION_FLAG_ENV, CURSOR_KEYS_ENV,
  GATEWAY_FLAG, G2_FLAG, OWNER_EXCEPTION_FLAG, WORKER_FLAG,
};
