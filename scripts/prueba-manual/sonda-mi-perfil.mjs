// «My profile»: capturas de la ventana única del perfil en computadora (1440×900) y en teléfono (390×844) sobre el fixture
// tests/visual/folders.html con `looks=1` (la Gallery real con dobles: perfil, foto por piezas e invitaciones). Todo local.
// Con `publico` al final solo mira la página pública (`open=page`): propia y ajena, tres perfiles, oscuro y claro, menú de un beat.
// Con `carpeta`, solo la página de una carpeta pública, también a 320 px.
// Uso: node scripts/prueba-manual/sonda-mi-perfil.mjs <carpeta de salida fuera del repo> <carpeta temporal> [publico|carpeta]
import path from 'node:path';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { fileURLToPath } from 'node:url';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!process.argv[2] || !process.argv[3]) { console.error('Faltan la carpeta de salida y la temporal.'); process.exit(2); }
const OUT = path.resolve(process.argv[2]);
const TMP = path.resolve(process.argv[3]);
if (OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: la salida debe quedar fuera del repositorio.'); process.exit(2); }
const PORT = 4396;
const PAGE = `http://127.0.0.1:${PORT}/tests/visual/folders.html?looks=1`;
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(TMP, '_noenv'), clearScreen: false, logLevel: 'warn',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: PORT, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();

async function session(phone, run, phoneWidth = 390) {
  const [width, height] = phone ? [phoneWidth, 844] : [1440, 900];
  const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
    'goog:chromeOptions': {
      binary: chromeBinary,
      ...(phone ? { mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, touch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } } : {}),
      args: ['--headless=new', `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--no-first-run', '--mute-audio', `--user-data-dir=${path.join(TMP, phone ? '_profile-phone' : '_profile-desktop')}`] },
    'wdio:chromedriverOptions': { binary: chromedriver } } });
  const tools = {
    browser,
    shot: async (name) => { await sleep(900); await browser.saveScreenshot(path.join(OUT, `${name}.png`)); console.log(name); },
    /** Un clic sobre lo primero que casa: un selector, o `texto` dentro de él. */
    tap: (selector, text) => browser.execute((selector, text) => {
      const node = [...document.querySelectorAll(selector)].find((item) => !text || item.textContent.trim().startsWith(text));
      if (!node) throw new Error(`sonda: no está ${selector} ${text ?? ''}`);
      node.click();
    }, selector, text),
    /** Escribe en un campo controlado por React. */
    type: (selector, value) => browser.execute((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, selector, value),
    scroll: (selector, top) => browser.execute((selector, top) => { document.querySelector(selector).scrollTop = top; }, selector, top),
    say: async (label, read) => console.log(label, JSON.stringify(await browser.execute(read))),
    escape: () => browser.execute(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }),
  };
  try {
    if (!phone) {
      await browser.setWindowSize(width, height);
      const [w, h] = await browser.execute(() => [window.innerWidth, window.innerHeight]);
      await browser.setWindowSize(2 * width - w, 2 * height - h);
    }
    await browser.url(PAGE);
    await sleep(9000);
    // Chrome sin ventana niega el portapapeles: aquí copiar siempre sale bien, como en un navegador con la página delante.
    await browser.execute(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } }); });
    await run(tools);
    const severe = (await browser.getLogs('browser')).filter((entry) => entry.level === 'SEVERE').map((entry) => entry.message.slice(0, 300));
    console.log(phone ? 'teléfono' : 'computadora', 'errores de consola:', JSON.stringify(severe.slice(0, 5)));
  } finally { await browser.deleteSession().catch(() => {}); }
}
/** Lo que se sale de su caja dentro de la ventana (texto cortado o desbordado). */
const overflowing = () => [...document.querySelectorAll('.bgmp *')].filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === 'visible' && node.clientWidth > 0)
  .map((node) => `${node.className || node.tagName}:${node.scrollWidth}>${node.clientWidth}`).slice(0, 8);

const size = () => { const box = document.querySelector('.bg-object:has(> .bgmp)'); const rect = box.getBoundingClientRect(); return { ancho: Math.round(rect.width), alto: Math.round(rect.height), seDesplaza: box.scrollHeight > box.clientHeight + 1 || document.querySelector('.bgo-layer > .bg-scrim').scrollHeight > innerHeight + 1, pantalla: [innerWidth, innerHeight] }; };

/** La página pública: el perfil propio y el ajeno, el menú de un beat (clic derecho; en el teléfono, mantener pulsado) y su ventana. */
async function publicPage({ browser, shot, tap, say }, phone) {
  const pre = phone ? 'tel' : 'pc';
  const open = async (query) => { await browser.url(`${PAGE}&open=page&${query}`); await sleep(3500); };
  const first = (selector) => browser.$(`.bg-card:has(.bg-card-title) ${selector}`);
  const menu = async () => {
    const cover = await first('.bg-card-cover');
    if (!phone) await cover.click({ button: 'right' });
    else {
      const { x, y } = await browser.execute((node) => { const box = node.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }; }, cover);
      await browser.action('pointer', { parameters: { pointerType: 'touch' } }).move({ x, y }).down().pause(800).up().perform();
    }
    await sleep(500);
    await say('menú', () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent));
  };
  for (const [name, query] of [['propio', 'as=purp4821'], ['ajeno-maya', 'as=maya0713&visitor=1'], ['ajeno-kenji', 'as=kenji2208&visitor=1']]) for (const theme of ['oscuro', 'claro']) {
    await open(`${query}${theme === 'claro' ? '&theme=light' : ''}`);
    if (!phone) await (await first('.bg-card-cover')).moveTo();
    await shot(`${pre}-${name}-${theme}`);
    await say('tags del primer beat', () => { const tags = document.querySelector('.bg-card .bg-card-tags'); return tags && [...tags.children].map((node) => node.textContent || getComputedStyle(node).backgroundColor); });
    if (name === 'ajeno-kenji') continue;
    await menu();
    await shot(`${pre}-${name}-${theme}-menu`);
    await open(`${query}${theme === 'claro' ? '&theme=light' : ''}`);
    await browser.execute(() => { document.querySelector('.lab-gallery-main').scrollTop = 260; });
    await sleep(500);
    await shot(`${pre}-${name}-${theme}-bajando`);
  }
  await open('as=maya0713&visitor=1');
  await tap('.bg-card-name > button:not(.bg-card-more)');
  await shot(`${pre}-ajeno-maya-details`);
  await open('as=maya0713&visitor=1&theme=light');
  await tap('.bg-card-name > button:not(.bg-card-more)');
  await shot(`${pre}-ajeno-maya-details-claro`);
  await open('as=maya0713&visitor=1');
  await tap('.bg-pile');
  await shot(`${pre}-carpeta`);
  await open('');
  await shot(`${pre}-vacio`);
}

/** Una carpeta pública: propia y ajena, oscuro y claro, bajando y con el menú de una fila. */
async function folderPage({ browser, shot, tap, scroll, say }, pre) {
  const row = '.bg-list > [data-hold-menu]:nth-child(2)';
  for (const [name, query] of [['propia', 'as=purp4821'], ['ajena', 'as=maya0713&visitor=1']]) for (const theme of ['oscuro', 'claro']) {
    await browser.url(`${PAGE}&open=page&${query}${theme === 'claro' ? '&theme=light' : ''}`);
    await sleep(3500);
    await tap('.bg-pile');
    await sleep(1500);
    await shot(`${pre}-${name}-${theme}`);
    await say('se sale por la derecha', () => [...document.querySelectorAll('.bgp *')].filter((node) => !node.closest('.bgp-aura') && node.getBoundingClientRect().right > innerWidth + 1).map((node) => node.className || node.tagName).slice(0, 5));
    if (pre === 'pc') await browser.$(row).click({ button: 'right' });
    else {
      const { x, y } = await browser.execute((selector) => { const box = document.querySelector(selector).getBoundingClientRect(); return { x: Math.round(box.left + 90), y: Math.round(box.top + box.height / 2) }; }, row);
      await browser.action('pointer', { parameters: { pointerType: 'touch' } }).move({ x, y }).down().pause(800).up().perform();
    }
    await shot(`${pre}-${name}-${theme}-menu`);
    if (theme === 'claro') continue;
    await browser.keys('Escape');
    await sleep(500);
    await scroll('.lab-gallery-main', 260);
    await shot(`${pre}-${name}-${theme}-bajando`);
  }
}

try {
  if (process.argv[4] === 'carpeta') {
    await session(false, (tools) => folderPage(tools, 'pc'));
    await session(true, (tools) => folderPage(tools, 'tel'));
    await session(true, (tools) => folderPage(tools, 'tel320'), 320);
  } else if (process.argv[4] === 'publico') for (const phone of [false, true]) await session(phone, (tools) => publicPage(tools, phone));
  else {
  await session(false, async ({ browser, shot, tap, type, say, escape }) => {
    await tap('button[aria-label="Places"]');
    await shot('pc-01-navegacion-public-gallery');
    await escape();
    await tap('button[aria-label="Account"]');
    await shot('pc-02-menu-de-la-foto');
    await tap('[role="menuitem"]', 'Invite friends');
    await shot('pc-03-invite-friends-link-copied');
    await tap('button[aria-label="Account"]');
    await tap('[role="menuitem"]', 'My profile');
    await sleep(1200);
    await shot('pc-04-my-profile');
    await say('ventana', size);
    await say('desbordes', overflowing);
    await tap('.bgl-thumb[aria-label="Pink"]');
    await type('.bgmp input[aria-label="Name"]', 'purpbeats');
    await type('.bgmp input[aria-label="Line"]', 'Producer · Tokyo');
    await sleep(900);
    await shot('pc-05-my-profile-cambio-sin-guardar');
    await say('ventana con cambios', size);
    await say('desbordes con cambios', overflowing);
    await tap('.bgmp-foot button', 'Save');
    await sleep(900);
    await shot('pc-06-my-profile-guardado');
    await escape();
    await sleep(600);
    await tap('button[aria-label="Account"]');
    await tap('[role="menuitem"]', 'Settings');
    await sleep(900);
    await tap('.bgst button', 'Account');
    await shot('pc-07-settings-account');
    await browser.url(`${PAGE}&open=page`);
    await sleep(5000);
    await shot('pc-08-pagina-publica-con-plan');
  });
  await session(true, async ({ browser, shot, tap, type, scroll, say, escape }) => {
    await tap('button[aria-label="Sections"]');
    await shot('tel-01-menu-public-gallery');
    await escape();
    await sleep(700);
    await tap('button[aria-label="Account"]');
    await shot('tel-02-foto-perfil-con-inbox');
    await tap('.bgst-me button', 'My profile');
    await sleep(1200);
    await shot('tel-03-my-profile-arriba');
    await say('desbordes', overflowing);
    await type('.bgmp input[aria-label="Name"]', 'purpbeats');
    await type('.bgmp input[aria-label="Line"]', 'Producer · Tokyo');
    await shot('tel-04-my-profile-editando-con-asterisco');
    await say('desbordes editando', overflowing);
    for (const [name, top] of [['tel-05-my-profile-bajando', 380], ['tel-06-my-profile-invitar', 100000]]) {
      await scroll('.bg-object:has(> .bgmp)', top);
      await shot(name);
    }
    await escape();
    await sleep(700);
    if (!await browser.execute(() => Boolean(document.querySelector('.bgst-phone')))) { await tap('button[aria-label="Account"]'); await sleep(900); }
    await tap('.bgst-phone .bg-row', 'Inbox');
    await sleep(1500);
    await shot('tel-07-inbox-abierto');
    await browser.url(`${PAGE}&open=page`);
    await sleep(5000);
    await shot('tel-08-pagina-publica-con-plan');
  });
  }
} finally { await server.close(); }
