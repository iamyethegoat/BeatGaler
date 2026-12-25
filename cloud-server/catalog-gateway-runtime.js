'use strict';
// Gateway real de medios para server.js y el worker: SOLO metadatos (verificar, borrar, probar
// ausencia). Cada chat es un cajón compartido (canal de Telegram) y lo atiende un bot MIEMBRO de ese cajón: `resolveBots(chatId)` da los bots
// listos, mejor primero (SQL es la única autoridad; en el montaje, `memberBotsForChat` de catalog/drawers.js). Ningún token sale del proceso.
//  - Apagado por defecto: sin BEATGALER_CATALOG_GATEWAY_ENABLED=true no se monta nada (fail-closed, 503 / jobs en reintento).
//  - En producción exige además BEATGALER_CATALOG_G2_APPROVED=true (dictamen G2): G2 sigue NOT_PROVEN, el cercado no se declara aquí.
//  - Clientes perezosos: no se abre ninguna sesión (ni se lee ningún token) hasta la primera operación real.
//  - Un cajón sin miembro listo (o un chat que no es cajón) falla cerrado antes de cualquier efecto externo.
//  - Un bot no puede llamar a messages.Search. La reconciliación por búsqueda responde SEARCH_UNSUPPORTED y queda para MASTER.
const { readCatalogConfig, GATEWAY_FLAG, G2_FLAG, OWNER_EXCEPTION_FLAG } = require('./catalog/config');
const { createTelegramGateway, GatewayError } = require('./catalog/transport-gateway');

function gatewayEnabled(env) {
  return readCatalogConfig(env).gatewayEnabled;
}

// Guarda de arranque: devuelve null si el gateway está apagado; lanza STOP-* si está encendido sin condiciones.
function assertGatewayConfigAllowed(config) {
  if (!config.gatewayEnabled) return false;
  // Owner-accepted rollout with reused, unrotated bots. This NEVER marks G2 PASS.
  // The Cloud bootstrap also verifies the SQL activation row records this mode.
  if (config.production && !config.g2Approved && !config.reusedBotRiskAccepted) {
    throw new Error(
      `STOP-GATE: ${GATEWAY_FLAG}=true in production requires proven G2 or explicitly accepted reused-bot risk; refusing to start.`,
    );
  }
  return true;
}

function assertGatewayAllowed(env) {
  return assertGatewayConfigAllowed(readCatalogConfig(env));
}

// Un bot que dejó de ser miembro del cajón (lo sacaron o se fue) devuelve estos rechazos al leer. Otro miembro puede atender la lectura cuando
// el monitor de membresía lo marque MISSING, así que no es un fallo permanente del archivo: la lectura se reintenta y la caché del cajón se vacía.
const NOT_MEMBER_RE = /^(CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|CHANNEL_INVALID|PEER_ID_INVALID|USER_BANNED_IN_CHANNEL)$/;

