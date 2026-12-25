'use strict';
// Derechos de cada papel en un cajón (TRANSPORT, VISITOR), cómo se piden y se comprueban, y el ritmo de los cambios.

const { Api } = require('telegram');
const { CatalogQueryError } = require('./catalog/cursor');
const { classifyError } = require('./catalog/transport-gateway');

const EDIT_ADMIN_SPACING_MS = 2_000;
const FAMILY_RE = /^[A-Z][A-Z0-9_-]{0,15}$/;
const DRAWER_RE = /^dr-[A-Za-z0-9_-]{1,40}$/;
const BOT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MEMBER_RIGHTS = Object.freeze({ TRANSPORT: 'POST_ONLY', VISITOR: 'READ_ONLY' });
const ROLE_OF_RIGHTS = Object.freeze({ POST_ONLY: 'TRANSPORT', READ_ONLY: 'VISITOR' });
// Derechos de acción de un admin de canal (chatAdminRights, capa de gramjs 2.26). `other` no es un derecho de acción: Telegram retira el
// cargo de admin a quien recibe todos los derechos en falso, así que VISITOR (ninguno) lo lleva para seguir siendo admin de solo lectura.
const ACTION_RIGHTS = Object.freeze([
  'changeInfo',
  'postMessages',
  'editMessages',
  'deleteMessages',
  'banUsers',
  'inviteUsers',
  'pinMessages',
  'addAdmins',
  'anonymous',
  'manageCall',
  'manageTopics',
  'postStories',
  'editStories',
  'deleteStories',
]);

const refuse = (code, message, detail = {}) => new CatalogQueryError(code, 409, message, detail);

/** Derechos de un bot en un cajón: TRANSPORT solo publica; VISITOR ninguno. */
function drawerAdminRights(role) {
  if (!Object.hasOwn(MEMBER_RIGHTS, role))
    throw refuse('DRAWER_ROLE_INVALID', 'a drawer member is TRANSPORT or VISITOR', { role: String(role) });
  const rights = Object.fromEntries(ACTION_RIGHTS.map((right) => [right, false]));
  if (role === 'TRANSPORT') rights.postMessages = true;
  else rights.other = true;
  return new Api.ChatAdminRights(rights);
}

/** MASTER nombra (o vuelve a nombrar) admin del canal al bot con los derechos de su papel. Un bot entra en un canal solo como admin. */
async function promoteInDrawer(master, channel, bot, role) {
  return master.invoke(new Api.channels.EditAdmin({ channel, userId: bot, adminRights: drawerAdminRights(role), rank: 'BeatGaler' }));
}

// Derechos que Telegram pone por su cuenta a todo admin de un canal aunque EditAdmin los pida en falso (M1, Telegram real 2026-12-16: un
// TRANSPORT pedido «solo publicar» vuelve con postMessages + banUsers + other). No se pueden quitar, así que no cuentan como deriva; en un
// cajón privado sin suscriptores banUsers no toca mensajes.
const TELEGRAM_IMPOSED_RIGHTS = Object.freeze(['banUsers']);
/** ¿Los derechos que Telegram devuelve son los del papel? Ignora los que Telegram impone (TELEGRAM_IMPOSED_RIGHTS). */
function rightsMatch(actual, role) {
  const want = drawerAdminRights(role);
  return ACTION_RIGHTS.every(
    (right) => TELEGRAM_IMPOSED_RIGHTS.includes(right) || Boolean(actual && actual[right]) === Boolean(want[right]),
  );
}

// Turnos de EditAdmin: entre dos llamadas pasan al menos `spacingMs`, también si llegan a la vez.
function createPacer({ now, sleep, spacingMs = EDIT_ADMIN_SPACING_MS }) {
  let last = -Infinity;
  let queue = Promise.resolve();
  return (fn) => {
    const slot = queue.then(async () => {
      const wait = last + spacingMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
    });
    queue = slot;
    return slot.then(fn);
  };
}

function failure(error) {
  const c = classifyError(error);
  return {
    code: (error && error.code && typeof error.code === 'string' ? error.code : null) || c.code,
    floodMs: /^FLOOD_WAIT_/.test(c.code) ? c.retryAfterMs : 0,
  };
}
// Un FLOOD_WAIT de MASTER o una llamada sin respuesta en plazo paran la tanda: seguir solo empeoraría la espera o la conexión.
const stopFor = (f) =>
  f.floodMs ? { code: 'FLOOD_WAIT', retryAfterMs: f.floodMs } : f.code === 'MASTER_DEADLINE_EXCEEDED' ? { code: f.code } : null;

module.exports = {
  EDIT_ADMIN_SPACING_MS,
  FAMILY_RE,
  DRAWER_RE,
  BOT_RE,
  MEMBER_RIGHTS,
  ROLE_OF_RIGHTS,
  refuse,
  drawerAdminRights,
  promoteInDrawer,
  rightsMatch,
  createPacer,
  failure,
  stopFor,
};
