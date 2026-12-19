'use strict';
// Ola 8 · fase 1 sin base de datos: el catálogo de piezas (looks/catalog.json) cumple sus reglas, el contraste del sorteo, los códigos,
// la bandera y el manifiesto de /looks/v1 igual a las rutas. El flujo en PostgreSQL: looks.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CATALOG_FILE, DRAW_ORDER, SLOTS, contrast, parseCatalog, loadCatalog, luminance, paletteTones, hexToOklch, validAsset, monthIndex, rotationPick } = require('../looks/catalog');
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
  assert.deepEqual(milestones.map((m) => [m.id, m.metric, m.target, m.items]), [['FIRST_BEAT', 'BEATS_UPLOADED', 1, ['ears-light', 'ears-dark']]],
    'las metas de invitar ya no son de siempre: rotan por mes (invites)');
  assert.ok(!items.find((i) => i.id === 'sil-oro').starter, 'las recompensas no entran al sorteo');
  for (const it of items.filter((i) => ['SVG', 'IMAGE'].includes(JSON.parse(i.assetJson).kind))) {
    const src = JSON.parse(it.assetJson).src;
    assert.ok(fs.existsSync(`${PUBLIC}${src}`), `${src} existe en public/`);
  }
});

const PUBLIC = `${__dirname}/../../public`;
// Las piezas del dueño (19-dic): plantillas de piezas-plantillas.json, {HEAD} → currentColor (tint HEAD) y {C} → su color fijo.
const NEW_PIECES = [
  ['hat-spikes', 'HAT', 'Spiky hair', true], ['hat-horns', 'HAT', 'Horns', true],
  ['hat-dreads-black', 'HAT', 'Dreads (black)', true], ['hat-dreads-brown', 'HAT', 'Dreads (brown)', true],
  ['hat-dreads-blonde', 'HAT', 'Dreads (blonde)', true], ['hat-dreads-red', 'HAT', 'Dreads (red)', true],
  ['head-mask', 'HEAD', 'Hockey mask', true], ['head-clock', 'HEAD', 'Clock', false], ['sticker-zzz', 'STICKER', 'Zzz', true],
  ['top-dragon-red', 'BORDER', 'Dragon (red)', false], ['top-dragon-green', 'BORDER', 'Dragon (green)', false], ['top-dragon-purple', 'BORDER', 'Dragon (purple)', false],
];
const FIXED = { 'hat-dreads-black': '#141414', 'hat-dreads-brown': '#5A3519', 'hat-dreads-blonde': '#E8C46A', 'hat-dreads-red': '#B3261E', 'head-mask': '#FDFDCE',
  'head-clock': '#8C939A', 'sticker-zzz': '#2250BE', 'top-dragon-red': '#C8102E', 'top-dragon-green': '#49A248', 'top-dragon-purple': '#7A2CB8' };

test('las piezas nuevas: su lugar, su nombre, tint HEAD donde toman el color de la cabeza; nunca manos ni brazos', () => {
  const { items } = loadCatalog();
  for (const [id, slot, name, tint] of NEW_PIECES) {
    const it = items.find((i) => i.id === id);
    assert.ok(it, id);
    assert.deepEqual([it.slot, it.name, it.starter, it.welcome], [slot, name, false, false], id);
    assert.deepEqual(JSON.parse(it.assetJson), { kind: 'SVG', src: `/looks/${id}.svg`, ...(tint ? { tint: 'HEAD' } : {}) }, id);
  }
  assert.ok(!items.some((i) => /hand|mano|arm|finger|dedo|rock/.test(i.id)), 'las manos quedaron fuera (decisión del dueño)');
  assert.ok(!fs.readdirSync(`${PUBLIC}/looks`).some((f) => /hand|mano|dedo|rock/.test(f)));
});

