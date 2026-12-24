// Ola 4 · W2/W5: capturas 1440×1000 de la Gallery con carpetas y de «My profile» sobre el fixture tests/visual/folders.html.
// Todo local y con dobles: ningún Cloud, ninguna cuenta y ningún proveedor de almacenamiento.
// Uso: node scripts/prueba-manual/sonda-carpetas.mjs <carpeta de salida fuera del repo> [nombres,separados,por,comas]
import path from 'node:path';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { fileURLToPath } from 'node:url';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!process.argv[2]) { console.error('Falta la carpeta de salida.'); process.exit(2); }
const OUT = path.resolve(process.argv[2]);
if (OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: la salida debe quedar fuera del repositorio.'); process.exit(2); }
const only = process.argv[3]?.split(',');
const server = await createServer({ root: ROOT, mode: 'web', envDir: path.join(OUT, '_noenv'), clearScreen: false, logLevel: 'warn',
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } }, server: { host: '127.0.0.1', port: 4391, strictPort: true, open: false } });
await server.listen();
const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' },
  'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--window-size=1440,1000', '--force-device-scale-factor=1', '--no-first-run', '--mute-audio', `--user-data-dir=${path.join(OUT, '_profile')}`] },
  'wdio:chromedriverOptions': { binary: chromedriver } } });
try {
  await browser.setWindowSize(1440, 1000);
  const [w, h] = await browser.execute(() => [window.innerWidth, window.innerHeight]);
  await browser.setWindowSize(1440 + 1440 - w, 1000 + 1000 - h);
  const shots = [['w2-gallery-folders', ''], ['w2-folder-head', '?open=folder'], ['w2-add-to-folder', '?open=add'], ['w2-make-public-folder', '?open=public'], ['w5-my-profile', '?open=profile&looks=1'], ['w5-settings-row', '?open=profile&row=1&looks=1']];
  for (const [name, query] of shots) {
    if (only && !only.includes(name)) continue;
    await browser.url(`http://127.0.0.1:4391/tests/visual/folders.html${query}`);
    await sleep(name === 'w2-gallery-folders' ? 9000 : 7000);
    const size = await browser.execute(() => [window.innerWidth, window.innerHeight]);
    await browser.saveScreenshot(path.join(OUT, `${name}.png`));
    const logs = (await browser.getLogs('browser')).filter((l) => l.level === 'SEVERE').map((l) => l.message.slice(0, 300));
    console.log(name, size, logs.slice(0, 5));
  }
} finally { await browser.deleteSession().catch(() => {}); await server.close(); }
process.exit(0);
