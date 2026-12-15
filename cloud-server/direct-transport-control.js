'use strict';

const { directEnv, telegramEnv } = require('./runtime-env');
const nativeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

const {
  createCatalogTelegramTransport,
  configureCatalogTelegramTransport: configureSharedCatalogTransport,
} = require('./catalog-telegram-transport');

const ROOT = __dirname;
function backendPath(value, fallbackName) {
  const raw = String(value || '').trim();
  if (!raw) return path.join(ROOT, fallbackName);
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
}

// The production instance installs into the shared server-side catalog boundary.
// Independent instances use a private catalog transport and their own runtime state.
function createDirectTransportControl({
  fs = nativeFs,
  managerBotFetch = (...args) => fetch(...args),
  managedTokenRetryPolicy,
  monotonicNow = () => performance.now(),
  scheduleInterval = setInterval,
  scheduleTimeout = setTimeout,
  configureCatalogTelegramTransport = createCatalogTelegramTransport,
} = {}) {
  const POOL_FILE = backendPath(directEnv.transportBotsFile(), 'transport-bots.local.json');
  const STATE_FILE = backendPath(directEnv.transportPoolState(), 'transport-pool-state.json');
  const MASTERS_FILE = backendPath(directEnv.mastersFile(), 'masters.local.json');
  const VAULT_REGISTRY_FILE = backendPath(directEnv.vaultRegistryFile(), 'vault-registry.json');
  const MASTER_SOFT_LIMIT = Number(directEnv.masterVaultSoftLimit() || directEnv.masterGroupLimit() || 400);
  const POOL_LOCK_FILE = `${STATE_FILE}.lock`;
  const PROCESS_INSTANCE_ID = crypto.randomBytes(8).toString('hex');
  const HEARTBEAT_INTERVAL_MS = Math.max(30_000, Number(directEnv.heartbeatIntervalMs() || 60_000));
  const HEARTBEAT_TIMEOUT_MS = Math.max(60_000, Number(directEnv.heartbeatTimeoutMs() || 5 * 60_000));
  const TOKEN_ROTATION_ENABLED = ['1','true','on','yes'].includes(String(directEnv.tokenRotationEnabled() || 'false').trim().toLowerCase());
  const DATA_OPERATION_TTL_MS = Math.max(15 * 60_000, Number(directEnv.dataOperationTtlMs() || 4 * 60 * 60_000));
  // INDEX locks are renewable leases.  A dead tab therefore releases quickly,
  // while a deliberately paused but still-live Worker keeps renewing its lease.
  const INDEX_OPERATION_LIVENESS_TIMEOUT_MS = Math.max(5_000, Number(directEnv.indexOperationLivenessTimeoutMs() || 15_000));
  const MANAGED_TOKEN_FETCH_RETRY_ATTEMPTS = Math.max(1, Math.min(3, Number(directEnv.managedTokenFetchRetryAttempts() || 3)));
  const MANAGED_TOKEN_FETCH_RETRY_BASE_MS = Math.max(25, Math.min(500, Number(directEnv.managedTokenFetchRetryBaseMs() || 150)));
  const MANAGED_TOKEN_FETCH_RETRY_MAX_MS = Math.max(MANAGED_TOKEN_FETCH_RETRY_BASE_MS, Math.min(1_000, Number(directEnv.managedTokenFetchRetryMaxMs() || 500)));
  const MANAGED_TOKEN_FETCH_TIMEOUT_MS = Math.max(500, Math.min(5_000, Number(directEnv.managedTokenFetchTimeoutMs() || 3_000)));
  const DIAG_DIR = backendPath(directEnv.diagnosticsDir(), 'diagnostics');
  const DIAG_FILE = path.join(DIAG_DIR, 'telegram-direct-control.txt');

  // Runtime-only material. Tokens never go to the JSON state file.
  const managedTokenCache = new Map(); // bot_id -> { credentialVersion, token }; process memory only
  const managedTokenFetches = new Map();
  const botRotationLocks = new Map();
  const leaseCleanupLocks = new Map();
  const unconfirmedOperationSince = new Map();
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

  function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const payload = JSON.stringify(value, null, 2) + '\n';
    let fd = null;

    try {
      // Write + flush the complete replacement before exposing it. This keeps
      // transport-pool-state.json valid even if the process/PC dies mid-write.
      fd = fs.openSync(tmp, 'wx');
      fs.writeFileSync(fd, payload, 'utf8');
      try { fs.fsyncSync(fd); } catch (_) {}
      fs.closeSync(fd);
      fd = null;

      // Windows can transiently reject rename() with EPERM/EBUSY/EACCES when
      // Defender, an indexer, or another process briefly has the destination
      // open. The pool mutation is already protected by POOL_LOCK_FILE, so do
      // not fail the user operation for this short OS-level contention.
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
  function todayKey() { return nowIso().slice(0, 10); }
  function parseTime(value) {
    const n = Date.parse(String(value || ''));
    return Number.isFinite(n) ? n : 0;
  }
  function elapsedSinceMonotonic(value) {
    const elapsed = monotonicNow() - Number(value || 0);
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  }
  function operationLivenessTimeout(op) {
    return op?.kind === 'get_index' || op?.kind === 'replace_index'
      ? INDEX_OPERATION_LIVENESS_TIMEOUT_MS
      : DATA_OPERATION_TTL_MS;
  }
  function operationLivenessAge(op, opId) {
    // performance.now() is process-local and monotonic.  A persisted operation
    // from an earlier process has no comparable monotonic timestamp, so it gets
    // a bounded re-confirmation grace period instead of trusting wall-clock age.
    if (op?.liveness_owner_instance === PROCESS_INSTANCE_ID && Number.isFinite(Number(op?.last_liveness_monotonic_ms))) {
      return elapsedSinceMonotonic(op.last_liveness_monotonic_ms);
    }
    const key = String(opId || op?.operation_id || 'unknown');
    let firstSeen = unconfirmedOperationSince.get(key);
    if (firstSeen === undefined) {
      firstSeen = monotonicNow();
      unconfirmedOperationSince.set(key, firstSeen);
    }
    return elapsedSinceMonotonic(firstSeen);
  }
  function operationIsStale(op, opId) {
    return !op || operationLivenessAge(op, opId) >= operationLivenessTimeout(op);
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

  function defaultBotState() {
    return {
      generation: 0,
      credential_version: 1,
      rotation_pending: false,
      quarantined: false,
      quarantine_reason: null,
      last_assigned_at: null,
    };
  }

  function normalizeState(pool) {
    const raw = readJson(STATE_FILE, {}) || {};
    const ids = pool.map(b => b.id);
    const state = {
      version: 4,
      bots: raw.bots && typeof raw.bots === 'object' ? raw.bots : {},
      leases: raw.leases && typeof raw.leases === 'object' ? raw.leases : {},
      operations: raw.operations && typeof raw.operations === 'object' ? raw.operations : {},
      metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {},
      rotation: raw.rotation && typeof raw.rotation === 'object' ? raw.rotation : {},
    };

    // One-release migration from the old one-vault-per-bot state. Keep these
    // leases until stale cleanup retires their ephemeral state. Persistent vault
    // membership and PostgreSQL ownership remain untouched.
    if (raw.active_leases && typeof raw.active_leases === 'object') {
      for (const [botId, lease] of Object.entries(raw.active_leases)) {
        if (!ids.includes(botId) || !lease?.chat_id) continue;
        const sessionId = `legacy_${String(lease.lease_id || crypto.randomBytes(8).toString('hex'))}`;
        if (state.leases[sessionId]) continue;
        state.leases[sessionId] = {
          session_id: sessionId,
          bot_id: botId,
          installation_id: String(lease.installation_id || `legacy:${botId}`),
          chat_id: String(lease.chat_id),
          generation: 0,
          credential_version: Number(state.bots?.[botId]?.credential_version || 1),
          status: 'SUSPECTED',
          started_at: String(lease.started_at || nowIso()),
          last_heartbeat_at: String(lease.started_at || nowIso()),
          owner_instance: String(lease.owner_instance || ''),
        };
      }
    }

    for (const id of ids) {
      state.bots[id] = { ...defaultBotState(), ...(state.bots[id] || {}) };
      state.bots[id].generation = Number(state.bots[id].generation || 0);
      state.bots[id].credential_version = Math.max(1, Number(state.bots[id].credential_version || 1));
      state.bots[id].rotation_pending = Boolean(state.bots[id].rotation_pending);
      state.bots[id].quarantined = Boolean(state.bots[id].quarantined);
      if (!state.metrics[id]) state.metrics[id] = { date: todayKey(), sessions_today: 0, total_sessions: 0, last_used_at: null };
      if (state.metrics[id].date !== todayKey()) {
        state.metrics[id].date = todayKey();
        state.metrics[id].sessions_today = 0;
      }
      if (!state.rotation[id]) state.rotation[id] = { last_rotated_at: null, last_status: 'never', last_error: null };
    }

    for (const sessionId of Object.keys(state.leases)) {
      const lease = state.leases[sessionId];
      if (!lease || !ids.includes(String(lease.bot_id || ''))) {
        delete state.leases[sessionId];
        continue;
      }
      lease.session_id = String(lease.session_id || sessionId);
      lease.bot_id = String(lease.bot_id);
      lease.installation_id = String(lease.installation_id || '');
      lease.chat_id = String(lease.chat_id || '');
      lease.generation = Number(lease.generation || 0);
      lease.credential_version = Math.max(1, Number(lease.credential_version || state.bots[lease.bot_id].credential_version || 1));
      lease.status = String(lease.status || 'ACTIVE');
      lease.started_at = String(lease.started_at || nowIso());
      lease.last_heartbeat_at = String(lease.last_heartbeat_at || lease.started_at);
    }
    return state;
  }

  function cleanupStaleOperations(state) {
    const reaped = [];
    const removedOperationIds = [];
    for (const opId of Object.keys(state.operations)) {
      const op = state.operations[opId];
      const stale = operationIsStale(op, opId);
      if (!op || !state.leases[String(op.session_id || '')] || stale) {
        if (op && stale) {
          reaped.push({
            operation_id: opId,
            session_id: op.session_id || null,
            kind: op.kind || null,
            liveness_age_ms: Math.round(operationLivenessAge(op, opId)),
            liveness_timeout_ms: operationLivenessTimeout(op),
            reason: 'operation_liveness_expired',
          });
        }
        delete state.operations[opId];
        removedOperationIds.push(opId);
      }
    }
    return { reaped, removedOperationIds };
  }

  function finishOperationCleanup(cleanup) {
    for (const opId of cleanup.removedOperationIds) unconfirmedOperationSince.delete(opId);
    for (const fields of cleanup.reaped) diag('STALE_OPERATION_REAPED', fields);
  }

  function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  function withPoolLock(fn) {
    const started = Date.now();
    const waitMs = Number(directEnv.poolLockWaitMs() || 15000);
    while (true) {
      let fd = null;
      try {
        fd = fs.openSync(POOL_LOCK_FILE, 'wx');
        fs.writeFileSync(fd, `${process.pid} ${nowIso()}\n`);
        try { return fn(); }
        finally {
          try { fs.closeSync(fd); } catch (_) {}
          try { fs.unlinkSync(POOL_LOCK_FILE); } catch (_) {}
        }
      } catch (error) {
        if (fd !== null) try { fs.closeSync(fd); } catch (_) {}
        if (error?.code !== 'EEXIST') throw error;
        try {
          const age = Date.now() - fs.statSync(POOL_LOCK_FILE).mtimeMs;
          if (age > 30000) { fs.unlinkSync(POOL_LOCK_FILE); continue; }
        } catch (_) {}
        if (Date.now() - started > waitMs) throw new Error('Timed out waiting for transport pool lock.');
        sleepSync(25);
      }
    }
  }

  function mutateState(pool, mutator) {
    return withPoolLock(() => {
      const state = normalizeState(pool);
      const cleanup = cleanupStaleOperations(state);
      const result = mutator(state);
      writeJsonAtomic(STATE_FILE, state);
      finishOperationCleanup(cleanup);
      return result;
    });
  }

  function stateSnapshot(pool) {
    return withPoolLock(() => normalizeState(pool));
  }

  const catalogTransport = configureCatalogTelegramTransport({
    loadPool,
    stateSnapshot,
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

  function cleanupStaleOperationsDurably(pool) {
    return withPoolLock(() => {
      const state = normalizeState(pool);
      const cleanup = cleanupStaleOperations(state);
      if (cleanup.removedOperationIds.length === 0) return 0;
      writeJsonAtomic(STATE_FILE, state);
      finishOperationCleanup(cleanup);
      return cleanup.removedOperationIds.length;
    });
  }

  function leasesForBot(state, botId) {
    return Object.values(state.leases).filter(lease => lease.bot_id === botId && lease.status !== 'CLEANED');
  }
  function activeOpsForBot(state, botId) {
    return Object.values(state.operations).filter(op => op.bot_id === botId);
  }
  function leaseExpired(lease) {
    return Date.now() - parseTime(lease?.last_heartbeat_at) >= HEARTBEAT_TIMEOUT_MS;
  }

  function deleteLease(sessionId) {
    const pool = loadPool();
    return mutateState(pool, state => {
      const lease = state.leases[sessionId];
      if (!lease) return null;
      for (const [opId, op] of Object.entries(state.operations)) {
        if (op.session_id === sessionId) {
          delete state.operations[opId];
          unconfirmedOperationSince.delete(opId);
        }
      }
      delete state.leases[sessionId];
      return { ...lease };
    });
  }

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
        return masters.map((m, i) => ({
          ...m,
          id: String(m.id || `Master${String(i + 1).padStart(2, '0')}`),
          label: String(m.label || m.id || `MASTER ${i + 1}`),
          soft_limit: Number(m.soft_limit || MASTER_SOFT_LIMIT),
        }));
      }
    }
    return [{ id: 'Master01', label: 'MASTER 01', soft_limit: MASTER_SOFT_LIMIT }];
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

  // IMPORTANT: transport tokens are NOT rotated on lease/start. They are fetched
  // JIT and remain unchanged for the whole active BeatGaler session. Rotation is
  // triggered only by session end / stale-session cleanup, then delayed until all
  // in-flight operations on the shared bot have drained.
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

  async function maybeRotatePendingBot(botId) {
    if (!TOKEN_ROTATION_ENABLED) {
      const pool = loadPool();
      mutateState(pool, state => {
        if (state.bots[botId]) state.bots[botId].rotation_pending = false;
      });
      return { rotated: false, pending: false, disabled: true };
    }
    if (botRotationLocks.has(botId)) return botRotationLocks.get(botId);
    const promise = (async () => {
      const pool = loadPool();
      let snapshot = stateSnapshot(pool);
      const botState = snapshot.bots[botId];
      if (!botState?.rotation_pending) return { rotated: false, pending: false };
      if (activeOpsForBot(snapshot, botId).length > 0) return { rotated: false, pending: true };
      const bot = pool.find(item => item.id === botId);
      if (!bot) throw new Error(`Unknown transport bot ${botId}.`);
      try {
        const newToken = await rotateManagedToken(bot);
        const rotatedAt = nowIso();
        let version = 1;
        mutateState(pool, state => {
          const bs = state.bots[botId];
          bs.credential_version = Number(bs.credential_version || 1) + 1;
          bs.rotation_pending = false;
          bs.quarantined = false;
          bs.quarantine_reason = null;
          version = bs.credential_version;
          state.rotation[botId] = { last_rotated_at: rotatedAt, last_status: 'rotated_after_session_end', last_error: null };
          for (const lease of Object.values(state.leases)) {
            if (lease.bot_id === botId) lease.status = lease.status === 'SUSPECTED' ? 'SUSPECTED' : 'ACTIVE';
          }
        });
        managedTokenCache.set(botId, { credentialVersion: version, token: newToken });
        console.log(`[direct] TOKEN_ROTATED transport=${botId} credential_version=${version}`);
        return { rotated: true, pending: false, credential_version: version };
      } catch (error) {
        mutateState(pool, state => {
          state.bots[botId].quarantined = true;
          state.bots[botId].quarantine_reason = `rotation failed: ${error?.message || error}`;
          state.rotation[botId] = {
            last_rotated_at: state.rotation[botId]?.last_rotated_at || null,
            last_status: 'error',
            last_error: String(error?.message || error),
          };
        });
        console.error(`[direct] TOKEN_ROTATION_FAILED transport=${botId}:`, error?.message || error);
        return { rotated: false, pending: true, quarantined: true, error: String(error?.message || error) };
      }
    })().finally(() => botRotationLocks.delete(botId));
    botRotationLocks.set(botId, promise);
    return promise;
  }

  async function cleanupLease(leaseInput, { reason = 'session_end' } = {}) {
    const pool = loadPool();
    const snapshot = stateSnapshot(pool);
    const lease = snapshot.leases[String(leaseInput?.session_id || leaseInput || '')];
    if (!lease) return { ok: true, released: false };

    // Session lifecycle is intentionally membership-neutral. Persistent
    // vault<->transport ownership survives logout, tab close, heartbeat timeout,
    // crash/stale cleanup and session replacement. No MASTER lookup, getEntity,
    // kick, unban or membership probe belongs on this path.
    mutateState(pool, state => {
      const current = state.leases[lease.session_id];
      if (current) current.status = 'STOPPING';
    });

    // deleteLease removes every operation owned by the lease.
    deleteLease(lease.session_id);

    const remaining = leasesForBot(stateSnapshot(pool), lease.bot_id).length;
    let rotation = { rotated: false, pending: false, disabled: !TOKEN_ROTATION_ENABLED };
    if (TOKEN_ROTATION_ENABLED && remaining === 0) {
      mutateState(pool, state => {
        const botState = state.bots[lease.bot_id];
        if (botState && !botState.quarantined) botState.rotation_pending = true;
      });
      rotation = await maybeRotatePendingBot(lease.bot_id);
    }

    if (!TOKEN_ROTATION_ENABLED) {
      diag('SESSION_RELEASE_NO_TOKEN_REVOKE', { session_id: lease.session_id, transport_id: lease.bot_id, reason });
    }
    diag('SESSION_RELEASE_MEMBERSHIP_PRESERVED', {
      session_id: lease.session_id,
      transport_id: lease.bot_id,
      vault: lease.chat_id,
      reason,
      remaining_leases: remaining,
    });
    console.log('[direct] SESSION_RELEASED installation=' + lease.installation_id.slice(0, 8) + '… transport=' + lease.bot_id + ' reason=' + reason + ' remaining_leases=' + remaining + ' rotation_pending=' + Boolean(rotation?.pending) + ' membership=preserved');
    return {
      ok: true,
      released: true,
      rotation_pending: Boolean(rotation?.pending),
      transport_id: lease.bot_id,
      membership_preserved: true,
    };
  }

  async function cleanupLeaseSingleflight(leaseInput, options = {}) {
    const sessionId = String(leaseInput?.session_id || leaseInput || '');
    if (!sessionId) return { ok: true, released: false };
    const existing = leaseCleanupLocks.get(sessionId);
    if (existing) {
      diag('SESSION_RELEASE_JOIN_EXISTING', { session_id: sessionId, reason: options.reason || 'session_end' });
      return existing;
    }
    const pending = cleanupLease(leaseInput, options)
      .finally(() => leaseCleanupLocks.delete(sessionId));
    leaseCleanupLocks.set(sessionId, pending);
    return pending;
  }

  async function cleanupExpiredSessions() {
    if (!enabled()) return;
    const pool = loadPool();
    // Reaping is a durable maintenance mutation. Keep stateSnapshot read-only so
    // ordinary status/read paths never write the pool state file.
    cleanupStaleOperationsDurably(pool);
    const snapshot = stateSnapshot(pool);
    const expired = Object.values(snapshot.leases).filter(lease => leaseExpired(lease));
    for (const lease of expired) {
      try {
        console.warn(`[direct] HEARTBEAT_EXPIRED session=${lease.session_id.slice(0, 12)} transport=${lease.bot_id} vault=${lease.chat_id}`);
        await cleanupLeaseSingleflight(lease, { reason: 'heartbeat_timeout' });
      } catch (error) {
        console.warn(`[direct] stale session retained/quarantined ${lease.session_id}:`, error?.message || error);
      }
    }
    // If a crashed session left an operation entry, cleanupLease removed it. This
    // may finally allow a token rotation that was waiting for the operation drain.
    const after = stateSnapshot(pool);
    for (const bot of pool) {
      if (after.bots[bot.id]?.rotation_pending && activeOpsForBot(after, bot.id).length === 0) {
        await maybeRotatePendingBot(bot.id);
      }
    }
  }

  function startMaintenance() {
    if (!enabled()) return;
    const timer = scheduleInterval(() => {
      return cleanupExpiredSessions().catch(error => console.warn('[direct] maintenance sweep failed:', error?.message || error));
    }, HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    scheduleTimeout(() => cleanupExpiredSessions().catch(() => {}), 1000).unref?.();
  }

  function poolStatus() {
    if (!fs.existsSync(POOL_FILE)) return { configured: false, bots: [], sessions: 0, operations: 0 };
    const pool = loadPool();
    const state = normalizeState(pool);
    return {
      configured: enabled(),
      heartbeat_interval_ms: HEARTBEAT_INTERVAL_MS,
      heartbeat_timeout_ms: HEARTBEAT_TIMEOUT_MS,
      sessions: Object.keys(state.leases).length,
      operations: Object.keys(state.operations).length,
      bots: pool.map(bot => ({
        id: bot.id,
        label: bot.label,
        managed: bot.managed,
        // Compatibility name: counts ephemeral leases, never persistent ownership.
        active_vaults: leasesForBot(state, bot.id).length,
        active_operations: activeOpsForBot(state, bot.id).length,
        credential_version: state.bots[bot.id].credential_version,
        rotation_pending: state.bots[bot.id].rotation_pending,
        quarantined: state.bots[bot.id].quarantined,
      })),
      queue: [], // Deprecated diagnostic field; ephemeral FIFO ownership is retired.
    };
  }

  startMaintenance();
  return {
    enabled,
    poolStatus,
    catalogTransport,
    // File-backed transactions for callers that own this controller instance.
    poolState: { stateSnapshot, mutateState },
    // Operator tools (scripts/bot-pool-probe.cjs) reuse the same Bot API, managed-token and membership primitives.
    // Read-only towards the pool and its state file; tokens are returned to the caller and never logged here.
    managedBots: Object.freeze({
      loadPool, resolveManagedToken, rotateManagedToken, managerBotApiCall, inviteAndPromote,
    }),
  };
}

const { enabled, poolStatus } = createDirectTransportControl({
  configureCatalogTelegramTransport: configureSharedCatalogTransport,
});

module.exports = {
  enabled,
  poolStatus,
  createDirectTransportControl,
};
