'use strict';
// Ola 3 · límites de la API pública /share/v1 (DISENO-OLA3 §2.1 y §5). En la memoria del proceso: un solo proceso Cloud (ADR-0004).
// Las claves son hashes (origen del día, visitante, puerta), nunca una IP ni un token. Ventanas fijas por clave, con barrido cuando el mapa
// crece: un atacante que inventa claves no hace crecer la memoria sin límite. Un origen son muchas personas
// (los teléfonos de una compañía salen por pocas IP): sus topes dejan llegar a unas 150 en un minuto, como VISITOR_CAPS.perOrigin.

const SHARE_LIMITS = Object.freeze({
  open: Object.freeze({ max: 200, windowMs: 60_000 }), // por origen
  session: Object.freeze({ max: 400, windowMs: 60_000 }), // por origen; cada visita usa dos (reserva y vínculo)
  notFound: Object.freeze({ max: 20, windowMs: 10 * 60_000, blockMs: 10 * 60_000 }), // fallos 404 por origen → 429 durante blockMs
  accessVisitor: Object.freeze({ max: 240, windowMs: 60_000 }), // ítems de access por visitante
  accessDoor: Object.freeze({ max: 10_000, windowMs: 60_000 }), // ítems de access por puerta
  report: Object.freeze({ max: 6, windowMs: 60 * 60_000 }), // informes de flood por visitante
  playedMs: 30 * 60_000, // una reproducción por visitante, beat y puerta en esta ventana
  inFlight: 400, // peticiones /share/v1 a la vez
});
const MAX_KEYS = 100_000;

// → { take(name, key, n) → 0 | retryAfterMs, failed(key), blockedFor(key) → 0 | retryAfterMs, once(key) → boolean, forget(key) }
function createShareLimits({ limits = SHARE_LIMITS, now = () => Date.now(), maxKeys = MAX_KEYS } = {}) {
  const windows = new Map(); // `${name}|${key}` → { count, resetAt }
  const blocks = new Map(); // origen → hasta cuándo responde 429
  const seen = new Map(); // clave de reproducción → hasta cuándo no vuelve a contar
  const ms = () => Number(now());

  // Barrido de lo vencido; si aún sobra, se olvida lo más antiguo (un Map conserva el orden de inserción).
  function bound(map, at, alive) {
    if (map.size < maxKeys) return;
    for (const [k, v] of map) if (!alive(v, at)) map.delete(k);
    for (const k of map.keys()) { if (map.size < maxKeys) break; map.delete(k); }
  }

  // Suma n en la ventana de `name` para `key`; si pasaría del máximo, no suma y devuelve cuánto falta para la siguiente ventana.
  function take(name, key, n = 1) {
    const rule = limits[name];
    if (!rule) throw new Error(`unknown share limit ${name}`);
    const at = ms(); const id = `${name}|${key}`;
    let w = windows.get(id);
    if (!w || w.resetAt <= at) {
      bound(windows, at, (v, t) => v.resetAt > t);
      w = { count: 0, resetAt: at + rule.windowMs };
      windows.set(id, w);
    }
    if (w.count + n > rule.max) return Math.max(1, w.resetAt - at);
    w.count += n;
    return 0;
  }

  function blockedFor(key) {
    const until = blocks.get(key);
    if (until === undefined) return 0;
    const left = until - ms();
    if (left > 0) return left;
    blocks.delete(key);
    return 0;
  }

  // Un fallo 404 de este origen; al pasar del máximo, el origen queda bloqueado blockMs.
  function failed(key) {
    if (take('notFound', key) === 0) return;
    bound(blocks, ms(), (until, t) => until > t);
    blocks.set(key, ms() + limits.notFound.blockMs);
  }

  // true la primera vez en playedMs; después, false hasta que vence.
  function once(key) {
    const at = ms(); const until = seen.get(key);
    if (until !== undefined && until > at) return false;
    bound(seen, at, (u, t) => u > t);
    seen.set(key, at + limits.playedMs);
    return true;
  }
  const forget = (key) => { seen.delete(key); };

  return Object.freeze({ limits, take, failed, blockedFor, once, forget });
}

module.exports = { SHARE_LIMITS, createShareLimits };
