// O1-9 / O2-5: recorre la aplicación de la prueba manual (todo falso y local) con Chrome emulando un teléfono y guarda
// una captura y unas medidas por pantalla. La emulación enseña tamaños, recortes y desbordes; no reproduce el teclado,
// la barra del navegador ni el tacto: eso solo lo confirma un teléfono real.
//
// Uso (con `node scripts/prueba-manual.cjs` ya arrancado):
//   node scripts/prueba-manual/sonda-movil.mjs --clave <contraseña de la cuenta de ejemplo> --salida <carpeta fuera del repo>
//   Opcionales: --app http://127.0.0.1:5170  --correo demo@prueba.local  --solo landing,galeria  --ancho 390 --alto 664
//   El alto por defecto (664) es lo que deja ver el navegador de un teléfono de 390×844, no la pantalla entera.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
import { confirmSignupCode, ENTRY, logIn, register, showLoginEmail } from './entrada.mjs';

const { values } = parseArgs({ options: {
  app: { type: 'string', default: 'http://127.0.0.1:5170' }, correo: { type: 'string', default: 'demo@prueba.local' },
  clave: { type: 'string' }, salida: { type: 'string' }, solo: { type: 'string' },
  ancho: { type: 'string', default: '390' }, alto: { type: 'string', default: '664' },
} });
if (!values.clave || !values.salida) { console.error('Faltan --clave y --salida.'); process.exit(2); }
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(values.app)) { console.error('NEGADO: --app debe ser la prueba local.'); process.exit(2); }
const OUT = path.resolve(values.salida);
fs.mkdirSync(OUT, { recursive: true });
const only = values.solo ? new Set(values.solo.split(',')) : null;
const width = Number(values.ancho);
const height = Number(values.alto);

// Perfil nuevo en cada pasada: ninguna sesión de la anterior decide qué cuenta se ve.
const profile = path.join(OUT, 'perfil');
fs.rmSync(profile, { recursive: true, force: true });
const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: {
  browserName: 'chrome',
  'wdio:chromedriverOptions': { binary: chromedriver },
  'goog:chromeOptions': {
    binary: chromeBinary,
    args: ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${profile}`],
    mobileEmulation: {
      deviceMetrics: { width, height, pixelRatio: 2, mobile: true, touch: true },
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    },
  },
} });

const results = [];
const ex = (fn, ...args) => browser.execute(fn, ...args);
async function waitFor(fn, what, timeout = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`no apareció: ${what}`);
    await sleep(150);
  }
}
const exists = (selector) => browser.$(selector).isExisting();
const tap = async (selector) => { const el = browser.$(selector); await el.waitForExist({ timeout: 15_000 }); await el.click(); };
// Pulsa el primer control visible cuyo texto o etiqueta coincide. Devuelve false si no hay ninguno.
const tapText = (pattern) => ex((source) => {
  const re = new RegExp(source, 'i');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const el = [...document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="tab"]')]
    .find((node) => visible(node) && re.test(`${node.getAttribute('aria-label') || ''} ${node.textContent || ''}`.trim()))
    // Hay menús hechos con elementos sin papel de botón: vale el que solo contiene ese texto.
    || [...document.querySelectorAll('div, span, li')].find((node) => visible(node) && node.children.length === 0 && re.test((node.textContent || '').trim()));
  if (!el) return false;
  el.click();
  return true;
}, pattern.source);

// Medidas que no dependen del ojo: desborde horizontal, controles pequeños, campos que harían zoom en iOS, textos mínimos.
const measure = () => ex(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.className || el.tagName).toString().trim().replace(/\s+/g, ' ').slice(0, 40);
  const box = (el) => { const r = el.getBoundingClientRect(); return `${Math.round(r.width)}x${Math.round(r.height)}`; };
  const controls = [...document.querySelectorAll('button, a[href], [role="button"], [role="menuitem"], [role="tab"], input, select, textarea')].filter(visible);
  const small = controls.filter((el) => { const r = el.getBoundingClientRect(); return r.width < 40 || r.height < 40; });
  const fields = [...document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]), textarea, select')].filter(visible);
  const all = [...document.body.querySelectorAll('*')].filter(visible);
  const cut = all.filter((el) => { const r = el.getBoundingClientRect(); return r.right > vw + 1 || r.left < -1; }).filter((el) => !el.closest('[data-library-scroll] [data-card]'));
  // Controles que quedan fuera de la pantalla sin ningún contenedor que el dedo pueda desplazar para traerlos.
  const fingerScrolls = (el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1;
  const pageScrolls = !/hidden|clip/.test(getComputedStyle(document.body).overflowY) && !/hidden|clip/.test(getComputedStyle(document.documentElement).overflowY);
  const unreachable = [...document.querySelectorAll('button, a[href], input:not([type="hidden"]):not([type="file"]), select, textarea')].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden' || el.closest('[data-library-scroll]')) return false;
    if (r.top < vh - 8 && r.bottom > 8) return false;
    if (pageScrolls) return false;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (fingerScrolls(parent)) return false;
    return true;
  });
  const texts = all.filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1));
  const tiny = texts.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 11);
  return {
    viewport: `${vw}x${vh}`,
    pageScrollsSideways: document.documentElement.scrollWidth > vw + 1 || document.body.scrollWidth > vw + 1,
    scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    controls: controls.length,
    unreachable: unreachable.map((el) => `${name(el)} [a ${Math.round(el.getBoundingClientRect().top)} px de alto ${vh}]`),
    smallControls: small.slice(0, 25).map((el) => `${name(el)} [${box(el)}]`), smallControlsCount: small.length,
    zoomFields: fields.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => `${name(el)} [${getComputedStyle(el).fontSize}]`),
    cutOff: cut.slice(0, 12).map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} "${name(el)}" [${box(el)} @${Math.round(el.getBoundingClientRect().left)}]`), cutOffCount: cut.length,
    tinyText: [...new Set(tiny.map((el) => `${name(el)} [${getComputedStyle(el).fontSize}]`))].slice(0, 15), tinyTextCount: tiny.length,
    controlNames: controls.slice(0, 60).map((el) => `${el.tagName.toLowerCase()}:${name(el)} [${box(el)}]`),
  };
});