function createGatewayRuntime({ resolveBots, clientProvider, sdk, log = null, chatTtlMs = 5_000, now = () => Date.now() } = {}) {
  if (typeof resolveBots !== 'function') throw new Error('gateway runtime requires resolveBots(chatId) → drawer member bots');
  if (!clientProvider || typeof clientProvider.open !== 'function') throw new Error('gateway runtime requires clientProvider.open(botId)');
  if (!sdk || !sdk.Api || typeof sdk.bigInt !== 'function') throw new Error('gateway runtime requires sdk { Api, bigInt }');
  const chatCache = new Map(); // chatId -> { members, until }
  const bots = new Map(); // botId -> Promise<{ gateway, client }>
  const metrics = { routed: 0, botsOpened: 0, botOpenFailures: 0, botsDropped: 0, unresolvedChat: 0, notMember: 0, searchRefused: 0 };
  const botCooldown = new Map(); // botId -> epoch ms hasta el que NO se intenta abrir sesión (FLOOD_WAIT del inicio de sesión del bot)
  // Segundos de espera pedidos por Telegram (FLOOD_WAIT_x / error 420). 0 = el fallo no es una espera de flood.
  const floodSeconds = (e) => {
    const n = Number(e && e.seconds);
    if (Number.isFinite(n) && n > 0) return Math.min(Math.ceil(n), 86_400);
    const m = /FLOOD_WAIT_?(\d+)/i.exec(String((e && (e.errorMessage || e.message)) || ''));
    if (m) return Math.min(Number(m[1]), 86_400);
    return Number(e && e.code) === 420 ? 60 : 0;
  };
  const warn = (event, fields) => {
    if (log && typeof log.warn === 'function') log.warn('catalog-gateway-runtime', { event, ...fields });
  };
  const chatKey = (chatId) => {
    const key = String(chatId == null ? '' : chatId);
    if (!/^-?[0-9]{1,20}$/.test(key))
      throw new GatewayError('CHAT_INVALID', 'chatId must be a numeric Telegram chat id', { transient: false });
    return key;
  };

  // Bots miembros listos del cajón, mejor primero. Las lecturas toleran la caché corta (TTL); los efectos la saltan (fresh).
  async function membersOf(key, fresh) {
    const hit = chatCache.get(key);
    if (!fresh && hit && hit.until > now()) return hit.members;
    chatCache.delete(key);
    const list = await resolveBots(key);
    const members = Array.isArray(list) ? list.map(String).filter(Boolean) : [];
    // Sin miembro listo (o no es un cajón) no se elige ningún bot "por intuición": falla cerrado, sin abrir sesión. Reintentable: el monitor
    // puede devolver un miembro a ACTIVE.
    if (!members.length) {
      metrics.unresolvedChat++;
      throw new GatewayError('CHAT_BOT_UNRESOLVED', 'no ready member bot serves this drawer', {
        transient: true,
        retryAfterMs: 60_000,
        status: 503,
      });
    }
    chatCache.set(key, { members, until: now() + chatTtlMs });
    return members;
  }

  // Primer miembro con sesión ya abierta; si no hay ninguno, el primero que no esté en espera por flood; si todos lo están, el primero.
  async function botForChat(chatId, { fresh = false } = {}) {
    const members = await membersOf(chatKey(chatId), fresh);
    return members.find((id) => bots.has(id)) || members.find((id) => !((botCooldown.get(id) || 0) > now())) || members[0];
  }

  async function openBot(botId) {
    let opened;
    const waitMs = (botCooldown.get(botId) || 0) - now();
    // Sesión del bot en espera por flood: no se vuelve a llamar a Telegram (cada intento alarga el castigo). Nada se ha enviado: efecto externo
    // imposible.
    if (waitMs > 0)
      throw new GatewayError('GATEWAY_BOT_UNAVAILABLE', 'the transport bot session is cooling down after a Telegram flood wait', {
        transient: true,
        retryAfterMs: waitMs,
        status: 503,
        effectPossible: false,
        reason: 'FLOOD_COOLDOWN',
      });
    try {
      opened = await clientProvider.open(botId);
    } catch (error) {
      metrics.botOpenFailures++;
      const flood = floodSeconds(error);
      if (flood > 0) botCooldown.set(botId, now() + flood * 1000);
      warn('BOT_OPEN_FAILED', {
        botId,
        code: error && error.code ? String(error.code).slice(0, 40) : 'ERROR',
        floodWaitSeconds: flood || null,
      });
      // El fallo ocurre ANTES de cualquier envío: sin efecto externo posible (effectPossible=false) → el transporte lo trata como subida fallida
      // reintentable, no como UNCERTAIN.
      throw new GatewayError('GATEWAY_BOT_UNAVAILABLE', 'the transport bot session could not be opened', {
        transient: error && error.transient === false ? false : true,
        retryAfterMs: flood > 0 ? flood * 1000 : 30_000,
        status: 503,
        effectPossible: false,
        reason: flood > 0 ? 'FLOOD_WAIT' : 'OPEN_FAILED',
      });
    }
    const senderId = String(opened.telegramUserId || '');
    if (!/^[0-9]{1,20}$/.test(senderId))
      throw new GatewayError('BOT_IDENTITY_INVALID', 'the bot session did not report a numeric identity', { transient: false });
    const client = opened.client;
    const resolvePeer = async (chatId) => {
      let peer = null;
      if (typeof client.getInputEntity === 'function') {
        try {
          peer = await client.getInputEntity(chatId);
        } catch (_) {
          peer = null;
        }
      }
      if (!peer)
        peer = new sdk.Api.InputPeerChannel({ channelId: sdk.bigInt(String(chatId).replace(/^-100/, '')), accessHash: sdk.bigInt(0) });
      return { peer, channel: true };
    };
    metrics.botsOpened++;
    return { gateway: createTelegramGateway({ client, sdk, senderId, botId, resolvePeer, log }), client };
  }

  function dropBot(botId, why) {
    const p = bots.get(botId);
    if (!p) return;
    bots.delete(botId);
    metrics.botsDropped++;
    warn('BOT_DROPPED', { botId, why });
    p.then(({ client }) => {
      if (client && typeof client.disconnect === 'function') return client.disconnect();
      return null;
    }).catch(() => {});
  }

  async function routeFor(chatId, fresh) {
    const botId = await botForChat(chatId, { fresh });
    let p = bots.get(botId);
    if (!p) {
      p = openBot(botId);
      bots.set(botId, p);
      p.catch(() => {
        if (bots.get(botId) === p) bots.delete(botId);
      });
    }
    metrics.routed++;
    return { botId, ...(await p) };
  }

  // Efectos (borrado): miembros SIEMPRE frescos de SQL; las lecturas toleran la caché corta (TTL). Un efecto ya en vuelo no se puede revocar:
  // el cerco real es el control de credenciales.
  const call =
    (method, { fresh = false } = {}) =>
    async (args = {}) => {
      let route;
      try {
        route = await routeFor(args.chatId, fresh);
      } catch (error) {
        // ruteo/apertura: ocurre antes de delegar en el gateway → ningún efecto externo
        if (error && typeof error === 'object' && error.effectPossible === undefined) error.effectPossible = false;
        throw error;
      }
      const { botId, gateway } = route;
      try {
        return await gateway[method](args);
      } catch (error) {
        if (error && error.code === 'CREDENTIAL_REVOKED') {
          chatCache.clear();
          dropBot(botId, 'CREDENTIAL_REVOKED');
        }
        const rpc = error && error.classification && error.classification.kind === 'PERMANENT' ? error.classification.code : '';
        if (NOT_MEMBER_RE.test(rpc)) {
          chatCache.delete(String(args.chatId));
          metrics.notMember++;
          warn('BOT_NOT_IN_DRAWER', { botId, chatId: String(args.chatId), rpc });
          // Solo las lecturas se reintentan; un efecto rechazado sigue siendo permanente (no se aplicó).
          if (!fresh)
            throw new GatewayError('GATEWAY_BOT_NOT_MEMBER', 'the drawer bot could not read the drawer', {
              transient: true,
              retryAfterMs: 60_000,
              status: 503,
              effectPossible: false,
              reason: rpc,
            });
        }
        throw error;
      }
    };

  // Un bot no puede llamar a messages.Search. Falla cerrado sin abrir sesión: la parte sigue en RECONCILE y la reconcilia MASTER (operador).
  async function searchByRandomId() {
    metrics.searchRefused++;
    throw new GatewayError('SEARCH_UNSUPPORTED', 'a bot session cannot search messages; reconcile with MASTER', {
      transient: false,
      effectPossible: false,
      classification: { kind: 'PERMANENT', action: 'RECONCILE', effectPossible: false },
    });
  }

  const gateway = Object.freeze({
    verifyMessage: call('verifyMessage'),
    searchByRandomId,
    deleteMessage: call('deleteMessage', { fresh: true }),
    probeAbsence: call('probeAbsence'),
    metrics,
    runtime: Object.freeze({ botsOpen: () => bots.size }),
  });
  async function close() {
    const all = [...bots.keys()];
    for (const id of all) dropBot(id, 'CLOSE');
    if (typeof clientProvider.close === 'function') await clientProvider.close().catch(() => {});
  }
  return Object.freeze({ gateway, close, botForChat, metrics });
}