test('los SVG de public/looks: marco 1024, sin scripts, metadatos, c2pa ni comentarios; currentColor solo en las piezas con tint', () => {
  const { items } = loadCatalog();
  const tinted = new Set(items.filter((i) => JSON.parse(i.assetJson).tint === 'HEAD').map((i) => JSON.parse(i.assetJson).src));
  for (const src of new Set(items.map((i) => JSON.parse(i.assetJson).src).filter(Boolean))) {
    const svg = fs.readFileSync(`${PUBLIC}${src}`, 'utf8');
    assert.match(svg, /^<svg [^>]*viewBox="0 0 1024 1024"[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>/, src);
    assert.ok(svg.trimEnd().endsWith('</svg>'), src);
    assert.doesNotMatch(svg, /<script|<metadata|c2pa|<!--|\son[a-z]+=|javascript:|<foreignObject|href="http/i, src);
    assert.equal(/currentColor/.test(svg), tinted.has(src), `${src}: currentColor ⇔ tint HEAD`);
    assert.doesNotMatch(svg, /\{(HEAD|BODY|C)\}/, `${src}: sin marcadores de plantilla`);
  }
  for (const [id, hex] of Object.entries(FIXED)) assert.ok(fs.readFileSync(`${PUBLIC}/looks/${id}.svg`, 'utf8').includes(hex), `${id} lleva ${hex}`);
  const mask = fs.readFileSync(`${PUBLIC}/looks/head-mask.svg`, 'utf8');
  // La máscara conserva su textura (dueño, 19-dic): sus detalles rojos y negros, como en su dibujo original.
  assert.ok(/#ce0c0a/i.test(mask) && /#000000/.test(mask), 'la máscara lleva sus detalles rojos y negros');
});

test('invites: rotación mensual de 1, 3 y 10 desde 2026-12 en el orden del dueño; el mes N da pool[N % largo]', () => {
  const { invites } = loadCatalog();
  assert.deepEqual(invites, { epoch: '2026-12', tiers: [
    { target: 1, items: ['sticker-zzz', 'head-clock', 'sil-oro', 'head-mask'] },
    { target: 3, items: ['hat-spikes', 'hat-dreads-black', 'hat-horns', 'bg-aurora', 'hat-dreads-brown', 'hat-dreads-blonde', 'hat-dreads-red'] },
    { target: 10, items: ['top-dragon-red', 'top-dragon-green', 'top-dragon-purple'] },
  ] });
  const at = (iso) => monthIndex('2026-12', new Date(iso));
  assert.deepEqual([at('2026-12-01T00:00:00Z'), at('2026-12-31T23:59:59Z'), at('2027-01-01T00:00:00Z'), at('2027-12-15T00:00:00Z'), at('2026-11-30T00:00:00Z')], [0, 0, 1, 12, -1]);
  const pick = (target, iso) => rotationPick(invites.tiers.find((t) => t.target === target).items, at(iso));
  assert.deepEqual([pick(1, '2026-12-19T00:00:00Z'), pick(3, '2026-12-19T00:00:00Z'), pick(10, '2026-12-19T00:00:00Z')], ['sticker-zzz', 'hat-spikes', 'top-dragon-red'], 'diciembre 2026 = el primero');
  assert.deepEqual([pick(1, '2027-01-02T00:00:00Z'), pick(1, '2027-04-02T00:00:00Z'), pick(10, '2027-03-02T00:00:00Z')], ['head-clock', 'sticker-zzz', 'top-dragon-red'], 'da la vuelta');
  assert.equal(pick(1, '2026-11-02T00:00:00Z'), 'head-mask', 'antes de epoch también');
});

test('las reglas de invites y de tint rechazan lo que rompería los premios', () => {
  const bad = (mutate, re) => { const d = doc(); mutate(d); assert.throws(() => parseCatalog(d), re); };
  bad((d) => { d.invites.epoch = '2026-13'; }, /bad epoch/);
  bad((d) => { d.invites.extra = 1; }, /needs epoch and tiers/);
  bad((d) => { d.invites.tiers = {}; }, /bad tiers/);
  bad((d) => { d.invites.tiers['0'] = ['sil-oro']; }, /bad tier 0/);
  bad((d) => { d.invites.tiers['1'] = []; }, /distinct pieces/);
  bad((d) => { d.invites.tiers['1'] = ['sil-oro', 'sil-oro']; }, /distinct pieces/);
  bad((d) => { d.invites.tiers['1'] = ['missing']; }, /bad piece missing/);
  bad((d) => { d.invites.tiers['1'] = ['bg-rosa']; }, /bad piece bg-rosa/); // del sorteo
  bad((d) => { d.invites.tiers['1'] = ['hat-beta']; }, /bad piece hat-beta/); // de bienvenida
  bad((d) => { d.items.find((i) => i.id === 'head-clock').retired = true; }, /bad piece head-clock/);
  const d = doc(); delete d.invites;
  assert.equal(parseCatalog(d).invites, null, 'sin la sección: sin premios del mes');
  assert.equal(validAsset('HAT', { kind: 'SVG', src: '/looks/a.svg', tint: 'HEAD' }), true);
  assert.equal(validAsset('HAT', { kind: 'SVG', src: '/looks/a.svg', tint: 'BODY' }), false);
  assert.equal(validAsset('HAT', { kind: 'IMAGE', src: '/looks/a.webp', tint: 'HEAD' }), false);
  assert.equal(validAsset('HAT', { kind: 'SVG', src: '/looks/a.svg', tint: 'HEAD', x: 1 }), false);
});

test('seasons (0113): una pieza por mes que solo se gana entrando ese mes; las reglas rechazan lo que se pisaría con otras formas de ganarla', () => {
  assert.deepEqual(loadCatalog().seasons, [{ month: '2026-12', item: 'hat-christmas' }], 'diciembre 2026: el gorrito de Navidad del dueño');
  const withHat = () => { const d = doc(); d.items.push({ id: 'hat-xmas', slot: 'HAT', name: 'Christmas hat', asset: { kind: 'SVG', src: '/looks/hat-xmas.svg' }, sort: 30 }); return d; };
  const d = withHat(); d.seasons = [{ month: '2027-01', item: 'hat-xmas' }, { month: '2026-12', item: 'hat-xmas' }];
  assert.deepEqual(parseCatalog(d).seasons, [{ month: '2026-12', item: 'hat-xmas' }, { month: '2027-01', item: 'hat-xmas' }], 'ordenadas por mes');
  const bad = (seasons, re) => { const x = withHat(); x.seasons = seasons; assert.throws(() => parseCatalog(x), re); };
  bad({}, /must be a list/);
  bad([{ month: '2026-12' }], /needs month and item/);
  bad([{ month: '2026-13', item: 'hat-xmas' }], /bad or repeated month/);
  bad([{ month: '2026-12', item: 'hat-xmas' }, { month: '2026-12', item: 'hat-xmas' }], /bad or repeated month/);
  bad([{ month: '2026-12', item: 'missing' }], /bad piece missing/);
  bad([{ month: '2026-12', item: 'bg-rosa' }], /bad piece bg-rosa/); // del sorteo
  bad([{ month: '2026-12', item: 'hat-beta' }], /bad piece hat-beta/); // de bienvenida
  bad([{ month: '2026-12', item: 'ears-light' }], /bad piece ears-light/); // de una meta
  bad([{ month: '2026-12', item: 'sticker-zzz' }], /bad piece sticker-zzz/); // premio por invitar
});

test('0113: una sola medida para el avance y para regalar; las metas se dan al subir, al leer /me y en el relleno', () => {
  const sql = listMigrations().find((m) => m.version === '0113').sql;
  for (const fn of ['look_metric', 'look_reach_due', 'look_season_grant']) assert.match(sql, new RegExp(`CREATE FUNCTION ${fn}\\(`));
  const ops = fs.readFileSync(require.resolve('../catalog/operations'), 'utf8');
  assert.match(ops, /look_reach_due\(\$1\)/);
  assert.doesNotMatch(ops, /'FIRST_BEAT'/, 'ninguna meta escrita a mano en el catálogo');
  const looksJs = fs.readFileSync(require.resolve('../looks/looks'), 'utf8');
  assert.match(looksJs, /look_reach_due\(\$1\) AS due, look_season_grant\(\$1\)/);
  assert.doesNotMatch(looksJs, /catalog_transfer_operations/, 'el avance no cuenta con otra medida');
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

test('0111: la rotación de invitaciones es un esquema aparte, sin tocar 0110', () => {
  const sql = listMigrations().find((m) => m.version === '0111').sql;
  assert.match(sql, /CREATE TABLE look_invite_tiers/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION look_invite_rewards/);
});

test('0112: la invitación cuenta con el correo verificado (o Google / X) y 5 beats subidos, mirado al subir, al verificar y al reclamar', () => {
  const sql = listMigrations().find((m) => m.version === '0112').sql;
  assert.match(sql, /look_invite_qualify_beats\(\) RETURNS integer LANGUAGE sql IMMUTABLE AS \$\$ SELECT 5 \$\$/);
  for (const t of ['look_invite_qualify_on_import', 'look_invite_qualify_on_email', 'look_invite_qualify_on_provider']) assert.match(sql, new RegExp(`CREATE TRIGGER ${t}`));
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