async function shot(id, note = '') {
  await sleep(500);
  fs.writeFileSync(path.join(OUT, `${id}.png`), Buffer.from(await browser.takeScreenshot(), 'base64'));
  const entry = { id, note, url: await browser.getUrl(), ...(await measure()) };
  results.push(entry);
  if (entry.unreachable.length) console.log(`${id}: INALCANZABLE ${entry.unreachable.join(' | ')}`);
  console.log(`${id}: desborde=${entry.pageScrollsSideways} pequeños=${entry.smallControlsCount}/${entry.controls} zoom=${entry.zoomFields.length} cortados=${entry.cutOffCount} texto<11px=${entry.tinyTextCount}`);
}

// Un dedo que arrastra la pantalla hacia arriba, como quien quiere ver lo de abajo.
async function swipeUp() {
  const x = Math.round(width / 2);
  await browser.performActions([{ type: 'pointer', id: 'dedo', parameters: { pointerType: 'touch' }, actions: [
    { type: 'pointerMove', x, y: Math.round(height * 0.8) }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 80 },
    { type: 'pointerMove', x, y: Math.round(height * 0.2), duration: 400 }, { type: 'pointerUp', button: 0 }] }]);
  await browser.releaseActions();
  await sleep(700);
}

// Captura la pantalla y, si su capa superior se desplaza, hasta tres tramos más.
async function shotScroll(id) {
  await shot(`${id}-1`);
  for (let n = 2; n <= 4; n++) {
    const moved = await ex((viewportHeight) => {
      // El primer contenedor desplazable que hay bajo el centro de la pantalla, empezando por lo que está encima.
      const scrolls = (el) => el.scrollHeight > el.clientHeight + 24 && /auto|scroll/.test(getComputedStyle(el).overflowY);
      let top = null;
      for (const share of [0.5, 0.8, 0.2]) {
        for (let el = document.elementFromPoint(window.innerWidth * share, viewportHeight / 2); el && !top; el = el.parentElement) if (scrolls(el)) top = el;
      }
      if (!top || top.matches('[data-library-scroll="true"]')) return false;
      const before = top.scrollTop;
      top.scrollTop = before + Math.round(viewportHeight * 0.8);
      return top.scrollTop > before + 4;
    }, height);
    if (!moved) break;
    await shot(`${id}-${n}`);
  }
}

