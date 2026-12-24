'use strict';
// Ola 4 · S2 reglas del @ del perfil (DISENO-OLA4 §2.1 con las decisiones del propietario del 16-dic, §8 D8). Puras: sin DB ni red.
//  - Forma: 3–20 caracteres [a-z0-9._], sin punto al borde ni «..» (el mismo CHECK que catalog_public_profiles.handle en 0070).
//  - El @ «real» solo existe conectando X: una cuenta de X puede usar su @ de X tal cual. Cualquier otro @ termina en 4 cifras («purp4821»).
//  - Las 4 cifras las asigna BeatGaler y no se cambian nunca, como en Discord (propietario, 23-dic): el usuario solo elige el nombre que
//    va delante. El @ que es el usuario de X no se cambia.
//  - Las palabras reservadas (rutas de la Web y del Cloud, y marca) nunca son un @. Una ruta nueva de la Web entra en RESERVED_HANDLES.
// Lo que depende de otras cuentas (@ tomado, username ajeno) lo decide profiles.js bajo el cerrojo de nombres de la identidad.

const crypto = require('crypto');

const HANDLE_RE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const DIGITS = 4;
const DIGITS_TAIL_RE = /[0-9]{4}$/;
const BASE_MAX = 20 - DIGITS;

// §2.1 más las rutas de la Ola 3 (/p/, /l/) [I-10], la de la Ola 6 (/collab, el enlace para colaborar) y /beta (el enlace de los beta testers).
// Ola 7: /copyright. Sus otras rutas (/o/ y /store-terms) no caben en la forma de un @ (HANDLE_RE: 3 a 20 caracteres, sin guiones).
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

// Nombre de base para «nombre + 4 cifras»: el username sin «#…», en minúsculas, sin lo no permitido ni puntos al borde; 'user' si queda vacío.
function handleBase(username) {
  const base = String(username ?? '').split('#')[0].toLowerCase().replace(/[^a-z0-9._]/g, '').replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '').slice(0, BASE_MAX).replace(/\.+$/, '');
  return base || 'user';
}

const withDigits = (base, n) => `${base}${String(n).padStart(DIGITS, '0')}`;

// Las 4 cifras que BeatGaler asigna a la cuenta: las de su nombre de usuario («purp#4821»); si no las tiene, o si «nombre + cifras»
// ya está tomado (`attempt` > 0), unas que salen de su id. Siempre las mismas para la misma cuenta: no se eligen.
function assignedDigits(uid, username, attempt = 0) {
  const own = attempt === 0 && /#([0-9]{4})$/.exec(String(username ?? ''));
  return own ? Number(own[1]) : crypto.createHash('sha256').update(`${uid}:${attempt}`).digest().readUInt32BE(0) % 10 ** DIGITS;
}

const digitsOf = (h) => DIGITS_TAIL_RE.exec(h)?.[0] ?? null;

// ¿Por qué la cuenta no puede pasar a llevar el @ h (ya normalizado)? `own`: su @ de hoy (el de su perfil o, sin perfil, el que se le
// asigna). 'LOCKED': su @ es su usuario de X; 'DIGITS': no es «nombre + sus 4 cifras»; null: puede (falta que esté libre).
function handleRefusal(h, account, own) {
  const x = xHandleOf(account);
  if (x && own === x) return h === x ? null : 'LOCKED';
  if (x && h === x) return null;
  const digits = digitsOf(own);
  return digits && h.length > DIGITS && h.endsWith(digits) ? null : 'DIGITS';
}

// ¿Puede esta cuenta llevar el @ h (ya normalizado)? Su @ de X, o cualquier @ no reservado que termine en 4 cifras.
function handleShapeAllowed(h, account) {
  if (isReserved(h)) return false;
  return h === xHandleOf(account) || DIGITS_TAIL_RE.test(h);
}

module.exports = { HANDLE_RE, DIGITS, RESERVED_HANDLES, normalizeHandle, isReserved, xHandleOf, handleBase, withDigits, assignedDigits, digitsOf, handleRefusal, handleShapeAllowed };
