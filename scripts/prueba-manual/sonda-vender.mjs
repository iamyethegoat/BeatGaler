// Tienda, lado del productor: capturas de Settings → Selling, «For sale» en Edit, «Sell» sobre una selección, las ventas y el aviso del
// Inbox y borrar la cuenta, en computadora (1440×900) y teléfono (390×844 y 320×640), oscuro y claro, sobre tests/visual/folders.html con `looks=1&store=…`
// (la Gallery real con dobles; ni Stripe ni Galer Cloud). Todo local.
// Uso: node scripts/prueba-manual/sonda-vender.mjs <carpeta de salida fuera del repo> <carpeta temporal> [pc|tel|mini|licencias-pc|licencias-tel|licencias-mini|…-claro|paypal-tel|paypal-pc]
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
const PORT = 4397;
const page = (store, more = '') => `http://127.0.0.1:${PORT}/tests/visual/folders.html?looks=1&store=${store}${more}`;
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(TMP, '_noenv'), cacheDir: path.join(TMP, '_vite'), clearScreen: false, logLevel: 'silent',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: PORT, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();

async function session(name, [width, height], phone, run) {
  const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
    'goog:chromeOptions': {
      binary: chromeBinary,
      ...(phone ? { mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, touch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } } : {}),
      args: ['--headless=new', `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--no-first-run', '--mute-audio', '--lang=en-US', `--user-data-dir=${path.join(TMP, `_profile-${name}`)}`] },
    'wdio:chromedriverOptions': { binary: chromedriver } } });
  const present = (selector, text) => browser.execute((selector, text) => [...document.querySelectorAll(selector)].some((item) => !text || item.textContent.trim().startsWith(text)), selector, text);
  const tools = {
    browser,
    open: async (url) => { await browser.url(url); for (let i = 0; i < 120 && !(await present('[data-gallery-revealed="true"] [data-beat-card-id]')); i++) await sleep(500); await sleep(1500); },
    shot: async (label) => {
      await sleep(900);
      await browser.saveScreenshot(path.join(OUT, `${name}-${label}.png`));
      // Lo que se sale de su caja dentro de lo que añade la tienda (texto cortado o desbordado).
      const out = await browser.execute(() => [...document.querySelectorAll('.bgsl-window *, .bgsl-row *, .bgsl-setup *, .bgsl-licenses *, .bgsl-pay *, .bgs-dock')].filter((node) => node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0)
        .map((node) => `${node.className || node.tagName}:${node.scrollWidth}>${node.clientWidth}`).slice(0, 6));
      console.log(`${name}-${label}`, out.length ? `desborda ${JSON.stringify(out)}` : '');
    },
    /** Un clic sobre lo primero que casa: un selector, o `texto` dentro de él. Espera a que esté. */
    tap: async (selector, text) => {
      for (let i = 0; i < 20 && !(await present(selector, text)); i++) await sleep(250);
      await browser.execute((selector, text) => {
        const node = [...document.querySelectorAll(selector)].find((item) => !text || item.textContent.trim().startsWith(text));
        if (!node) throw new Error(`sonda: no está ${selector} ${text ?? ''}`);
        node.click();
      }, selector, text);
      await sleep(500);
    },
    type: (selector, value) => browser.execute((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, selector, value),
    bottom: () => browser.execute(() => { for (const node of document.querySelectorAll('.bgst-body, .bg-object, .bg-push-page')) node.scrollTop = 1e5; }),
    theme: (value) => browser.execute((value) => { localStorage.setItem('beatgaler:web-theme:v1', value); }, value),
    settings: async (place = 'Selling') => {
      await tools.tap('button[aria-label="Account"]');
      if (!phone) await tools.tap('[role="menuitem"]', 'Settings');
      await tools.tap(phone ? '.bgst-phone .bg-row' : '.bgst nav button', place);
    },
    edit: async (id) => { await tools.tap(`[data-beat-card-id="${id}"] .bg-card-title`); await sleep(1200); },
    select: async (ids) => { if (!phone) await tools.tap('button', 'Select'); else { await tools.tap(`[data-beat-card-id="${ids[0]}"] .bg-card-more`); await tools.tap('[role="menuitem"]', 'Select'); }
      for (const id of phone ? ids.slice(1) : ids) await tools.tap(`[data-beat-card-id="${id}"] .bg-card-cover`); await sleep(1500); },
    sell: async () => { if (phone) { await tools.tap('.bgs-dock button[aria-label="More"]'); await tools.tap('[role="menuitem"]', 'Sell'); } else await tools.tap('.bgs-dock button', 'Sell'); await sleep(1200); },
  };
  try {
    if (!phone) {
      await browser.setWindowSize(width, height);
      const [w, h] = await browser.execute(() => [window.innerWidth, window.innerHeight]);
      await browser.setWindowSize(2 * width - w, 2 * height - h);
    }
    await run(tools);
    const severe = (await browser.getLogs('browser')).filter((entry) => entry.level === 'SEVERE').map((entry) => entry.message.slice(0, 300));
    console.log(name, 'errores de consola:', JSON.stringify(severe.slice(0, 5)));
  } finally { await browser.deleteSession().catch(() => {}); }
}

async function tour(t, { short = false } = {}) {
  await t.open(page('none'));
  await t.settings();
  await t.shot('01-selling-conectar');
  await t.type('.bgsl-fields input', 'Alex Rivera');
  await t.browser.execute(() => { const s = document.querySelector('.bg-country select'); s.value = 'MX'; s.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('.bgsl-accept input').click(); });
  await t.shot('02-selling-listo-para-stripe');
  await t.open(page('ONBOARDING', '&return=1'));
  await sleep(1000);
  await t.shot('03-vuelta-de-stripe');
  await t.bottom();
  await t.shot('04-tus-precios');
  await t.tap('.bgst button', 'Sales');
  await t.shot('05-sales');
  if (!short) { await t.open(page('RESTRICTED')); await t.settings(); await t.shot('06-stripe-revisando'); }
  await t.open(page('READY'));
  await t.edit('g29');
  await t.shot('07-edit-sin-vender');
  await t.tap('.bgsl-row [role="switch"]');
  await t.shot('08-edit-sell-this-beat');
  await t.tap('.bgsl-window > button', 'Put on sale');
  await t.shot('09-edit-en-venta');
  await t.open(page('READY'));
  await t.edit('g39');
  await t.tap('.bgsl-row [role="switch"]');
  await t.shot('10-privado-y-sin-wav');
  await t.open(page('READY'));
  await t.select(['g29', 'g34', 'g39', 'g28', 'g38']);
  await t.shot('11-seleccion');
  await t.sell();
  await t.shot('12-sell-5-beats');
  await t.tap('.bgsl-window > button', 'Put');
  await sleep(1500);
  await t.shot('13-varios-en-venta');
  if (!short) {
    await t.open(page('none'));
    await t.select(['g29', 'g34']);
    await t.sell();
    await t.shot('14-sell-sin-stripe');
    await t.open(page('READY'));
    if (t.phone) { await t.tap('button[aria-label="Account"]'); await t.tap('.bgst-phone .bg-row', 'Inbox'); } else { await t.tap('button[aria-label="Account"]'); await t.tap('[role="menuitem"]', 'Inbox'); }
    await sleep(1200);
    await t.shot('15-inbox-aviso-de-venta');
  }
  await t.open(page('READY'));
  await t.settings('Account');
  await t.shot('16-cuenta');
  await t.tap('[data-settings-account-data] button', 'Delete');
  await t.browser.execute(() => document.querySelector('[data-account-form="delete"]').scrollIntoView({ block: 'center' }));
  await t.shot('17-borrar-cuenta');
}
/** Las licencias según los archivos, los samples y las condiciones nuevas: `licencias-<equipo>`. */
async function licenses(t) {
  const one = async (id, label, then) => {
    await t.open(page('READY'));
    await t.edit(id);
    await t.tap('.bgsl-row [role="switch"]');
    await then?.();
    await t.shot(label);
  };
  await one('g29', '20-un-beat-con-todo');
  await one('g28', '21-un-beat-mp3-y-wav');
  await one('g39', '22-un-beat-solo-mp3');
  await one('g29', '23-con-samples', async () => { await t.tap('.bgsl-window [aria-label="Contains uncleared samples"]'); await t.bottom(); });
  await t.open(page('READY'));
  await t.select(['g29', 'g34', 'g39', 'g28', 'g38']);
  await t.sell();
  await t.shot('24-varios-mezclados');
  await t.bottom();
  await t.shot('25-varios-mezclados-abajo');
  await t.open(page('READY'));
  await t.settings();
  await t.shot('26-tus-precios');
  await t.open(page('SIGNATURE_REQUIRED'));
  await t.shot('27-aceptar-condiciones');
  await t.tap('.bg-object [aria-label="Close"]');
  await t.settings();
  await t.shot('28-aceptar-en-settings');
}
/** Un productor de un país que cobra con PayPal. */
async function paypal(t) {
  await t.open(page('none', '&paypal=1'));
  await t.settings();
  await t.browser.execute(() => { const s = document.querySelector('.bg-country select'); s.value = 'AR'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  await t.shot('30-conectar');
  await t.open(page('none', '&paypal=1&return=1'));
  await sleep(1000);
  await t.shot('33-vuelta-tarde');
  await t.open(page('READY', '&paypal=1'));
  await t.settings();
  await t.shot('31-listo');
  await t.tap('.bgst button', 'Sales');
  await t.shot('32-sales');
}
const only = process.argv[4];
const runs = {
  pc: () => session('pc', [1440, 900], false, (t) => tour(t)),
  'pc-claro': () => session('pc-claro', [1440, 900], false, async (t) => { await t.browser.url(page('READY')); await t.theme('light'); await tour(t, { short: true }); }),
  tel: () => session('tel', [390, 844], true, (t) => tour({ ...t, phone: true })),
  'tel-claro': () => session('tel-claro', [390, 844], true, async (t) => { await t.browser.url(page('READY')); await t.theme('light'); await tour({ ...t, phone: true }, { short: true }); }),
  ...Object.fromEntries([['pc', [1440, 900], false], ['tel', [390, 844], true], ['mini', [320, 640], true]].flatMap(([device, size, phone]) => ['dark', 'light'].map((theme) => {
    const name = `licencias-${device}${theme === 'light' ? '-claro' : ''}`;
    return [name, () => session(name, size, phone, async (t) => { await t.browser.url(page('READY')); await t.theme(theme); await licenses({ ...t, phone }); })];
  }))),
  'paypal-tel': () => session('paypal-tel', [390, 844], true, (t) => paypal({ ...t, phone: true })),
  'paypal-pc': () => session('paypal-pc', [1440, 900], false, paypal),
  mini: () => session('mini', [320, 640], true, (t) => tour({ ...t, phone: true }, { short: true })),
};
try { for (const [name, run] of Object.entries(runs)) if (!only || only.split(',').includes(name)) await run().catch((error) => { console.error(name, 'falló:', String(error?.message ?? error).slice(0, 300)); process.exitCode = 1; }); }
finally { await server.close(); }
