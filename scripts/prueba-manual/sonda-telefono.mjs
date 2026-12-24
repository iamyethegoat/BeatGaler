// Teléfono: capturas de la presentación de teléfono (390×844) sobre los fixtures tests/visual/folders.html (la Gallery real con
// dobles) y tests/visual/phonePlayer.html (el reproductor solo); con --desktop, una sola captura de la Gallery a 1440×900 para
// comparar con main. Todo local y con dobles.
// Uso: node scripts/prueba-manual/sonda-telefono.mjs <carpeta de salida> <carpeta temporal> [--desktop] [--root <otro checkout>]
import path from 'node:path';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { fileURLToPath } from 'node:url';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const DESKTOP = args.includes('--desktop');
const ROOT = args.includes('--root') ? path.resolve(args[args.indexOf('--root') + 1]) : HERE;
const OUT = path.resolve(args[0]);
const TMP = path.resolve(args[1]);
const PORT = DESKTOP ? 4395 : 4394;
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(TMP, '_noenv'), clearScreen: false, logLevel: 'warn',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: PORT, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();
const [width, height] = DESKTOP ? [1440, 900] : [390, 844];
const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
  'goog:chromeOptions': {
    binary: chromeBinary,
    ...(DESKTOP ? {} : { mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, touch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } }),
    args: ['--headless=new', `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${path.join(TMP, DESKTOP ? '_profile-desktop' : '_profile')}`] },
  'wdio:chromedriverOptions': { binary: chromedriver } } });
