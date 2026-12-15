'use strict';

const { directEnv, telegramEnv } = require('./runtime-env');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const { createCatalogTelegramTransport } = require('./catalog-telegram-transport');

const ROOT = __dirname;
function backendPath(value, fallbackName) {
  const raw = String(value || '').trim();
  if (!raw) return path.join(ROOT, fallbackName);
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
}

// The transport bot pool, its managed-token cache and the MASTER membership primitives behind the catalog transport.
// The module instance below is the process one; tests build independent instances with their own files and fakes.
function createDirectTransportControl({
  managerBotFetch = (...args) => fetch(...args),
  managedTokenRetryPolicy,
} = {}) {
  const POOL_FILE = backendPath(directEnv.transportBotsFile(), 'transport-bots.local.json');
  const STATE_FILE = backendPath(directEnv.transportPoolState(), 'transport-pool-state.json');
  const MASTERS_FILE = backendPath(directEnv.mastersFile(), 'masters.local.json');
  const VAULT_REGISTRY_FILE = backendPath(directEnv.vaultRegistryFile(), 'vault-registry.json');
  // Sent to the client inside the Direct session; the Cloud keeps no lease of its own.
  const HEARTBEAT_INTERVAL_MS = Math.max(30_000, Number(directEnv.heartbeatIntervalMs() || 60_000));
  const HEARTBEAT_TIMEOUT_MS = Math.max(60_000, Number(directEnv.heartbeatTimeoutMs() || 5 * 60_000));
  const MANAGED_TOKEN_FETCH_RETRY_ATTEMPTS = Math.max(1, Math.min(3, Number(directEnv.managedTokenFetchRetryAttempts() || 3)));
  const MANAGED_TOKEN_FETCH_RETRY_BASE_MS = Math.max(25, Math.min(500, Number(directEnv.managedTokenFetchRetryBaseMs() || 150)));
  const MANAGED_TOKEN_FETCH_RETRY_MAX_MS = Math.max(MANAGED_TOKEN_FETCH_RETRY_BASE_MS, Math.min(1_000, Number(directEnv.managedTokenFetchRetryMaxMs() || 500)));
  const MANAGED_TOKEN_FETCH_TIMEOUT_MS = Math.max(500, Math.min(5_000, Number(directEnv.managedTokenFetchTimeoutMs() || 3_000)));
  const DIAG_DIR = backendPath(directEnv.diagnosticsDir(), 'diagnostics');
  const DIAG_FILE = path.join(DIAG_DIR, 'telegram-direct-control.txt');

  // Runtime-only material. Tokens never go to a JSON file.
  const managedTokenCache = new Map(); // bot_id -> { credentialVersion, token }; process memory only
  const managedTokenFetches = new Map();
  const managedTokenFetchRetryPolicy = {
    attempts: MANAGED_TOKEN_FETCH_RETRY_ATTEMPTS,
    baseMs: MANAGED_TOKEN_FETCH_RETRY_BASE_MS,
    maxMs: MANAGED_TOKEN_FETCH_RETRY_MAX_MS,
    timeoutMs: MANAGED_TOKEN_FETCH_TIMEOUT_MS,
    ...managedTokenRetryPolicy,
  };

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

  function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

  function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const payload = JSON.stringify(value, null, 2) + '\n';
    let fd = null;

    try {
      // Write + flush the complete replacement before exposing it. This keeps
      // the file valid even if the process/PC dies mid-write.
      fd = fs.openSync(tmp, 'wx');
      fs.writeFileSync(fd, payload, 'utf8');
      try { fs.fsyncSync(fd); } catch (_) {}
      fs.closeSync(fd);
      fd = null;

      // Windows can transiently reject rename() with EPERM/EBUSY/EACCES when
      // Defender, an indexer, or another process briefly has the destination
      // open. Do not fail the user operation for this short OS-level contention.
      const retryable = new Set(['EPERM', 'EBUSY', 'EACCES']);
      const maxAttempts = Math.max(1, Number(directEnv.poolStateRenameAttempts() || 8));
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          fs.renameSync(tmp, file);
          if (attempt > 1) {
            diag('POOL_STATE_RENAME_RECOVERED', { file: path.basename(file), attempt });
          }
          return;
        } catch (error) {
          lastError = error;
          if (!retryable.has(String(error?.code || '')) || attempt >= maxAttempts) throw error;
          const delayMs = Math.min(500, 25 * (2 ** (attempt - 1)));
          diag('POOL_STATE_RENAME_RETRY', {
            file: path.basename(file),
            attempt,
            delay_ms: delayMs,
            code: error?.code || null,
          });
          sleepSync(delayMs);
        }
      }
      if (lastError) throw lastError;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      // rename() removes tmp on success. On any failure, never leave stale
      // temporaries around to confuse a later run.
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    }
  }

  function nowIso() { return new Date().toISOString(); }
  function diag(event, fields = {}) {
    try {
      fs.mkdirSync(DIAG_DIR, { recursive: true });
      const safe = {};
      for (const [key, value] of Object.entries(fields || {})) {
        if (/token|api_hash|secret|password/i.test(key)) safe[key] = '<redacted>';
        else safe[key] = value;
      }
      fs.appendFileSync(DIAG_FILE, `${nowIso()} ${event} ${JSON.stringify(safe)}\n`, 'utf8');
    } catch (_) {}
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
    resolveBotIdentityViaHttp,
    masterForVault,
    Api,
    inviteAndPromote,
    managerBotApiCall,
    botMembershipError,
    wait,
  });

  function loadVaultRegistry() {
    const raw = readJson(VAULT_REGISTRY_FILE, { version: 1, vaults: {} }) || { version: 1, vaults: {} };
    if (!raw.vaults || typeof raw.vaults !== 'object') raw.vaults = {};
    return raw;
  }

  function loadMasterSession(config = null) {
    if (config?.session) return String(config.session).trim();
    if (config?.session_env) {
      const value = String(directEnv.credentialByName(String(config.session_env)) || '').trim();
      if (value) return value;
    }
    if (config?.session_file) {
      const file = path.resolve(String(config.session_file));
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    }
    const inline = String(telegramEnv.beatGalerMasterSession() || telegramEnv.masterSession() || '').trim();
    if (inline) return inline;
    const envFile = String(telegramEnv.masterSessionFile() || '').trim();
    const candidates = [envFile && path.resolve(envFile), path.join(ROOT, 'master-session.txt')].filter(Boolean);
    for (const file of candidates) if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    throw new Error('MASTER Telegram session is not configured.');
  }

  function loadMasters() {
    if (fs.existsSync(MASTERS_FILE)) {
      const raw = readJson(MASTERS_FILE, null);
      const masters = Array.isArray(raw) ? raw : raw?.masters;
      if (Array.isArray(masters) && masters.length) {
        return masters.map((m, i) => ({ ...m, id: String(m.id || `Master${String(i + 1).padStart(2, '0')}`) }));
      }
    }
    return [{ id: 'Master01' }];
  }

  function markedChatId(entity) {
    if (!entity?.id) return null;
    const raw = entity.id.toString();
    if (entity.className === 'Channel' || entity.megagroup || entity.broadcast) return `-100${raw}`;
    if (entity.className === 'Chat') return `-${raw}`;
    return raw;
  }

  async function openMaster(config) {
    const { apiId, apiHash } = apiCredentials();
    const client = new TelegramClient(new StringSession(loadMasterSession(config)), apiId, apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      useWSS: false,
    });
    try { client.setLogLevel?.('none'); } catch (_) {}
    await client.connect();
    if (!(await client.checkAuthorization())) {
      await client.disconnect();
      throw new Error(`${config?.id || 'MASTER'} session is not authorized.`);
    }
    return client;
  }

  async function resolveVault(client, chatId) {
    const wanted = String(chatId);
    for await (const dialog of client.iterDialogs({ limit: Number(telegramEnv.masterDialogLimit() || 1000) })) {
      if (markedChatId(dialog.entity) === wanted) return dialog.entity;
    }
    const error = new Error(`MASTER cannot find private vault ${wanted}.`);
    error.code = 'MASTER_VAULT_NOT_FOUND';
    throw error;
  }

  async function masterForVault(chatId) {
    const key = String(chatId);
    const masters = loadMasters();
    const registry = loadVaultRegistry();
    const assigned = registry.vaults[key]?.master_id;
    const ordered = assigned
      ? [...masters.filter(m => m.id === assigned), ...masters.filter(m => m.id !== assigned)]
      : masters;
    let lastError = null;
    let globalError = null;
    for (const config of ordered) {
      let client = null;
      try {
        client = await openMaster(config);
        const vault = await resolveVault(client, key);
        if (!registry.vaults[key] || registry.vaults[key].master_id !== config.id) {
          registry.vaults[key] = {
            master_id: config.id,
            assigned_at: registry.vaults[key]?.assigned_at || nowIso(),
            discovered_at: nowIso(),
          };
          writeJsonAtomic(VAULT_REGISTRY_FILE, registry);
        }
        return { config, client, vault };
      } catch (error) {
        lastError = error;
        if (error?.code !== 'MASTER_VAULT_NOT_FOUND') globalError = error;
        try { if (client) await client.disconnect(); } catch (_) {}
      }
    }
    throw globalError || lastError || new Error(`No MASTER could resolve vault ${key}.`);
  }

  async function managerBotApiCall(token, method, payload, options = {}) {
    // FormData only for operator tools that upload a small generated file (scripts/bot-pool-probe.cjs); JSON otherwise.
    const multipart = typeof FormData === 'function' && payload instanceof FormData;
    const response = await managerBotFetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      ...(multipart ? { body: payload } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.ok) {
      const error = new Error(body.description || `${method} failed (${response.status}).`);
      // API responses are deliberately non-retryable here. This retry is only
      // a narrow guard for transient transport/fetch failures.
      error.manager_bot_api_response = true;
      error.http_status = Number(response.status) || null;
      error.api_error_code = Number(body?.error_code) || null;
      error.retry_after = Number(body?.parameters?.retry_after) || null;
      throw error;
    }
    return body.result;
  }

  function boundedDiagnosticValue(value) {
    const text = String(value || '').trim();
    return text ? text.slice(0, 120) : null;
  }

  function managedTokenErrorDiagnostic(error) {
    const cause = error?.cause;
    return {
      error_class: boundedDiagnosticValue(error?.name) || 'Error',
      error_code: boundedDiagnosticValue(error?.code),
      http_status: Number.isInteger(error?.http_status) ? error.http_status : null,
      api_error_code: Number.isInteger(error?.api_error_code) ? error.api_error_code : null,
      cause_class: boundedDiagnosticValue(cause?.name),
      cause_code: boundedDiagnosticValue(cause?.code),
      errno: boundedDiagnosticValue(error?.errno || cause?.errno),
    };
  }

  function transientManagedTokenFetchError(error) {
    if (!error || error.manager_bot_api_response === true) return false;
    const cause = error.cause || {};
    const codes = new Set([
      error.code, cause.code, error.errno, cause.errno,
    ].map(value => String(value || '').toUpperCase()));
    if ([
      'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN',
      'ENOTFOUND', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
    ].some(code => codes.has(code))) return true;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true;
    const message = `${error?.message || ''} ${cause?.message || ''}`;
    return error?.name === 'TypeError' && /fetch failed|socket hang up|network error/i.test(message);
  }

  function managedTokenRetryDelayMs(attempt) {
    return Math.min(
      managedTokenFetchRetryPolicy.maxMs,
      managedTokenFetchRetryPolicy.baseMs * (2 ** Math.max(0, attempt - 1)),
    );
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function getManagedTokenWithRetry(managerToken, botConfig) {
    let lastError = null;
    const { attempts } = managedTokenFetchRetryPolicy;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const startedAt = performance.now();
      try {
        const token = await managerBotApiCall(
          managerToken,
          'getManagedBotToken',
          { user_id: Number(botConfig.telegram_user_id) },
          { signal: AbortSignal.timeout(managedTokenFetchRetryPolicy.timeoutMs) },
        );
        if (attempt > 1) {
          diag('MANAGED_TOKEN_FETCH_RECOVERED', {
            attempt,
            duration_ms: Math.round(performance.now() - startedAt),
          });
        }
        return token;
      } catch (error) {
        lastError = error;
        const retryable = transientManagedTokenFetchError(error);
        const durationMs = Math.round(performance.now() - startedAt);
        const detail = {
          attempt,
          attempts,
          duration_ms: durationMs,
          timeout_ms: managedTokenFetchRetryPolicy.timeoutMs,
          retryable,
          ...managedTokenErrorDiagnostic(error),
        };
        if (!retryable || attempt >= attempts) {
          diag('MANAGED_TOKEN_FETCH_FAILED', detail);
          throw error;
        }
        const delayMs = managedTokenRetryDelayMs(attempt);
        diag('MANAGED_TOKEN_FETCH_RETRY', { ...detail, delay_ms: delayMs });
        await wait(delayMs);
      }
    }
    throw lastError || new Error('Managed token fetch failed.');
  }

  // Transport tokens are fetched just in time and cached per credential version; the Cloud never rotates them on its
  // own (rotateManagedToken is an operator primitive).
  async function resolveBotIdentityViaHttp(token) {
    // Control-plane metadata lookup only. This is ordinary HTTPS Bot API and
    // does not create an MTProto bot authorization/session.
    const me = await managerBotApiCall(token, 'getMe', {});
    return {
      telegram_user_id: me?.id ? String(me.id) : null,
      telegram_username: me?.username ? String(me.username).replace(/^@/, '') : null,
    };
  }

  async function resolveManagedToken(botConfig) {
    if (!botConfig.managed) return botConfig.token;
    if (!botConfig.telegram_user_id || !botConfig.manager_token_env) {
      throw new Error(`${botConfig.id}: managed bot requires telegram_user_id and manager_token_env.`);
    }
    const managerToken = String(directEnv.credentialByName(botConfig.manager_token_env) || '').trim();
    if (!managerToken) throw new Error(`${botConfig.id}: missing ${botConfig.manager_token_env}.`);
    const token = await getManagedTokenWithRetry(managerToken, botConfig);
    if (!token) throw new Error(`${botConfig.id}: Telegram returned no managed token.`);
    return String(token);
  }

  async function tokenForCredentialVersion(botConfig, credentialVersion) {
    if (!botConfig.managed) return botConfig.token;
    const botId = String(botConfig.id);
    const version = Number(credentialVersion);
    const cached = managedTokenCache.get(botId);
    if (cached?.credentialVersion === version) return cached.token;
    const key = `${botId}:${version}`;
    let pending = managedTokenFetches.get(key);
    if (!pending) {
      pending = resolveManagedToken(botConfig).then(token => {
        if (!managedTokenCache.has(botId) || managedTokenCache.get(botId).credentialVersion <= version) {
          managedTokenCache.set(botId, { credentialVersion: version, token });
        }
        return token;
      }).finally(() => managedTokenFetches.delete(key));
      managedTokenFetches.set(key, pending);
    }
    return pending;
  }

  async function rotateManagedToken(botConfig) {
    if (!botConfig.managed) throw new Error(`${botConfig.id}: automatic token rotation requires managed=true.`);
    const managerToken = String(directEnv.credentialByName(botConfig.manager_token_env) || '').trim();
    if (!managerToken) throw new Error(`${botConfig.id}: missing ${botConfig.manager_token_env}.`);
    const replacement = await managerBotApiCall(managerToken, 'replaceManagedBotToken', { user_id: Number(botConfig.telegram_user_id) });
    if (!replacement) throw new Error(`${botConfig.id}: Telegram returned no replacement token.`);
    return String(replacement);
  }


  function directBotAdminRights() {
    return new Api.ChatAdminRights({ deleteMessages: false, editMessages: false,
      pinMessages: false, other: true });
  }

  async function inviteAndPromote(master, vault, botEntity) {
    try {
      await master.invoke(new Api.channels.InviteToChannel({ channel: vault, users: [botEntity] }));
    } catch (error) {
      const msg = String(error?.errorMessage || error?.message || error);
      if (!/USER_ALREADY_PARTICIPANT/i.test(msg)) throw error;
    }
    // The bot may write its own media. MASTER documents must remain protected
    // from a client holding the temporary bot credential.
    await master.invoke(new Api.channels.EditAdmin({
      channel: vault,
      userId: botEntity,
      adminRights: directBotAdminRights(),
      rank: 'BeatGaler',
    }));
  }

  function botMembershipError(error) {
    const message = String(error?.errorMessage || error?.message || error || '');
    const status = Number(error?.http_status || error?.api_error_code || 0) || null;
    return {
      message,
      status,
      absent: /chat not found|bot was kicked|bot is not a member|forbidden|USER_NOT_PARTICIPANT|CHANNEL_PRIVATE/i.test(message),
    };
  }

  // Operator diagnostic (GET /transport/status): public pool identity only, never a token.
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
    // Operator tools (scripts/bot-pool-probe.cjs) reuse the same Bot API, managed-token and membership primitives.
    // Read-only towards the pool and its state file; tokens are returned to the caller and never logged here.
    managedBots: Object.freeze({
      loadPool, resolveManagedToken, rotateManagedToken, managerBotApiCall, inviteAndPromote,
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
