'use strict';

const { performance } = require('perf_hooks');
const { directEnv } = require('./runtime-env');

// The tokens of the managed transport bots, over the Bot API of their manager bot: fetched just in time, kept in the memory
// of the process by credential version, and never logged.
function createManagedBotTokens({ managerBotFetch, managedTokenRetryPolicy }) {
  const MANAGED_TOKEN_FETCH_RETRY_ATTEMPTS = Math.max(1, Math.min(3, Number(directEnv.managedTokenFetchRetryAttempts() || 3)));
  const MANAGED_TOKEN_FETCH_RETRY_BASE_MS = Math.max(25, Math.min(500, Number(directEnv.managedTokenFetchRetryBaseMs() || 150)));
  const MANAGED_TOKEN_FETCH_RETRY_MAX_MS = Math.max(MANAGED_TOKEN_FETCH_RETRY_BASE_MS, Math.min(1_000, Number(directEnv.managedTokenFetchRetryMaxMs() || 500)));
  const MANAGED_TOKEN_FETCH_TIMEOUT_MS = Math.max(500, Math.min(5_000, Number(directEnv.managedTokenFetchTimeoutMs() || 3_000)));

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

  // Al registro del servicio, como todo lo demás. `fields` lleva solo intentos, plazos y clase del fallo: nunca un token.
  const diag = (event, fields) => console.warn(`[direct] ${event} ${JSON.stringify(fields)}`);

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

  return { managerBotApiCall, resolveManagedToken, rotateManagedToken, tokenForCredentialVersion };
}

module.exports = { createManagedBotTokens };
