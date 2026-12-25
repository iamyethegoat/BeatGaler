#!/usr/bin/env node
// La Web ya construida (`dist`) abre en Chrome: el recorrido completo usa el servidor de desarrollo, y un fallo que solo
// aparece al empaquetar no lo vería. Hace falta `npm run build:web` antes.
//
//   node scripts/web-construida.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { remote } from 'webdriverio';
import { localChromeOptions } from './prueba-manual/navegador.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromedriver, chromeBinary } = localChromeOptions();
const server = await preview({ root, logLevel: 'warn', preview: { host: '127.0.0.1', port: 4173, strictPort: true, open: false } });
let browser;
try {
  browser = await remote({ logLevel: 'error', capabilities: {
    browserName: 'chrome', 'wdio:chromedriverOptions': { binary: chromedriver },
    'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,800'] },
  } });
  await browser.url('http://127.0.0.1:4173/');
  await browser.$('#root > *').waitForExist({ timeout: 15_000, timeoutMsg: 'la Web construida no pintó nada en #root' });
  assert.equal(await browser.getTitle(), 'BeatGaler — Your beats, organized');
  // getHTML carga cheerio, que package.json lleva con dependencias corregidas (overrides): así se ve que siguen encajando.
  assert.match(await browser.$('#root').getHTML(), /<button|<a /, 'la Landing debe traer algo que pulsar');
  console.log('web construida: abre en Chrome');
} finally {
  await browser?.deleteSession().catch(() => {});
  await server.close();
}
