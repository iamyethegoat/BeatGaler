'use strict';

// Catalog transport over the Direct pool and its managed-token cache (direct-transport-control.js).
function createCatalogTelegramTransport({
  loadPool,
  credentialVersion,
  tokenForCredentialVersion,
  apiCredentials,
  heartbeatIntervalMs,
  heartbeatTimeoutMs,
}) {
  // Catálogo nativo (gateway de servidor, NATIVO r2.1 §8.6): credencial vigente de un bot del pool, solo lectura y bajo demanda. El token
  // nunca se registra ni se persiste; la versión de credencial acompaña para que una rotación invalide la sesión del gateway.
  async function catalogBotCredential(botId) {
    const pool = loadPool();
    const bot = pool.find(item => item.id === String(botId));
    if (!bot) throw Object.assign(new Error(`Unknown transport bot ${botId}.`), { code: 'BOT_UNKNOWN', transient: false });
    const version = credentialVersion(bot.id);
    const token = await tokenForCredentialVersion(bot, version);
    return { token, telegramUserId: bot.telegram_user_id || null, credentialVersion: version };
  }

  // Direct B (catálogo): forma interna de sesión que consume la frontera de autorización temporal (productive-temp-auth-boundary.js).
  // Las credenciales permanentes NUNCA salen del proceso: la frontera las elimina y entrega solo el bloque de vinculación.
  // El bot es el del arriendo (drawers.js); la sesión no lleva chat: el navegador recibe la lista de cajones aparte. sessionId es el del
  // arriendo, o null en el precalentamiento (sin vinculación).
  async function catalogDirectSession({ botId, sessionId = null }) {
    const cred = await catalogBotCredential(botId);
    const { apiId, apiHash } = apiCredentials();
    return {
      ok: true,
      mode: 'catalog-v1-direct',
      session_id: sessionId,
      transport_id: String(botId),
      transport_user_id: cred.telegramUserId || null,
      transport_username: null,
      bot_token: cred.token,
      telegram_api_id: apiId,
      telegram_api_hash: apiHash,
      generation: 1,
      credential_version: cred.credentialVersion,
      heartbeat_interval_ms: heartbeatIntervalMs,
      heartbeat_timeout_ms: heartbeatTimeoutMs,
      token_rotation_enabled: false,
      lease_state: 'ACTIVE',
    };
  }

  return { catalogBotCredential, catalogDirectSession };
}

// The process transport belongs to the single Direct control instance (pool reads and managed-token cache).
function getCatalogTelegramTransport() {
  return require('./direct-transport-control').catalogTransport;
}

module.exports = { createCatalogTelegramTransport, getCatalogTelegramTransport };