// Proveedor real: sesión MTProto de bot con el token del pool existente (resuelto bajo demanda por `credentialFor`). El token solo vive
// en memoria del cliente; nunca se registra ni se devuelve. La identidad real (getMe) debe coincidir con la declarada en el pool.
function createRealBotClientProvider({ credentialFor, apiCredentials, telegram = null } = {}) {
  if (typeof credentialFor !== 'function') throw new Error('credentialFor(botId) is required');
  const clients = new Set();
  return {
    async open(botId) {
      const tg = telegram || { ...require('telegram'), StringSession: require('telegram/sessions').StringSession };
      const { apiId, apiHash } = apiCredentials();
      const cred = await credentialFor(botId);
      const client = new tg.TelegramClient(new tg.StringSession(''), apiId, apiHash, { connectionRetries: 5, autoReconnect: true });
      if (typeof client.setLogLevel === 'function') client.setLogLevel('none');
      clients.add(client);
      try {
        await client.connect();
        await client.start({ botAuthToken: cred.token });
        const me = await client.getMe();
        if (cred.telegramUserId && String(me.id) !== String(cred.telegramUserId))
          throw Object.assign(new Error('bot session identity differs from the pool'), { code: 'BOT_IDENTITY_MISMATCH', transient: false });
        return { client, telegramUserId: String(me.id) };
      } catch (error) {
        clients.delete(client);
        try {
          await client.disconnect();
        } catch (_) {}
        throw error;
      }
    },
    async close() {
      for (const c of clients) {
        try {
          await c.disconnect();
        } catch (_) {}
      }
      clients.clear();
    },
  };
}