async function step(id, fn) {
  if (only && !only.has(id)) return;
  try { await fn(); }
  catch (error) {
    results.push({ id, error: String(error.message).slice(0, 300) });
    console.log(`${id}: ERROR ${String(error.message).slice(0, 200)}`);
    try { fs.writeFileSync(path.join(OUT, `${id}-error.png`), Buffer.from(await browser.takeScreenshot(), 'base64')); } catch { /* sin captura */ }
  }
}

// «Add beat» vive en el menú de la cuenta de la Gallery (y en el «+» de la playbar cuando suena un beat).
const addBeat = async () => { await tap('button[aria-label="Account"]'); await tapText(/^Add beat$/); };
const galleryReady = () => waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería con beats', 90_000);
async function signIn() {
  await browser.url(`${values.app}/gallery`);
  await waitFor(async () => (await exists(ENTRY)) || (await exists('[data-library-scroll="true"]')), 'inicio de sesión o galería', 90_000);
  if (await exists(ENTRY)) await logIn(browser, values.correo, values.clave);
  await galleryReady();
}

try {
  await step('landing', async () => {
    await browser.url(`${values.app}/`);
    await waitFor(() => exists('[data-public-page-ready="true"]'), 'la landing', 90_000);
    await shot('landing-1-inicio');
    const pageHeight = await ex(() => { const s = document.scrollingElement; const inner = [...document.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(el).overflowY)); return { doc: s.scrollHeight, inner: inner ? inner.scrollHeight : 0 }; });
    const scroll = (y) => ex((top) => { const inner = [...document.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(el).overflowY)); (inner || document.scrollingElement).scrollTop = top; }, y);
    const total = Math.max(pageHeight.doc, pageHeight.inner);
    let n = 2;
    for (let y = height; y < total && n <= 7; y += height, n++) { await scroll(y); await shot(`landing-${n}`); }
  });
  await step('legal', async () => {
    await browser.url(`${values.app}/privacy`);
    await waitFor(() => exists('h1'), 'la página legal');
    await shot('legal-privacidad');
  });
  await step('registro', async () => {
    await browser.url(`${values.app}/signup`);
    await waitFor(() => exists('.bg-auth-shell:not([aria-busy="true"])'), 'el registro', 90_000);
    await shot('registro');
    await swipeUp();
    await shot('registro-tras-deslizar', 'después de deslizar el dedo hacia arriba');
    await browser.url(`${values.app}/gallery`);
    await waitFor(() => exists(ENTRY), 'el inicio de sesión', 90_000);
    await shot('entrada');
    await showLoginEmail(browser);
    await browser.$('#auth-login-identifier').click();
    await shot('entrada-campo-activo', 'campo con foco (sin teclado real)');
  });
  await step('galeria', async () => {
    await signIn();
    await sleep(1500);
    await shot('galeria-1');
    await ex(() => { const el = document.querySelector('[data-library-scroll="true"]'); el.scrollTop = 600; });
    await shot('galeria-2-desplazada');
    await ex(() => { const el = document.querySelector('[data-library-scroll="true"]'); el.scrollTop = 0; });
  });
  await step('barra', async () => {
    await signIn();
    await tap('button[aria-label="Search beats"]');
    await sleep(1200);
    await shot('barra-buscar');
    await browser.keys('Escape');
    await browser.url(`${values.app}/gallery`); await galleryReady();
    await tap('button[aria-label="Sort beats"]');
    await shot('barra-ordenar');
    await browser.url(`${values.app}/gallery`); await galleryReady();
    await tapText(/^Select$/);
    await sleep(400);
    await ex(() => { document.querySelector('[data-card]')?.click(); });
    await shot('barra-seleccion');
    await browser.url(`${values.app}/gallery`); await galleryReady();
    await tap('button[aria-label="Account"]');
    await shot('barra-perfil');
  });
  await step('tarjeta', async () => {
    await signIn();
    await tap('button[aria-label^="More options for"]');
    await shot('tarjeta-menu');
    await browser.url(`${values.app}/gallery`); await galleryReady();
    await tap('[aria-label^="Play "]');
    await sleep(1500);
    await shot('tarjeta-reproduciendo');
  });
  await step('alta', async () => {
    await signIn();
    await addBeat();
    await shot('alta-beat');
  });
  await step('tarjeta-derecha', async () => {
    await signIn();
    await ex(() => { document.querySelectorAll('button[aria-label^="More options for"]')[1]?.click(); });
    await shot('tarjeta-menu-derecha');
  });
  await step('detalle', async () => {
    await signIn();
    await tap('button[aria-label^="More options for"]');
    await tapText(/^View detail$/);
    await shotScroll('detalle');
    await browser.url(`${values.app}/gallery`); await galleryReady();
    await tap('button[aria-label^="More options for"]');
    await tapText(/^Edit metadata$/);
    await shotScroll('editar');
  });
  await step('seleccion', async () => {
    await signIn();
    await tapText(/^Select$/);
    await sleep(600);
    const point = await ex(() => { const r = document.querySelector('[data-card]').getBoundingClientRect(); return { x: Math.round(r.left + 16), y: Math.round(r.top + 16) }; });
    await browser.performActions([{ type: 'pointer', id: 'dedo', parameters: { pointerType: 'touch' }, actions: [
      { type: 'pointerMove', x: point.x, y: point.y }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 60 }, { type: 'pointerUp', button: 0 }] }]);
    await browser.releaseActions();
    await shot('seleccion-una');
  });
  await step('ajustes', async () => {
    await signIn();
    await tap('button[aria-label="Account"]');
    await tapText(/^Settings$/);
    await shotScroll('ajustes-cuenta');
    for (const [id, label] of [['preferencias', /^Preferences$/], ['papelera', /^Trash$/]]) { await tapText(label); await sleep(700); await shotScroll(`ajustes-${id}`); }
  });
  await step('planes', async () => {
    await signIn();
    await tap('button[aria-label="Account"]');
    await tapText(/^Upgrade$/);
    await sleep(800);
    await shotScroll('planes');
  });
  await step('etiquetas', async () => {
    await signIn();
    await ex(() => { const scroller = document.querySelector('.bgs-tags'); if (scroller) scroller.scrollLeft = scroller.scrollWidth; });
    await shot('etiquetas-final');
    await tapText(/^boombap/);
    await sleep(900);
    await shot('etiquetas-filtro');
  });
  await step('importar', async () => {
    await signIn();
    // Un WAV de un segundo en silencio: basta para llegar a la revisión de la importación.
    const rate = 8000; const wav = Buffer.alloc(44 + rate * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + rate * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(rate * 2, 40);
    const file = path.join(OUT, 'beat de telefono.wav'); fs.writeFileSync(file, wav);
    await addBeat();
    await sleep(500);
    await tapText(/^Choose MP3 or WAV$/);
    await waitFor(() => exists('input[type="file"]'), 'el selector de archivo');
    await ex(() => { document.querySelector('input[type="file"]').style.display = 'block'; });
    await browser.$('input[type="file"]').addValue(file);
    await sleep(3000);
    await shotScroll('importar-revision');
  });
  await step('cuenta-nueva', async () => {
    await browser.deleteCookies();
    await ex(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* sin almacenamiento */ } });
    await browser.url(`${values.app}/signup`);
    const stamp = Date.now().toString(36);
    await register(browser, { username: `movil${stamp}`, email: `movil-${stamp}@prueba.local`, password: 'Movil-prueba-2026!' });
    await sleep(2500);
    await shot('cuenta-codigo');
    const aux = values.app.replace(/:(\d+)$/, (_, port) => `:${Number(port) + 2}`);
    const inbox = await (await fetch(`${aux}/correo`)).text();
    const code = [...inbox.matchAll(/\b(\d{3})-?(\d{3})\b/g)].map((m) => m[1] + m[2])[0]; // la bandeja enseña primero el más nuevo
    if (!code) throw new Error('no llegó el código al correo falso');
    await confirmSignupCode(browser, code);
    await waitFor(() => exists('[data-library-scroll="true"], [data-library-composition]'), 'la galería nueva', 90_000);
    await sleep(2500);
    await shot('cuenta-galeria-vacia');
  });
  fs.writeFileSync(path.join(OUT, 'resultado.json'), JSON.stringify({ emulado: `${width}x${height} táctil, Chrome ${browser.capabilities?.browserVersion ?? '?'}`, results }, null, 2));
} finally {
  await browser.deleteSession().catch(() => {});
}
