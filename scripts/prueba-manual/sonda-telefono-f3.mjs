// Teléfono F3: capturas 390×844 del reproductor sobre el fixture tests/visual/phonePlayer.html y del «+» suelto sobre folders.html
// (todo local y con dobles). Uso: node scripts/prueba-manual/sonda-telefono-f3.mjs <carpeta de salida> <carpeta temporal>, ambas fuera del repo.
import path from 'node:path';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { fileURLToPath } from 'node:url';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.resolve(process.argv[2]);
const TMP = path.resolve(process.argv[3]);
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(TMP, '_noenv'), clearScreen: false, logLevel: 'warn',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: 4393, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
  'goog:chromeOptions': { binary: chromeBinary, mobileEmulation: { deviceMetrics: { width: 390, height: 844, pixelRatio: 2, touch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
    args: ['--headless=new', '--window-size=390,844', '--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${path.join(TMP, '_profile')}`] },
  'wdio:chromedriverOptions': { binary: chromedriver } } });
const shot = async (name) => { await browser.saveScreenshot(path.join(OUT, `${name}.png`)); console.log(name, await browser.execute(() => [innerWidth, innerHeight, document.documentElement.hasAttribute('data-phone')])); };
const touch = (selector, moves = []) => browser.execute(async (selector, moves) => {
  const node = document.querySelector(selector); const box = node.getBoundingClientRect(); const x = box.left + box.width / 2, y = box.top + box.height / 2;
  const send = (type, target, dx, dy) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', clientX: x + dx, clientY: y + dy }));
  send('pointerdown', node, 0, 0);
  for (const [dx, dy] of moves) { await new Promise((r) => setTimeout(r, 30)); send('pointermove', window, dx, dy); }
  if (!moves.hold) { const [dx, dy] = moves.at(-1) ?? [0, 0]; await new Promise((r) => setTimeout(r, 30)); send('pointerup', window, dx, dy); }
}, selector, moves);
try {
  await browser.url('http://127.0.0.1:4393/tests/visual/folders.html');
  await sleep(9000);
  await shot('01-sin-sonar');
  await browser.url('http://127.0.0.1:4393/tests/visual/phonePlayer.html');
  await sleep(4000);
  await shot('02-mini');
  await touch('.bgp-mini', [[-40, 0], [-90, 0]]);
  await sleep(900);
  await shot('03-mini-siguiente');
  await touch('.bgp-mini');
  await sleep(1200);
  await shot('04-grande');
  await browser.execute(() => document.querySelector('.bgp-sheet button[aria-label="Pause"], .bgp-sheet button[aria-label="Play"]').click());
  await sleep(900);
  await shot('05-grande-pausa');
  await browser.execute(() => document.querySelector('button[aria-label="More"]').click());
  await sleep(900);
  await shot('06-menu');
  await browser.execute(() => document.querySelector('.bg-scrim:last-of-type').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await sleep(900);
  await browser.execute(() => document.querySelector('button[aria-label="Queue"]').click());
  await sleep(900);
  await shot('07-cola');
  await browser.execute(() => document.querySelector('.bg-scrim:last-of-type').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await sleep(900);
  await browser.execute(() => { document.documentElement.dataset.theme = 'light'; });
  await sleep(600);
  await shot('08-grande-claro');
  const logs = (await browser.getLogs('browser')).filter((l) => l.level === 'SEVERE').map((l) => l.message.slice(0, 300));
  console.log(logs.slice(0, 8));
} finally { await browser.deleteSession().catch(() => {}); await server.close(); }
process.exit(0);
