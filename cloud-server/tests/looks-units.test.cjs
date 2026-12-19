'use strict';
// Ola 8 · fase 1 sin base de datos: el catálogo de piezas (looks/catalog.json) cumple sus reglas, el contraste del sorteo, los códigos,
// la bandera y el manifiesto de /looks/v1 igual a las rutas. El flujo en PostgreSQL: looks.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CATALOG_FILE, DRAW_ORDER, SLOTS, MIN_CONTRAST, contrast, parseCatalog, loadCatalog, luminance } = require('../looks/catalog');
const { normalizeCode, codeHash, newCode } = require('../looks/looks');
const { looksRoutes } = require('../looks/routes');
const { readCatalogConfig } = require('../catalog/config');
const { listMigrations } = require('../postgres-migrations');
const manifest = require('../looks/api-manifest.json');

const doc = () => JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));

test('el catálogo del repositorio es válido y cada fondo de inicio tiene una silueta de inicio que se distingue', () => {
  const { items, milestones } = loadCatalog();
  const starters = items.filter((i) => i.starter);
  const bgs = starters.filter((i) => i.slot === 'BACKGROUND');
  const sils = starters.filter((i) => i.slot === 'SILHOUETTE');
  assert.ok(bgs.length >= 4 && sils.length >= 4);
  for (const bg of bgs) assert.ok(sils.some((s) => contrast(s.lum, bg.lum) >= MIN_CONTRAST), bg.id);
  assert.deepEqual(items.filter((i) => i.welcome).map((i) => i.id), ['hat-beta'], 'el Beta Hat es la pieza de bienvenida (hasta el fin de V2)');
  assert.deepEqual(milestones.map((m) => [m.id, m.metric, m.target, m.items]), [['FIRST_BEAT', 'BEATS_UPLOADED', 1, ['ears-light', 'ears-dark']]]);
  for (const id of ['hat-beta', 'ears-light', 'ears-dark']) {
    const src = JSON.parse(items.find((i) => i.id === id).assetJson).src;
    assert.ok(fs.existsSync(`${__dirname}/../../public${src}`), `${src} existe en public/`);
  }
});

test('cada paleta del archivo se puede elegir como paleta de inicio', () => {
  for (const palette of Object.keys(doc().palettes)) assert.doesNotThrow(() => parseCatalog({ ...doc(), starterPalette: palette }), palette);
  assert.equal(parseCatalog({ ...doc(), starterPalette: null }).items.filter((i) => i.starter).length, 0, 'sin paleta nadie recibe colores');
});

test('las reglas del catálogo rechazan lo que rompería la foto', () => {
  const bad = (mutate, re) => { const d = doc(); mutate(d); assert.throws(() => parseCatalog(d), re); };
  bad((d) => { d.items[0].asset = { kind: 'COLOR', color: 'red' }; }, /bad asset/);
  bad((d) => { d.items.push({ ...d.items[0] }); }, /repeated item/);
  bad((d) => { d.items[0].slot = 'BODY'; }, /unknown slot/);
  bad((d) => { d.starterPalette = 'Z'; }, /unknown starterPalette/);
  bad((d) => { d.items.find((i) => i.id === 'ears-light').welcome = true; d.items.find((i) => i.id === 'ears-dark').welcome = true; }, /share a slot/);
  bad((d) => { d.milestones[0].items = ['missing']; }, /bad items/);
  // Un fondo de inicio donde ninguna silueta de inicio se distingue.
  bad((d) => {
    d.items.push({ id: 'bg-test-gris', slot: 'BACKGROUND', name: 'Gris', asset: { kind: 'COLOR', color: '#7F7F7F' } });
    d.palettes.T = ['bg-test-gris', 'sil-d-gris'];
    d.starterPalette = 'T';
  }, /no starter silhouette stands out/);
});

test('contraste WCAG: blanco sobre negro 21:1 y el mínimo del sorteo es 1.8', () => {
  assert.equal(Math.round(contrast(luminance('#FFFFFF'), luminance('#000000'))), 21);
  assert.equal(MIN_CONTRAST, 1.8);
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
