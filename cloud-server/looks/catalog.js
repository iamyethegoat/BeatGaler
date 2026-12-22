'use strict';
// Ola 8 · el catálogo de piezas de la foto de perfil como DATOS (looks/catalog.json), no como esquema: los colores y las piezas cambian
// editando el archivo y volviéndolo a cargar (operator/looks-cli.js sync). Aquí solo reglas puras: validar el archivo y generar los tonos.
//  - colors: los colores base del dueño y la fórmula (OKLCH) que da a cada uno un tono más oscuro y otro más claro; cada tono es un fondo
//    (bg-<tono>) y una silueta (sil-<tono>). overrides cambia un tono suelto a mano. La cuenta guarda el id, nunca el color, así que
//    cambiar la fórmula o un color cambia todas las fotos que lo usan.
//  - items: las piezas dibujadas (SVG o imagen): gorros, audífonos, stickers... Un SVG con tint HEAD toma el color de la cabeza.
//  - invites: la rotación mensual de premios por invitar (parseInvites).
//  - seasons: la pieza de temporada de cada mes (parseSeasons); la recibe quien entra a la app ese mes.

const fs = require('fs');
const path = require('path');

const CATALOG_FILE = path.join(__dirname, 'catalog.json');
const SLOTS = Object.freeze({
  BACKGROUND: 'BACKGROUND', SILHOUETTE: 'SILHOUETTE', HEAD: 'HEAD', HAT: 'HAT',
  NECK: 'ACCESSORY', EYES: 'ACCESSORY', EARS: 'ACCESSORY', STICKER: 'EXTRA', BORDER: 'EXTRA', TILT: 'EXTRA',
});
// Orden de dibujo (de atrás hacia adelante), el mismo de look_slots en 0110.
const DRAW_ORDER = Object.freeze(['BACKGROUND', 'SILHOUETTE', 'HEAD', 'NECK', 'EYES', 'HAT', 'EARS', 'STICKER', 'BORDER', 'TILT']);
const REQUIRED_SLOTS = Object.freeze(['BACKGROUND', 'SILHOUETTE']);
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const MILESTONE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const SRC_RE = /^\/looks\/[a-z0-9][a-z0-9-]{0,63}\.(svg|webp)$/;
const METRICS = new Set(['BEATS_UPLOADED', 'INVITES_JOINED', 'INVITES_PAID']);
// tint HEAD: el SVG pinta su fill="currentColor" con lo de la cabeza (la silueta puesta), así el pelo o la cara siempre coinciden.
const TINTS = new Set(['HEAD']);
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const TIER_RE = /^[1-9][0-9]{0,2}$/;