// Montaje desde entorno. Devuelve null si está apagado. `credentialFor` por defecto = pool de transporte vigente; `resolveBots` por defecto =
// miembros listos del cajón según catalog/drawers.js (`memberBotsForChat(queryable, chatId) → string[]`, la única regla de elegibilidad).
function gatewayFromEnv({
  pool,
  env,
  catalogConfig = readCatalogConfig(env),
  log = null,
  credentialFor = null,
  clientProvider = null,
  sdk = null,
  resolveBots = null,
} = {}) {
  if (!assertGatewayConfigAllowed(catalogConfig)) return null;
  if (!pool) throw new Error('STOP-ENV: the catalog gateway requires the PostgreSQL control plane');
  const members = resolveBots || ((chatId) => require('./catalog/drawers').memberBotsForChat(pool, chatId));
  const sdkReal =
    sdk ||
    (() => {
      const { Api } = require('telegram');
      return { Api, bigInt: require('big-integer') };
    })();
  const provider =
    clientProvider ||
    createRealBotClientProvider({
      credentialFor:
        credentialFor || ((botId) => require('./catalog-telegram-transport').getCatalogTelegramTransport().catalogBotCredential(botId)),
      apiCredentials: () => {
        const apiId = Number(env.TELEGRAM_API_ID);
        const apiHash = String(env.TELEGRAM_API_HASH || '');
        if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash)
          throw Object.assign(new Error('Telegram API credentials are missing'), { code: 'API_CREDENTIALS_MISSING', transient: false });
        return { apiId, apiHash };
      },
    });
  return createGatewayRuntime({ resolveBots: members, clientProvider: provider, sdk: sdkReal, log });
}

module.exports = Object.freeze({
  GATEWAY_FLAG,
  G2_FLAG,
  OWNER_EXCEPTION_FLAG,
  gatewayEnabled,
  assertGatewayAllowed,
  createGatewayRuntime,
  createRealBotClientProvider,
  gatewayFromEnv,
});
