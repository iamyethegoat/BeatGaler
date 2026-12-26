'use strict';

const { directEnv, telegramEnv } = require('./runtime-env');
const fs = require('fs');
const path = require('path');

const { createCatalogTelegramTransport } = require('./catalog-telegram-transport');
const { createManagedBotTokens } = require('./managed-bot-tokens');

const ROOT = __dirname;
function backendPath(value, fallbackName) {
  const raw = String(value || '').trim();
  if (!raw) return path.join(ROOT, fallbackName);
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
}

// The transport bot pool and its managed-token cache behind the catalog transport. Drawer membership (MASTER) lives in drawer-operator.js.
// The module instance below is the process one; tests build independent instances with their own files and fakes.
function createDirectTransportControl({
  managerBotFetch = (...args) => fetch(...args),
  managedTokenRetryPolicy,
} = {}) {
  const POOL_FILE = backendPath(directEnv.transportBotsFile(), 'transport-bots.local.json');
  const STATE_FILE = backendPath(directEnv.transportPoolState(), 'transport-pool-state.json');
  // Sent to the client inside the Direct session; the Cloud keeps no lease of its own.
  const HEARTBEAT_INTERVAL_MS = Math.max(30_000, Number(directEnv.heartbeatIntervalMs() || 60_000));
  const HEARTBEAT_TIMEOUT_MS = Math.max(60_000, Number(directEnv.heartbeatTimeoutMs() || 5 * 60_000));

  const { managerBotApiCall, resolveManagedToken, rotateManagedToken, tokenForCredentialVersion } =
    createManagedBotTokens({ managerBotFetch, managedTokenRetryPolicy });

  function enabled() {
    const raw = String(directEnv.transportEnabled() || 'true').trim().toLowerCase();
    if (['0', 'false', 'off', 'no'].includes(raw)) return false;
    return fs.existsSync(POOL_FILE) && Boolean(telegramEnv.apiId()) && Boolean(telegramEnv.apiHash());
  }

  function required(name) {
    const value = String(directEnv.credentialByName(name) || '').trim();
    if (!value) throw new Error(`Missing ${name}.`);
    return value;
  }

  function apiCredentials() {
    const apiId = Number(required('TELEGRAM_API_ID'));
    if (!Number.isInteger(apiId) || apiId <= 0) throw new Error('TELEGRAM_API_ID must be a positive integer.');
    return { apiId, apiHash: required('TELEGRAM_API_HASH') };
  }

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }

  function loadPool() {
    if (!fs.existsSync(POOL_FILE)) throw new Error(`Transport bot pool not found: ${POOL_FILE}`);
    const raw = readJson(POOL_FILE, null);
    const bots = Array.isArray(raw) ? raw : raw?.bots;
    if (!Array.isArray(bots) || bots.length === 0) throw new Error('Transport bot pool must contain at least one bot.');
    const seen = new Set();
    return bots.map((bot, index) => {
      const id = String(bot.id || bot.name || `bot-${index + 1}`).trim();
      if (!id || seen.has(id)) throw new Error(`Invalid or duplicate transport bot id: ${id || index + 1}`);
      seen.add(id);
      const managed = Boolean(bot.managed);
      const token = String(bot.token || '').trim();
      if (!managed && !token) throw new Error(`${id} needs token or managed=true.`);
      return {
        ...bot,
        id,
        managed,
        token,
        label: String(bot.label || id),
        telegram_user_id: bot.telegram_user_id ? String(bot.telegram_user_id) : null,
        telegram_username: bot.telegram_username ? String(bot.telegram_username).replace(/^@/, '') : null,
        manager_token_env: bot.manager_token_env ? String(bot.manager_token_env) : null,
      };
    });
  }

  // Read-only: the per-bot credential version (default 1) of the pool state file. It keys the managed-token cache,
  // the controlled-side temporary authorization and the Direct session. Nothing in the Cloud writes this file any
  // more; leases, operations or other fields left in it by earlier releases are ignored.
  function credentialVersion(botId) {
    const raw = readJson(STATE_FILE, {}) || {};
    const bots = raw.bots && typeof raw.bots === 'object' ? raw.bots : {};
    return Math.max(1, Number(bots[botId]?.credential_version || 1));
  }

  const catalogTransport = createCatalogTelegramTransport({
    loadPool,
    credentialVersion,
    tokenForCredentialVersion,
    apiCredentials,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
  });

  // Public pool identity only (drawer-operator.js), never a token.
  function poolStatus() {
    if (!fs.existsSync(POOL_FILE)) return { configured: false, bots: [] };
    const pool = loadPool();
    return {
      configured: enabled(),
      bots: pool.map(bot => ({
        id: bot.id,
        label: bot.label,
        managed: bot.managed,
        credential_version: credentialVersion(bot.id),
      })),
    };
  }

  return {
    poolStatus,
    catalogTransport,
    // Operator primitives over the same Bot API and managed-token path. Read-only towards the pool and its state file;
    // tokens are returned to the caller and never logged here.
    managedBots: Object.freeze({
      loadPool, resolveManagedToken, rotateManagedToken, managerBotApiCall,
    }),
  };
}

// The process instance: the Cloud and the catalog worker share its pool reads and its managed-token cache.
const { poolStatus, catalogTransport } = createDirectTransportControl();

module.exports = {
  poolStatus,
  catalogTransport,
  createDirectTransportControl,
};
