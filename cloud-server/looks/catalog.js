'use strict';
// Ola 8 · el catálogo de piezas de la foto de perfil como DATOS (looks/catalog.json), no como esquema: la paleta y las piezas cambian
// editando el archivo y volviéndolo a cargar (operator/looks-cli.js sync). Aquí solo reglas puras: validar el archivo y calcular la
// luminancia de los colores de inicio, que el sorteo de 0110 (look_start) usa para el contraste.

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
const MIN_CONTRAST = 1.8;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const MILESTONE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const SRC_RE = /^\/looks\/[a-z0-9][a-z0-9-]{0,63}\.(svg|webp)$/;
const METRICS = new Set(['BEATS_UPLOADED']);

// Luminancia relativa WCAG de un color #RRGGBB.
function luminance(hex) {
  const ch = (i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function validAsset(slot, a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const keys = Object.keys(a).sort().join(',');
  switch (a.kind) {
    case 'COLOR': return keys === 'color,kind' && HEX_RE.test(a.color);
    case 'GRADIENT': return keys === 'angle,kind,stops' && Number.isInteger(a.angle) && a.angle >= 0 && a.angle < 360
      && Array.isArray(a.stops) && a.stops.length >= 2 && a.stops.length <= 4 && a.stops.every((s) => HEX_RE.test(s));
    case 'SVG': case 'IMAGE':
      return (keys === 'kind,src' || (slot === 'BACKGROUND' && keys === 'front,kind,src' && SRC_RE.test(a.front))) && SRC_RE.test(a.src);
    case 'TILT': return slot === 'TILT' && keys === 'degrees,kind' && [-90, -45, -12, 12, 45, 90, 180].includes(a.degrees);
    default: return false;
  }
}
// Luminancia de un fondo o silueta de color (un degradado: la media de sus paradas); null si no es de color.
function assetLuminance(a) {
  if (a.kind === 'COLOR') return luminance(a.color);
  if (a.kind === 'GRADIENT') return a.stops.reduce((n, s) => n + luminance(s), 0) / a.stops.length;
  return null;
}

// → { items:[{id, slot, name, assetJson, lum, starter, welcome, sort}], milestones:[{id, metric, target, sort, items}] } o lanza
// TypeError con la primera regla rota. Cada fondo de inicio tiene al menos una silueta de inicio con contraste >= 1.8.
function parseCatalog(doc) {
  const fail = (msg) => { throw new TypeError(`looks catalog: ${msg}`); };
  if (!doc || doc.schema !== 'beatgaler.looks-catalog' || !Array.isArray(doc.items) || !Array.isArray(doc.milestones)) fail('not a looks catalog');
  const palettes = doc.palettes && typeof doc.palettes === 'object' ? doc.palettes : {};
  const starterIds = new Set(doc.starterPalette === null ? [] : palettes[doc.starterPalette] || fail(`unknown starterPalette ${doc.starterPalette}`));
  const seen = new Map();
  const items = doc.items.map((it) => {
    if (!it || !ID_RE.test(it.id) || seen.has(it.id)) fail(`bad or repeated item id ${it?.id}`);
    if (!Object.hasOwn(SLOTS, it.slot)) fail(`${it.id}: unknown slot ${it.slot}`);
    if (typeof it.name !== 'string' || !it.name.trim() || it.name.length > 60) fail(`${it.id}: bad name`);
    if (!validAsset(it.slot, it.asset)) fail(`${it.id}: bad asset`);
    const starter = starterIds.has(it.id);
    const welcome = it.welcome === true;
    const lum = assetLuminance(it.asset);
    if (starter && (!['BACKGROUND', 'SILHOUETTE'].includes(it.slot) || lum === null)) fail(`${it.id}: a starter piece is a colour background or silhouette`);
    if (starter && welcome) fail(`${it.id}: starter or welcome, not both`);
    if (welcome && REQUIRED_SLOTS.includes(it.slot)) fail(`${it.id}: a welcome piece cannot take the background or silhouette`);
    const row = { id: it.id, slot: it.slot, name: it.name.trim(), assetJson: JSON.stringify(it.asset), lum: lum === null ? null : Number(lum.toFixed(6)), starter, welcome, retired: it.retired === true, sort: Number.isInteger(it.sort) ? it.sort : 0 };
    if (row.retired && (starter || welcome)) fail(`${it.id}: a retired piece is neither starter nor welcome`);
    seen.set(it.id, row);
    return row;
  });
  for (const id of starterIds) if (!seen.has(id)) fail(`palette names a missing item ${id}`);
  const welcomeSlots = items.filter((i) => i.welcome).map((i) => i.slot);
  if (new Set(welcomeSlots).size !== welcomeSlots.length) fail('two welcome pieces share a slot');
  const bgs = items.filter((i) => i.starter && i.slot === 'BACKGROUND');
  const sils = items.filter((i) => i.starter && i.slot === 'SILHOUETTE');
  if (starterIds.size && (!bgs.length || !sils.length)) fail('a starter palette needs backgrounds and silhouettes');
  for (const bg of bgs) if (!sils.some((s) => contrast(s.lum, bg.lum) >= MIN_CONTRAST)) fail(`${bg.id}: no starter silhouette stands out on it`);
  const mids = new Set();
  const milestones = doc.milestones.map((m) => {
    if (!m || !MILESTONE_RE.test(m.id) || mids.has(m.id)) fail(`bad or repeated milestone ${m?.id}`);
    if (!METRICS.has(m.metric) || !Number.isInteger(m.target) || m.target < 1) fail(`${m.id}: bad metric or target`);
    if (!Array.isArray(m.items) || !m.items.length || !m.items.every((id) => seen.has(id) && !seen.get(id).retired)) fail(`${m.id}: bad items`);
    mids.add(m.id);
    return { id: m.id, metric: m.metric, target: m.target, sort: Number.isInteger(m.sort) ? m.sort : 0, retired: m.retired === true, items: [...new Set(m.items)] };
  });
  return { items, milestones };
}

const loadCatalog = (file = CATALOG_FILE) => parseCatalog(JSON.parse(fs.readFileSync(file, 'utf8')));

module.exports = { CATALOG_FILE, SLOTS, DRAW_ORDER, REQUIRED_SLOTS, MIN_CONTRAST, luminance, contrast, validAsset, parseCatalog, loadCatalog };
