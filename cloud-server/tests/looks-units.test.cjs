'use strict';
// Ola 8 · fase 1 sin base de datos: el catálogo de piezas (looks/catalog.json) cumple sus reglas, el contraste del sorteo, los códigos,
// la bandera y el manifiesto de /looks/v1 igual a las rutas. El flujo en PostgreSQL: looks.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CATALOG_FILE, DRAW_ORDER, SLOTS, contrast, parseCatalog, loadCatalog, luminance, paletteTones, hexToOklch } = require('../looks/catalog');
const { normalizeCode, codeHash, newCode } = require('../looks/looks');
const { looksRoutes } = require('../looks/routes');
const { readCatalogConfig } = require('../catalog/config');
const { listMigrations } = require('../postgres-migrations');
const manifest = require('../looks/api-manifest.json');

const doc = () => JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));

test('el catálogo del repositorio: 48 tonos (16 colores base x oscuro, suyo, claro), cada uno fondo y silueta, todos en el sorteo', () => {
  const { items, milestones } = loadCatalog();
  const bgs = items.filter((i) => i.slot === 'BACKGROUND' && i.tone);
  const sils = items.filter((i) => i.slot === 'SILHOUETTE' && i.tone);
  assert.equal(bgs.length, 48); assert.equal(sils.length, 48);
  assert.ok([...bgs, ...sils].every((i) => i.starter && i.tone && i.id === `${i.slot === 'BACKGROUND' ? 'bg' : 'sil'}-${i.tone}`));
  assert.deepEqual(bgs.map((i) => i.tone), sils.map((i) => i.tone));
  assert.equal(new Set(bgs.map((i) => i.tone)).size, 48);
  assert.deepEqual(items.filter((i) => i.welcome).map((i) => i.id), ['hat-beta'], 'el Beta Hat es la pieza de bienvenida (hasta el fin de V2)');
  assert.deepEqual(milestones.map((m) => [m.id, m.metric, m.target, m.items]), [['FIRST_BEAT', 'BEATS_UPLOADED', 1, ['ears-light', 'ears-dark']],
    ['INVITE_1', 'INVITES_JOINED', 1, ['sil-oro']], ['INVITE_3', 'INVITES_JOINED', 3, ['bg-aurora']]]);
  assert.ok(!items.find((i) => i.id === 'sil-oro').starter, 'las recompensas no entran al sorteo');
  for (const id of ['hat-beta', 'ears-light', 'ears-dark']) {
    const src = JSON.parse(items.find((i) => i.id === id).assetJson).src;
    assert.ok(fs.existsSync(`${__dirname}/../../public${src}`), `${src} existe en public/`);
  }
});

test('la fórmula: el tono base queda igual; el oscuro tiene menos luz y el claro más, con el mismo tono de color', () => {
  const tones = paletteTones(doc().colors);
  for (const base of doc().colors.base) {
    const [dark, mine, light] = ['-oscuro', '', '-claro'].map((suffix) => tones.find((t) => t.tone === `${base.key}${suffix}`));
    assert.equal(mine.hex, base.hex.toUpperCase());
    const [d, m, l] = [dark, mine, light].map((t) => hexToOklch(t.hex));
    assert.ok(d.L < m.L && m.L < l.L, base.key);
    if (m.C > 0.05) for (const x of [d, l]) assert.ok(Math.abs(Math.atan2(Math.sin(x.H - m.H), Math.cos(x.H - m.H))) < 0.12, `${base.key}: mismo tono`);
  }
});

test('cambiar la fórmula o un tono suelto cambia el color, nunca el id que guardan las cuentas', () => {
  const before = loadCatalog().items;
  const d = doc();
  d.colors.formula.light.towardWhite = 0.6;
  d.colors.overrides = { 'rosa-oscuro': '#123456' };
  const after = parseCatalog(d).items;
  assert.deepEqual(after.map((i) => i.id), before.map((i) => i.id));
  const color = (items, id) => JSON.parse(items.find((i) => i.id === id).assetJson).color;
  assert.equal(color(after, 'bg-rosa-oscuro'), '#123456');
  assert.equal(color(after, 'sil-rosa-oscuro'), '#123456');
  assert.notEqual(color(after, 'bg-rosa-claro'), color(before, 'bg-rosa-claro'));
  assert.equal(color(after, 'bg-rosa'), color(before, 'bg-rosa'));
});