// ---------- color: sRGB <-> OKLCH (Björn Ottosson) ----------
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function hexToOklch(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return { L, C: Math.hypot(A, B), H: Math.atan2(B, A) };
}
function oklchToLinear(L, C, H) {
  const A = C * Math.cos(H); const B = C * Math.sin(H);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
}
const inGamut = (rgb) => rgb.every((x) => x >= -1e-6 && x <= 1 + 1e-6);
// El color con esa luz y ese tono; si la saturación pedida no cabe en sRGB, la mayor que cabe (búsqueda binaria).
function oklchToHex(L, C, H) {
  let c = C;
  if (!inGamut(oklchToLinear(L, c, H))) {
    let lo = 0; let hi = C;
    for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (inGamut(oklchToLinear(L, mid, H))) lo = mid; else hi = mid; }
    c = lo;
  }
  const byte = (x) => Math.round(255 * Math.min(1, Math.max(0, toGamma(Math.min(1, Math.max(0, x))))));
  return `#${oklchToLinear(L, c, H).map((x) => byte(x).toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}
// Luminancia relativa WCAG y contraste (para avisos y pruebas; el sorteo no filtra por contraste: decisión del dueño, 19-dic).
function luminance(hex) {
  const ch = (i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Los tonos de la paleta: por cada color base, oscuro, el suyo y claro. → [{tone, name, hex, sort}]
function paletteTones(colors) {
  const fail = (msg) => { throw new TypeError(`looks catalog: ${msg}`); };
  if (!colors || !Array.isArray(colors.base) || !colors.formula) fail('colors needs base and formula');
  const { dark, light } = colors.formula;
  const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;
  if (!dark || !num(dark.lightness, 0.1, 1) || !num(dark.chroma, 0, 2) || !KEY_RE.test(dark.suffix || '')) fail('bad dark formula');
  if (!light || !num(light.towardWhite, 0, 1) || !num(light.chroma, 0, 2) || !KEY_RE.test(light.suffix || '')) fail('bad light formula');
  const keys = new Set();
  const tones = [];
  colors.base.forEach((b, i) => {
    if (!b || !KEY_RE.test(b.key) || keys.has(b.key) || typeof b.name !== 'string' || !b.name.trim() || !HEX_RE.test(b.hex)) fail(`bad base color ${b?.key}`);
    keys.add(b.key);
    const { L, C, H } = hexToOklch(b.hex);
    const variants = [
      [`${b.key}-${dark.suffix}`, `${b.name} ${dark.nameSuffix || dark.suffix}`, oklchToHex(L * dark.lightness, C * dark.chroma, H)],
      [b.key, b.name, b.hex.toUpperCase()],
      [`${b.key}-${light.suffix}`, `${b.name} ${light.nameSuffix || light.suffix}`, oklchToHex(L + (1 - L) * light.towardWhite, C * light.chroma, H)],
    ];
    variants.forEach(([tone, name, hex], j) => tones.push({ tone, name, hex, sort: i * 3 + j }));
  });
  const byTone = new Map(tones.map((t) => [t.tone, t]));
  for (const [tone, hex] of Object.entries(colors.overrides || {})) {
    if (!byTone.has(tone) || !HEX_RE.test(hex)) fail(`bad override ${tone}`);
    byTone.get(tone).hex = hex.toUpperCase();
  }
  return tones;
}

function validAsset(slot, a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const keys = Object.keys(a).sort().join(',');
  switch (a.kind) {
    case 'COLOR': return keys === 'color,kind' && HEX_RE.test(a.color);
    case 'GRADIENT': return keys === 'angle,kind,stops' && Number.isInteger(a.angle) && a.angle >= 0 && a.angle < 360
      && Array.isArray(a.stops) && a.stops.length >= 2 && a.stops.length <= 4 && a.stops.every((s) => HEX_RE.test(s));
    case 'SVG': case 'IMAGE':
      return (keys === 'kind,src' || (slot === 'BACKGROUND' && keys === 'front,kind,src' && SRC_RE.test(a.front))
        || (a.kind === 'SVG' && keys === 'kind,src,tint' && TINTS.has(a.tint))) && SRC_RE.test(a.src);
    case 'TILT': return slot === 'TILT' && keys === 'degrees,kind' && [-90, -45, -12, 12, 45, 90, 180].includes(a.degrees);
    default: return false;
  }
}

// Premios por invitar (dueño, 19-dic): el conteo es del mes (UTC) y las piezas rotan. invites: {epoch:'AAAA-MM', tiers:{'<meta>': [ids]}};
// el mes N desde epoch da a cada meta la pieza tiers[meta][N % largo]. → {epoch, tiers:[{target, items}]} | null (sin la sección).
function parseInvites(raw, seen, fail) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== 'epoch,tiers') fail('invites needs epoch and tiers');
  if (!MONTH_RE.test(raw.epoch)) fail('invites: bad epoch (YYYY-MM)');
  if (!raw.tiers || typeof raw.tiers !== 'object' || Array.isArray(raw.tiers) || !Object.keys(raw.tiers).length) fail('invites: bad tiers');
  const tiers = Object.entries(raw.tiers).map(([key, pool]) => {
    if (!TIER_RE.test(key)) fail(`invites: bad tier ${key}`);
    if (!Array.isArray(pool) || !pool.length || new Set(pool).size !== pool.length) fail(`invites: tier ${key} needs distinct pieces`);
    for (const id of pool) {
      const it = seen.get(id);
      if (!it || it.retired || it.starter || it.welcome) fail(`invites: tier ${key}: bad piece ${id}`);
    }
    return { target: Number(key), items: [...pool] };
  }).sort((a, b) => a.target - b.target);
  return { epoch: raw.epoch, tiers };
}

// Piezas de temporada (DISENO-OLA8 §12; dueño, 19-dic): seasons: [{month:'AAAA-MM', item:'<id>'}]. La pieza de un mes solo se gana entrando
// a la app ese mes, así que no puede ser también del sorteo, de bienvenida, de una meta ni de un premio por invitar.
// → [{month, item}] ordenadas por mes ([] sin la sección).
function parseSeasons(raw, seen, milestones, invites, fail) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('seasons must be a list');
  const elsewhere = new Set([...milestones.flatMap((m) => m.items), ...(invites ? invites.tiers.flatMap((t) => t.items) : [])]);
  const months = new Set();
  return raw.map((s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s) || Object.keys(s).sort().join(',') !== 'item,month') fail('a season needs month and item');
    if (!MONTH_RE.test(s.month) || months.has(s.month)) fail(`seasons: bad or repeated month ${s.month}`);
    const it = seen.get(s.item);
    if (!it || it.retired || it.starter || it.welcome || elsewhere.has(s.item)) fail(`seasons ${s.month}: bad piece ${s.item}`);
    months.add(s.month);
    return { month: s.month, item: s.item };
  }).sort((a, b) => a.month.localeCompare(b.month));
}

// Meses enteros entre epoch ('AAAA-MM') y la fecha (UTC). Negativo antes de epoch.
function monthIndex(epoch, at = new Date()) {
  const [, y, m] = MONTH_RE.exec(epoch);
  return (at.getUTCFullYear() - Number(y)) * 12 + at.getUTCMonth() - (Number(m) - 1);
}
// La pieza de una meta en ese mes: la rotación sigue también hacia atrás (índice siempre positivo).
const rotationPick = (pool, index) => pool[((index % pool.length) + pool.length) % pool.length];

// → { items:[{id, slot, name, assetJson, tone, starter, welcome, retired, sort}], milestones:[{id, metric, target, sort, retired, items}],
//     invites: {epoch, tiers:[{target, items}]} | null, seasons: [{month, item}] }
// o lanza TypeError con la primera regla rota.
function parseCatalog(doc) {
  const fail = (msg) => { throw new TypeError(`looks catalog: ${msg}`); };
  if (!doc || doc.schema !== 'beatgaler.looks-catalog' || !Array.isArray(doc.items) || !Array.isArray(doc.milestones)) fail('not a looks catalog');
  const seen = new Map();
  const items = [];
  const add = (row) => { if (seen.has(row.id)) fail(`repeated item id ${row.id}`); seen.set(row.id, row); items.push(row); };
  if (doc.colors) {
    const starter = doc.colors.starter === true;
    for (const t of paletteTones(doc.colors)) {
      const assetJson = JSON.stringify({ kind: 'COLOR', color: t.hex });
      add({ id: `bg-${t.tone}`, slot: 'BACKGROUND', name: t.name, assetJson, tone: t.tone, starter, welcome: false, retired: false, sort: t.sort });
      add({ id: `sil-${t.tone}`, slot: 'SILHOUETTE', name: t.name, assetJson, tone: t.tone, starter, welcome: false, retired: false, sort: t.sort });
    }
  }
  for (const it of doc.items) {
    if (!it || !ID_RE.test(it.id)) fail(`bad item id ${it?.id}`);
    if (!Object.hasOwn(SLOTS, it.slot)) fail(`${it.id}: unknown slot ${it.slot}`);
    if (typeof it.name !== 'string' || !it.name.trim() || it.name.length > 60) fail(`${it.id}: bad name`);
    if (!validAsset(it.slot, it.asset)) fail(`${it.id}: bad asset`);
    const welcome = it.welcome === true;
    if (welcome && REQUIRED_SLOTS.includes(it.slot)) fail(`${it.id}: a welcome piece cannot take the background or silhouette`);
    if (it.retired === true && welcome) fail(`${it.id}: a retired piece is not a welcome piece`);
    add({ id: it.id, slot: it.slot, name: it.name.trim(), assetJson: JSON.stringify(it.asset), tone: null, starter: false, welcome,
      retired: it.retired === true, sort: Number.isInteger(it.sort) ? it.sort : 0 });
  }
  const welcomeSlots = items.filter((i) => i.welcome).map((i) => i.slot);
  if (new Set(welcomeSlots).size !== welcomeSlots.length) fail('two welcome pieces share a slot');
  const starters = items.filter((i) => i.starter);
  if (starters.length && (!starters.some((i) => i.slot === 'BACKGROUND') || !starters.some((i) => i.slot === 'SILHOUETTE'))) fail('the draw needs backgrounds and silhouettes');
  const mids = new Set();
  const milestones = doc.milestones.map((m) => {
    if (!m || !MILESTONE_RE.test(m.id) || mids.has(m.id)) fail(`bad or repeated milestone ${m?.id}`);
    if (!METRICS.has(m.metric) || !Number.isInteger(m.target) || m.target < 1) fail(`${m.id}: bad metric or target`);
    if (!Array.isArray(m.items) || !m.items.length || !m.items.every((id) => seen.has(id) && !seen.get(id).retired)) fail(`${m.id}: bad items`);
    mids.add(m.id);
    return { id: m.id, metric: m.metric, target: m.target, sort: Number.isInteger(m.sort) ? m.sort : 0, retired: m.retired === true, items: [...new Set(m.items)] };
  });
  const invites = parseInvites(doc.invites, seen, fail);
  return { items, milestones, invites, seasons: parseSeasons(doc.seasons, seen, milestones, invites, fail) };
}

const loadCatalog = (file = CATALOG_FILE) => parseCatalog(JSON.parse(fs.readFileSync(file, 'utf8')));

module.exports = { CATALOG_FILE, SLOTS, DRAW_ORDER, REQUIRED_SLOTS, luminance, contrast, hexToOklch, oklchToHex, paletteTones, validAsset, parseCatalog, loadCatalog,
  monthIndex, rotationPick };