const page = (name) => `http://127.0.0.1:${PORT}/tests/visual/${name}.html`;
const shot = async (name) => { await sleep(900); await browser.saveScreenshot(path.join(OUT, `${name}.png`)); console.log(name); };
const say = async (label, read) => console.log(label, JSON.stringify(await browser.execute(read)));
/** Un toque (click) sobre lo primero que casa: un selector, o `texto` dentro de él. */
const tap = (selector, text) => browser.execute((selector, text) => {
  const node = [...document.querySelectorAll(selector)].find((item) => !text || item.textContent.trim().startsWith(text));
  if (!node) throw new Error(`sonda: no está ${selector} ${text ?? ''}`);
  node.click();
}, selector, text);
/** Un paso de un dedo: baja en el centro de `selector` (y se recuerda dónde), se mueve o se levanta a `dx, dy` de allí. */
const finger = (type, selector, dx = 0, dy = 0) => browser.execute((type, selector, dx, dy) => {
  const node = selector && document.querySelector(selector);
  if (node) { const box = node.getBoundingClientRect(); window.__finger = { x: box.left + box.width / 2, y: box.top + box.height / 2 }; }
  const { x, y } = window.__finger;
  (node || window).dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: x + dx, clientY: y + dy }));
}, type, selector ?? null, dx, dy);
const escape = () => browser.execute(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
try {
  await browser.url(page('folders'));
  await sleep(9000);
  if (DESKTOP) { await shot('desktop-galeria'); }
  else {
    await say('teléfono', () => [innerWidth, innerHeight, document.documentElement.hasAttribute('data-phone')]);
    await shot('01-galeria');
    const CARD = `[data-beat-card-id="${await browser.execute(() => document.querySelectorAll('[data-beat-card-id]')[2].dataset.beatCardId)}"]`;
    await browser.execute(() => { document.querySelector('[data-library-scroll]').scrollTop = 700; });
    await shot('02-bajando');
    await browser.execute(() => { document.querySelector('[data-library-scroll]').scrollTop = 0; });
    await tap('button[aria-label="Sort beats"]');
    await shot('02b-ordenar');
    await tap('[role="menuitem"], [role="menuitemradio"]', 'Name');
    await shot('02c-ordenado-por-nombre');
    await tap('button[aria-label="Sort beats"]');
    await tap('button[aria-label="Search beats"]');
    await shot('03-buscar');
    await tap('button[aria-label="Back"]');
    await sleep(600);

    // Mantener un beat: su menú; mover el dedo: la bandeja de carpetas; el gesto se cancela y el beat vuelve.
    await finger('pointerdown', `${CARD} .bg-card-cover`);
    await sleep(700);
    await shot('04-mantener');
    await finger('pointermove', null, 30, -60);
    await finger('pointermove', null, 60, -160);
    await shot('05-bandeja');
    await finger('pointercancel', null, 60, -160);
    await sleep(700);

    // Seleccionar: la barra de selección sola abajo.
    await tap(`${CARD} .bg-card-more`);
    await sleep(500);
    await tap('[role="menuitem"]', 'Select');
    await shot('06-seleccion');
    await tap('.bgs-header button', 'Done');
    await sleep(500);

    await shot('07-mas-solo');
    await tap('.bgs-add');
    await shot('08-subir');
    await escape();
    await sleep(700);

    await tap(`${CARD} .bg-card-more`);
    await sleep(500);
    await tap('[role="menuitem"]', 'Edit');
    await sleep(1500);
    await shot('09-editar');
    await escape();
    await sleep(700);

    await tap('button[aria-label="Account"]');
    await shot('10-perfil');
    await tap('.bgst-phone .bg-row', 'Account');
    await shot('11-perfil-cuenta');
    await say('«Log out» en Account', () => [...document.querySelectorAll('.bg-push-page .bg-push-page button')].filter((item) => item.textContent.includes('Log out')).length);
    await escape();
    await sleep(700);
    await say('páginas tras un Escape (1)', () => document.querySelectorAll('.bg-push-page:not([data-leaving])').length);
    await escape();
    await sleep(700);
    await say('páginas tras otro Escape (0)', () => document.querySelectorAll('.bg-push-page:not([data-leaving])').length);

    // El fixture no reproduce: tocar una portada deja el aviso flotante, arriba.
    await tap(`${CARD} .bg-card-cover`);
    await sleep(1500);
    await shot('12-aviso');

    // Los planes de un beta tester: durante la beta y en los días de su descuento.
    for (const [name, day] of [['18-planes-beta', '2027-03-20'], ['19-planes-descuento', '2027-04-05']]) {
      await browser.url(`${page('folders')}?looks=1&day=${day}`);
      await (await browser.$('.bgl-near-limit button')).waitForExist({ timeout: 30_000 });
      await sleep(600);
      await shot(`${name}-aviso`);
      await tap('.bgl-near-limit button', 'See plans');
      await shot(name);
      await browser.execute(() => { const page = [...document.querySelectorAll('.bg-push-page')].at(-1); page.scrollTop = page.scrollHeight; });
      await shot(`${name}-abajo`);
    }

    await browser.url(page('phonePlayer'));
    await sleep(4000);
    await shot('13-reproductor-pequeno');
    // Deslizar el título: pasa por debajo de la portada (su pista lo corta) y, al soltar, sale mientras entra el siguiente.
    await finger('pointerdown', '.bgp-mini');
    await finger('pointermove', null, -20, 0);
    await finger('pointermove', null, -50, 0);
    await shot('13a-reproductor-deslizando');
    await finger('pointermove', null, -110, 0);
    await say('el título no se dibuja sobre la portada ni el botón (true)', () => {
      const mini = document.querySelector('.bgp-mini'), track = mini.querySelector('[data-track]').getBoundingClientRect();
      return getComputedStyle(mini.querySelector('[data-track]')).overflow === 'hidden' && track.left >= mini.firstElementChild.getBoundingClientRect().right && track.right <= mini.lastElementChild.getBoundingClientRect().left;
    });
    await finger('pointerup', null, -110, 0);
    await sleep(140);
    await browser.saveScreenshot(path.join(OUT, '13b-reproductor-pasando.png'));
    await say('a media animación: sale uno y entra el otro', () => [...document.querySelectorAll('.bgp-mini [data-slide]')].map((node) => `${node.hasAttribute('data-leaving') ? 'sale' : 'entra'}: ${node.textContent}`));
    await sleep(900);
    await say('tras deslizar queda solo el siguiente', () => [...document.querySelectorAll('.bgp-mini [data-slide]')].map((node) => node.textContent));
    // Seleccionando, la barra de selección va delante del reproductor en la página: la cápsula se retira.
    await browser.execute(() => { const dock = document.createElement('div'); dock.className = 'bgs-dock'; dock.dataset.sonda = ''; document.querySelector('.bgp-dock').before(dock); });
    await shot('14-capsula-con-seleccion');
    await say('cápsula fuera de la pantalla (true)', () => document.querySelector('.bgp-dock').getBoundingClientRect().top >= innerHeight);
    await browser.execute(() => document.querySelector('[data-sonda]').remove());
    await sleep(700);
    await finger('pointerdown', '.bgp-mini');
    await finger('pointerup', null);
    await sleep(600);
    await shot('15-reproductor-grande');
    await tap('button[aria-label="More"]');
    await shot('16-reproductor-menu');
    await escape();
    await sleep(700);
    await say('Escape cierra solo el menú (grande sigue: true)', () => Boolean(document.querySelector('.bgp-sheet')));
    // Tirar de la portada: a medias la hoja baja con el dedo; soltada lejos, se cierra.
    await finger('pointerdown', '.bgp-cover');
    await finger('pointermove', null, 4, 60);
    await finger('pointermove', null, 6, 260);
    await shot('17-reproductor-tirando');
    await finger('pointerup', null, 6, 260);
    await sleep(900);
    await say('tirar de la portada cierra (grande sigue: false)', () => Boolean(document.querySelector('.bg-scrim:not([data-leaving]) .bgp-sheet')));
  }
  const logs = (await browser.getLogs('browser')).filter((l) => l.level === 'SEVERE').map((l) => l.message.slice(0, 300));
  console.log(logs.slice(0, 8));
} finally { await browser.deleteSession().catch(() => {}); await server.close(); }
process.exit(0);
