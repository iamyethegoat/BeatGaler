'use strict';
// Reglas del @ del perfil. Puras: sin DB ni red.
//  - Forma: 3–20 caracteres [a-z0-9._], sin punto al borde ni «..» (el mismo CHECK que catalog_public_profiles.handle en 0070).
//  - El @ «real» solo existe conectando X: una cuenta de X puede usar su @ de X tal cual, y mientras lo lleva no se cambia.
//  - Cualquier otro @ es un nombre y el número de la cuenta («goat7»): el número es suyo de por vida (0130) y solo se elige el nombre, que
//    no acaba en cifra, para que el @ diga siempre de quién es el número.
//  - Las palabras reservadas (rutas de la Web y del Cloud, y marca) nunca son un @. Una ruta nueva de la Web entra en RESERVED_HANDLES.
// Lo que depende de otras cuentas (@ tomado, username ajeno) lo decide profiles.js bajo el cerrojo de nombres de la identidad.

const HANDLE_RE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const NUMBERED_RE = /^.*[^0-9]([0-9]+)$/;
const NAME_MAX = 16;

// Nombres de la marca y del Cloud, y las rutas de la Web: /p/, /l/, /collab (el enlace para colaborar), /beta (el de los beta testers) y
// /copyright. Sus otras rutas (/o/ y /store-terms) no caben en la forma de un @ (HANDLE_RE: 3 a 20 caracteres, sin guiones).
const RESERVED_HANDLES = Object.freeze(new Set([
  'about', 'account', 'admin', 'api', 'app', 'assets', 'auth', 'b', 'beat', 'beats', 'beatgaler', 'beta', 'billing', 'blog', 'catalog', 'cloud', 'collab', 'copyright', 'create',
  'docs', 'download', 'explore', 'f', 'folder', 'folders', 'galer', 'gallery', 'help', 'home', 'inbox', 'l', 'legal', 'link', 'links', 'login',
  'logout', 'me', 'moderation', 'p', 'pack', 'packs', 'people', 'plan', 'plans', 'privacy', 'profile', 'public', 'readyz', 'report', 'root', 'save',
  'security', 'settings', 'share', 'signup', 'static', 'store', 'studio', 'support', 'system', 'terms', 'u', 'user', 'www', 'x', 'youtube',
]));

// Entrada del usuario → @ canónico, o null si no cumple la forma. Quita espacios y una «@» inicial; pasa a minúsculas.
function normalizeHandle(raw) {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const h = raw.trim().replace(/^@/, '').toLowerCase();
  return HANDLE_RE.test(h) && !h.includes('..') ? h : null;
}

const isReserved = (h) => RESERVED_HANDLES.has(h);

// @ de X de la cuenta, o null: solo si el username vino de X y ya tiene la forma de un @ (X lo reasigna como «foo#1234», que no la tiene).
function xHandleOf({ username = null, usernameSource = null } = {}) {
  if (usernameSource !== 'x' || typeof username !== 'string') return null;
  const h = normalizeHandle(username);
  return h && !isReserved(h) ? h : null;
}

// Nombre de una cuenta para su @: el username sin «#…», en minúsculas, sin lo no permitido ni cifras o puntos al final; 'user' si no queda nada.
function handleBase(username) {
  const base = String(username ?? '').split('#')[0].toLowerCase().replace(/[^a-z0-9._]/g, '').replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '').slice(0, NAME_MAX).replace(/[0-9.]+$/, '');
  return base.length > 1 ? base : 'user';
}

// ¿h es un nombre y el número de esta cuenta?
const carriesNumber = (h, { number = null } = {}) => number !== null && NUMBERED_RE.exec(h)?.[1] === String(number);

// Los @ que la cuenta puede recibir sin elegir, por orden: su @ de X y «nombre + número»; los otros, por si alguien de X ya se llama así.
function handleCandidates(account) {
  const x = xHandleOf(account);
  if (account.number === null) return x ? [x] : [];
  const base = handleBase(account.username);
  return [...(x ? [x] : []), ...[base, `${base.slice(0, NAME_MAX - 1)}_`, 'user', 'user_'].map((name) => `${name}${account.number}`)];
}

// ¿Por qué la cuenta no puede pasar a llevar el @ h (ya normalizado)? `current`: el @ de su perfil o, sin perfil, el que recibiría.
// 'LOCKED': su @ es su usuario de X; 'DIGITS': no es un nombre y su número; null: puede (falta que esté libre).
function handleRefusal(h, account, current) {
  const x = xHandleOf(account);
  if (x && current === x) return h === x ? null : 'LOCKED';
  return handleShapeAllowed(h, account) ? null : 'DIGITS';
}

// ¿Puede esta cuenta llevar el @ h (ya normalizado)? Su @ de X, o un nombre no reservado con su número.
const handleShapeAllowed = (h, account) => !isReserved(h) && (h === xHandleOf(account) || carriesNumber(h, account));

module.exports = { HANDLE_RE, RESERVED_HANDLES, normalizeHandle, isReserved, xHandleOf, handleBase, handleCandidates, handleRefusal, handleShapeAllowed };