test('las reglas del catálogo rechazan lo que rompería la foto', () => {
  const bad = (mutate, re) => { const d = doc(); mutate(d); assert.throws(() => parseCatalog(d), re); };
  bad((d) => { d.colors.base[0].hex = 'red'; }, /bad base color/);
  bad((d) => { d.colors.base.push({ ...d.colors.base[0] }); }, /bad base color/);
  bad((d) => { d.colors.overrides = { nope: '#000000' }; }, /bad override/);
  bad((d) => { d.colors.formula.dark.lightness = 3; }, /bad dark formula/);
  bad((d) => { d.items[0].asset = { kind: 'SVG', src: 'http://x/y.svg' }; }, /bad asset/);
  bad((d) => { d.items.push({ ...d.items[0] }); }, /repeated item/);
  bad((d) => { d.items[0].slot = 'BODY'; }, /unknown slot/);
  bad((d) => { d.items.find((i) => i.id === 'ears-light').welcome = true; d.items.find((i) => i.id === 'ears-dark').welcome = true; }, /share a slot/);
  bad((d) => { d.milestones[0].items = ['missing']; }, /bad items/);
  // Un color base cuyo tono choca con otro (p. ej. verde + oscuro y un base verde-oscuro).
  bad((d) => { d.colors.base.push({ key: 'verde-oscuro', name: 'X', hex: '#001100' }); }, /repeated item id/);
});

test('contraste WCAG: blanco sobre negro 21:1', () => {
  assert.equal(Math.round(contrast(luminance('#FFFFFF'), luminance('#000000'))), 21);
  assert.deepEqual(DRAW_ORDER.slice(0, 2), ['BACKGROUND', 'SILHOUETTE']);
  assert.deepEqual([...new Set(Object.values(SLOTS))].sort(), ['ACCESSORY', 'BACKGROUND', 'EXTRA', 'HAT', 'HEAD', 'SILHOUETTE']);
});

test('el orden de dibujo y los lugares son los de la migración 0110', () => {
  const sql = listMigrations().find((m) => m.version === '0110').sql;
  const rows = [...sql.matchAll(/\('([A-Z]+)', '([A-Z]+)', (\d+), (true|false)\)/g)].map(([, slot, layer, draw]) => ({ slot, layer, draw: Number(draw) }));
  assert.deepEqual(rows.sort((a, b) => a.draw - b.draw).map((r) => r.slot), [...DRAW_ORDER]);
  for (const r of rows) assert.equal(SLOTS[r.slot], r.layer, r.slot);
});

test('los códigos se escriben como sea y se guardan solo como hash', () => {
  assert.equal(normalizeCode(' abcd-efgh 23 '), 'ABCDEFGH23');
  assert.equal(normalizeCode('ab'), null);
  assert.equal(normalizeCode('ABCDEF0O'), null, 'sin 0 ni O');
  assert.equal(normalizeCode(42), null);
  assert.match(codeHash('ABCDEFGH23'), /^[0-9a-f]{64}$/);
  for (let i = 0; i < 50; i++) { const c = newCode(); assert.equal(normalizeCode(c), c); }
});

test('BEATGALER_LOOKS_ENABLED enciende /looks/v1; apagada por defecto', () => {
  assert.equal(readCatalogConfig({}).looksEnabled, false);
  assert.equal(readCatalogConfig({ BEATGALER_LOOKS_ENABLED: 'true' }).looksEnabled, true);
  assert.equal(readCatalogConfig({ BEATGALER_LOOKS_ENABLED: '1' }).looksEnabled, false);
});

test('el manifiesto lista exactamente las rutas de /looks/v1', () => {
  const served = looksRoutes({}).map(([method, path]) => `${method.toUpperCase()} ${path}`).sort();
  assert.deepEqual(manifest.endpoints.map((e) => `${e.method} ${e.path}`).sort(), served);
  assert.equal(manifest.prefix, '/looks/v1');
});
