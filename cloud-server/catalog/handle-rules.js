'use strict';
// Ola 4 · S2 reglas del @ del perfil (DISENO-OLA4 §2.1 con las decisiones del propietario del 16-dic, §8 D8). Puras: sin DB ni red.
//  - Forma: 3–20 caracteres [a-z0-9._], sin punto al borde ni «..» (el mismo CHECK que catalog_public_profiles.handle en 0070).
//  - El @ «real» solo existe conectando X: una cuenta de X puede usar su @ de X tal cual. Cualquier otro @ termina en 4 cifras («purp4821»).
//  - Las palabras reservadas (rutas de la Web y del Cloud, y marca) nunca son un @. Una ruta nueva de la Web entra en RESERVED_HANDLES.
// Lo que depende de otras cuentas (@ tomado, username ajeno) lo decide profiles.js bajo el cerrojo de nombres de la identidad.

const HANDLE_RE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const DIGITS = 4;
const DIGITS_TAIL_RE = /[0-9]{4}$/;
const BASE_MAX = 20 - DIGITS;

// §2.1 más las rutas de la Ola 3 (/p/, /l/) [I-10], la de la Ola 6 (/collab, el enlace para colaborar) y /beta (el enlace de los beta testers).
const RESERVED_HANDLES = Object.freeze(new Set([
  'about', 'account', 'admin', 'api', 'app', 'assets', 'auth', 'b', 'beat', 'beats', 'beatgaler', 'beta', 'billing', 'blog', 'catalog', 'cloud', 'collab', 'create',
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

// ¿Puede esta cuenta llevar el @ h (ya normalizado)? Su @ de X, o cualquier @ no reservado que termine en 4 cifras.
function handleShapeAllowed(h, account) {
  if (isReserved(h)) return false;
  return h === xHandleOf(account) || DIGITS_TAIL_RE.test(h);
}

module.exports = { HANDLE_RE, DIGITS, RESERVED_HANDLES, normalizeHandle, isReserved, xHandleOf, handleBase, withDigits, handleShapeAllowed };
