'use strict';
// La sesión MASTER del operador de cajones: cómo encuentra canales y bots, y la identidad pública de un bot del pool.

const { refuse } = require('./drawer-rights');

// Plazos: getMe de un bot del pool y cada llamada de MASTER (un EditAdmin sin respuesta deja el miembro PENDING; repetir es idempotente).
const BOT_IDENTITY_TIMEOUT_MS = 10_000;

// Identidad pública de un bot del pool: su credencial vigente (la misma vía que usa el Cloud: archivo del pool y token gestionado por
// MANAGER) solo sirve para preguntar a la Bot API su nombre, con plazo. El token no sale de aquí ni entra en errores ni registros.
const processCredential = (botId) => require('./catalog-telegram-transport').getCatalogTelegramTransport().catalogBotCredential(botId);
async function poolBotIdentity(
  botId,
  { fetchImpl = (...args) => fetch(...args), credential = processCredential, timeoutMs = BOT_IDENTITY_TIMEOUT_MS } = {},
) {
  let cred;
  try {
    cred = await credential(botId);
  } catch (error) {
    throw refuse('BOT_CREDENTIAL_UNAVAILABLE', 'the server pool has no usable credential for this bot', {
      botId: String(botId),
      cause: error && typeof error.code === 'string' ? error.code : null,
    });
  }
  let body = null;
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${cred.token}/getMe`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json();
  } catch (_) {
    body = null;
  }
  const me = body && body.ok ? body.result : null;
  if (!me || !me.username || !me.id || me.is_bot !== true)
    throw refuse('BOT_IDENTITY_UNAVAILABLE', 'the bot identity could not be read', { botId: String(botId) });
  if (cred.telegramUserId && String(cred.telegramUserId) !== String(me.id))
    throw refuse('BOT_IDENTITY_MISMATCH', 'the pool and Telegram disagree on the bot identity', { botId: String(botId) });
  return { username: String(me.username), telegramUserId: String(me.id) };
}

/**
 * Puerto MASTER del operador: el cliente gramjs con la sesión MASTER, el id de MASTER (transport_drawers.master_id) y cómo encontrar
 * canales y bots. Los canales se buscan en los diálogos de MASTER (como los vaults) y se guardan en memoria.
 */
function createMasterPort({ client, masterId = 'Master01', botIdentity = poolBotIdentity, dialogLimit = 1000 } = {}) {
  if (!client || typeof client.invoke !== 'function') throw new Error('the MASTER port needs a connected client');
  const channels = new Map();
  async function resolveChannel(chatId) {
    const key = String(chatId);
    if (!channels.has(key)) {
      for await (const dialog of client.iterDialogs({ limit: dialogLimit })) {
        const entity = dialog && dialog.entity;
        if (entity && entity.className === 'Channel') channels.set(`-100${entity.id.toString()}`, entity);
      }
    }
    if (!channels.has(key)) throw refuse('DRAWER_CHANNEL_NOT_FOUND', 'MASTER cannot see this drawer channel', { chatId: key });
    return channels.get(key);
  }
  // Una vez por sesión y bot: resolver un nombre de usuario tiene un límite estricto en Telegram y un alta recorre varios cajones.
  const bots = new Map();
  async function resolveBot(botId) {
    const key = String(botId);
    if (bots.has(key)) return bots.get(key);
    const who = await botIdentity(botId);
    const entity = await client.getEntity(`@${who.username}`);
    const seen = String(entity && entity.id);
    if (who.telegramUserId && seen !== String(who.telegramUserId))
      throw refuse('BOT_IDENTITY_MISMATCH', 'the bot username resolves to another account', { botId: key });
    const found = { entity, telegramUserId: seen };
    bots.set(key, found);
    return found;
  }
  return Object.freeze({
    client,
    masterId,
    resolveChannel,
    resolveBot,
    rememberChannel: (chatId, entity) => {
      channels.set(String(chatId), entity);
    },
  });
}

/**
 * Sesión MASTER acotada (master-storage.js: una conexión, sin reconexión ni espera automática por FLOOD_WAIT, conexión con plazo) → { port,
 * close() }. Antes de conectar toma el cerrojo MASTER en `pool` (si otro proceso tiene MASTER: MASTER_BUSY) y close() lo suelta; close() es
 * idempotente. La usan la CLI de operador y cada pasada del monitor de membresía del Cloud.
 */
async function openMasterSession({ pool, masterId = 'Master01' } = {}) {
  const { makeMasterClient, connectBoundedMasterClient, closeMasterClient, acquireMasterLock } = require('./master-storage');
  const { MASTER_TIMEOUTS, withMasterDeadline } = require('./master-storage-transport');
  const unlock = await acquireMasterLock(pool);
  let master = null;
  try {
    master = makeMasterClient(true);
    await withMasterDeadline('connect', MASTER_TIMEOUTS, () => connectBoundedMasterClient(master));
  } catch (error) {
    if (master) await closeMasterClient(master, MASTER_TIMEOUTS, true, null);
    await unlock();
    throw error;
  }
  let closed = null;
  return {
    port: createMasterPort({ client: master.client, masterId }),
    close: () => (closed ??= closeMasterClient(master, MASTER_TIMEOUTS, false, true).finally(unlock)),
  };
}

module.exports = { poolBotIdentity, createMasterPort, openMasterSession };
