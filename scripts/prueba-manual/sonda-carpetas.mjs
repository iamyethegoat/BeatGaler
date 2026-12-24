// Ola 4 · W2/W5: capturas de la Gallery con carpetas, de «My profile», de una pieza recién desbloqueada y de un beat arrastrado sobre otro,
// en computadora (1440×1000) y, lo que cambia ahí, en teléfono (390×844), sobre el fixture tests/visual/folders.html.
// Todo local y con dobles: ningún Cloud, ninguna cuenta y ningún proveedor de almacenamiento.
// Uso: node scripts/prueba-manual/sonda-carpetas.mjs <carpeta de salida fuera del repo> [nombres,separados,por,comas]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { fileURLToPath } from 'node:url';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!process.argv[2]) { console.error('Falta la carpeta de salida.'); process.exit(2); }
const OUT = path.resolve(process.argv[2]);
if (OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: la salida debe quedar fuera del repositorio.'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sonda-carpetas-'));
const only = process.argv[3]?.split(',');
const PORT = 4391;
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(TMP, '_noenv'), clearScreen: false, logLevel: 'warn',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: PORT, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();

/** Un beat levantado (con el ratón, o manteniendo el dedo) y llevado sobre otro; `drop`: además se suelta. */
const dragOnto = (drop, pointerType = 'mouse', cards = [1, 4]) => async (browser) => {
  const at = (n) => browser.execute((n) => { const box = document.querySelectorAll('[data-beat-card-id] .bg-card-cover')[n].getBoundingClientRect(); return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; }, n);
  const from = await at(cards[0]), to = await at(cards[1]);
  const mouse = browser.action('pointer', { parameters: { pointerType } }).move(from).down().pause(pointerType === 'touch' ? 600 : 0).move({ x: from.x + 30, y: from.y, duration: 80 }).move({ ...to, duration: 400 }).pause(400);
  await (drop ? mouse.up().perform() : mouse.perform(true));
  await sleep(drop ? 1500 : 300);
};
const PIECES = ['hat-beta', 'hat-christmas', 'hat-horns', 'hat-spikes', 'hat-dreads-brown', 'top-dragon-green', 'head-clock', 'head-mask', 'ears-light,ears-dark', 'sticker-zzz'];
const pieces = (phone) => PIECES.map((id) => [`${phone ? 'telefono-' : ''}pieza-${id.replace(',', '-y-')}`, `?looks=1&unlock=${id}`]);
const SHOTS = {
  computadora: [['w2-gallery-folders', ''], ['w2-folder-head', '?open=folder'], ['w2-add-to-folder', '?open=add'], ['w2-make-public-folder', '?open=public'], ['w5-my-profile', '?open=profile&looks=1'], ['w5-settings-row', '?open=profile&row=1&looks=1'],
    ['beat-sobre-beat', '', dragOnto(false)], ['beat-sobre-beat-soltado', '', dragOnto(true)], ...pieces(false)],
  telefono: [['telefono-beat-sobre-beat', '', dragOnto(false, 'touch', [0, 1])], ['telefono-beat-sobre-beat-soltado', '', dragOnto(true, 'touch', [0, 1])], ...pieces(true)],
};
try {
  for (const [device, shots] of Object.entries(SHOTS)) {
    const wanted = shots.filter(([name]) => !only || only.includes(name));
    if (!wanted.length) continue;
    const phone = device === 'telefono';
    const [width, height] = phone ? [390, 844] : [1440, 1000];
    const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
      'goog:chromeOptions': { binary: chromeBinary, ...(phone ? { mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, touch: true } } } : {}),
        args: ['--headless=new', `--window-size=${width},${height}`, '--force-device-scale-factor=1', '--no-first-run', '--mute-audio', `--user-data-dir=${path.join(TMP, device)}`] },
      'wdio:chromedriverOptions': { binary: chromedriver } } });
    try {
      if (!phone) {
        await browser.setWindowSize(width, height);
        const [w, h] = await browser.execute(() => [window.innerWidth, window.innerHeight]);
        await browser.setWindowSize(2 * width - w, 2 * height - h);
      }
      for (const [name, query, act] of wanted) {
        await browser.url(`http://127.0.0.1:${PORT}/tests/visual/folders.html${query}`);
        await browser.$('[data-gallery-revealed] [data-beat-card-id]').waitForExist({ timeout: 60_000 });
        await sleep(2500);
        await act?.(browser);
        await browser.saveScreenshot(path.join(OUT, `${name}.png`));
        if (act) await browser.releaseActions();
        const logs = (await browser.getLogs('browser')).filter((l) => l.level === 'SEVERE').map((l) => l.message.slice(0, 300));
        console.log(name, logs.slice(0, 5));
      }
    } finally { await browser.deleteSession().catch(() => {}); }
  }
} finally { await server.close(); }
process.exit(0);
