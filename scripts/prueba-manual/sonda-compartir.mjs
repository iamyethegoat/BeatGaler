// Ola 3 · W5: capturas de la página del visitante (pack y enlace de un beat) con Chrome emulando un teléfono (390×844) y en un ordenador
// (1440×1000), todo local y con dobles: ningún Cloud, ninguna cuenta y ningún proveedor de almacenamiento.
//  - La entrada real (`share.html`, `/p/<token>`, `/l/<token>`) contra un doble de `/share/v1`: el esqueleto (la respuesta no llega) y el enlace
//    que no está (404 uniforme).
//  - La página con contenido (`SharePackPage`) sobre un doble de los archivos del enlace: portadas de una carpeta (--portadas; sin ella, el fondo
//    propio de cada beat) y audio de los MP3 de ejemplo del repo (dev-beats). Estados: listo, sonando y ocupado.
// Chrome emulado NO es un teléfono: no reproduce Safari, ManagedMediaSource, el tacto, la barra del navegador ni la red móvil. Eso solo lo
// confirma un teléfono real (puerta G-SHARE).
//
// Uso: node scripts/prueba-manual/sonda-compartir.mjs --salida <carpeta fuera del repo> [--portadas <carpeta con cover-01.jpg…>] [--solo movil|escritorio]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values } = parseArgs({ options: { salida: { type: 'string' }, portadas: { type: 'string' }, solo: { type: 'string' } } });
if (!values.salida) { console.error('Falta --salida <carpeta>.'); process.exit(2); }
const OUT = path.resolve(values.salida);
if (OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: --salida debe quedar fuera del repositorio.'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });

console.log('AVISO: Chrome emulado no es un teléfono. Estas capturas enseñan tamaños y estados; el sonido en iPhone y Android lo confirma G-SHARE en teléfonos reales.');

// El mismo pack que el prototipo de Studio (Dark pack de purp, nueve beats) y el enlace de Kairo.
const DEMO = [
  ['demo-01', 'Vanta', 98, 'D minor', 1], ['demo-03', 'Kairo', 144, 'G minor', 3], ['demo-06', 'Fable', 124, 'C minor', 6],
  ['demo-07', 'Drift', 78, 'B minor', 7], ['demo-08', 'Bloom', 105, 'G major', 8], ['demo-10', 'Orbit', 126, 'F# minor', 10],
  ['demo-11', 'Haze', 84, 'A major', 11], ['demo-12', 'Pulse', 152, 'D minor', 12], ['demo-13', 'Frost', 100, 'E major', 13],
];
const coverOf = (n) => values.portadas && ['jpg', 'png', 'webp', 'avif'].map((ext) => path.join(values.portadas, `cover-${String(n).padStart(2, '0')}.${ext}`)).find((file) => fs.existsSync(file));
const MP3S = fs.readdirSync(path.join(ROOT, 'dev-beats')).map((dir) => path.join(ROOT, 'dev-beats', dir, `${dir}.mp3`)).filter((file) => fs.existsSync(file));
const beat = ([beatId, name, bpm, key, n]) => ({ beatId, name, bpm, key, color: null, color2: null, hasArtwork: !!coverOf(n),
  files: [{ slot: 'MASTER', filename: `${name}.mp3`, mime: 'audio/mpeg', plainSize: fs.statSync(MP3S[n % MP3S.length]).size }] });
const pageOf = (kind) => kind === 'pack'
  ? { kind: 'PACK', title: 'Dark pack', ownerName: 'purp', ownerId: 'sonda', expiresAt: null, beats: DEMO.map(beat) }
  : { kind: 'LINK', title: 'Kairo', ownerName: 'purp', ownerId: 'sonda', expiresAt: null, beats: [beat(DEMO[1])] };

const TOKEN_SLOW = 'SondaSlowAbCdEfGhIjKlM';
const TOKEN_GONE = 'SondaGoneAbCdEfGhIjKlM';
const hanging = new Set();
const NOT_FOUND = JSON.stringify({ error: 'Not found', code: 'NOT_FOUND', detail: {} });

function harness(state, page) {
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" /><title>BeatGaler</title>
<style>:root { color-scheme: dark; background: #0b0b0c; color: rgba(255, 255, 255, .96); } body { margin: 0; font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif; }</style>
</head><body><div id="root"></div>
<script type="application/json" id="sonda">${JSON.stringify({ state, page })}</script>
<script type="module">
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { SharePackPage } from "/src/share/SharePackPage.tsx";
import "/src/design-system/tokens.css";
import "/src/design-system/system.css";
const { state, page } = JSON.parse(document.getElementById("sonda").textContent);
const cache = new Map();
const bytes = (id) => { if (!cache.has(id)) cache.set(id, fetch("/__sonda/audio/" + id).then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b))); return cache.get(id); };
const never = new Promise(() => {});
const media = {
  async access(beatId, slot) { if (state === "busy") await never; const b = await bytes(beatId); return { beatId, slot, cacheKey: beatId, filename: beatId + ".mp3", mime: "audio/mpeg", plainSize: b.length, plainSha256: null, keyId: "sonda", key: null, parts: [] }; },
  async read(file, offset, length) { return (await bytes(file.beatId)).slice(offset, offset + length); },
  async download(file) { return new Blob([await bytes(file.beatId)], { type: "audio/mpeg" }); },
  async artworkUrl(beatId) { return page.beats.find((b) => b.beatId === beatId)?.hasArtwork ? "/__sonda/portada/" + beatId : null; },
  async artworkIdle() {},
  close() {},
};
const session = { page, report: { doorToken: "sonda" }, media, audio: new Audio(), played() {}, downloaded() {}, onBusy(listener) { if (state === "busy") listener(600000); return () => {}; } };
createRoot(document.getElementById("root")).render(createElement(SharePackPage, { session }));
</script></body></html>`;
}

/** El doble: `/share/v1` (sin Cloud), la página con contenido y sus bytes. Nada sale de esta máquina. */
const sonda = {
  name: 'sonda-compartir',
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const url = new URL(req.url, 'http://sonda');
      if (url.pathname.startsWith('/beatgaler-api/')) {
        let body = '';
        for await (const chunk of req) body += chunk;
        const token = (() => { try { return JSON.parse(body).token; } catch { return null; } })();
        if (url.pathname === '/beatgaler-api/share/v1/open' && token === TOKEN_SLOW) { hanging.add(res); return; } // la respuesta no llega
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(NOT_FOUND);
        return;
      }
      if (url.pathname === '/__sonda/compartir') {
        const kind = url.searchParams.get('kind') === 'link' ? 'link' : 'pack';
        const page = pageOf(kind);
        const html = await server.transformIndexHtml(req.url, harness(url.searchParams.get('state') ?? 'ready', page));
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
        return;
      }
      const media = /^\/__sonda\/(audio|portada)\/(demo-\d\d)$/.exec(url.pathname);
      if (media) {
        const n = DEMO.find((d) => d[0] === media[2])?.[4];
        const file = n === undefined ? null : media[1] === 'audio' ? MP3S[n % MP3S.length] : coverOf(n);
        if (!file) { res.writeHead(404).end(); return; }
        const type = media[1] === 'audio' ? 'audio/mpeg' : `image/${path.extname(file).slice(1).replace('jpg', 'jpeg')}`;
        res.writeHead(200, { 'Content-Type': type }).end(fs.readFileSync(file));
        return;
      }
      next();
    });
  },
};

const server = await createServer({
  root: ROOT, mode: 'web', envFile: false, logLevel: 'error', clearScreen: false, plugins: [sonda],
  server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null, hmr: false },
});
await server.listen();
const APP = server.resolvedUrls.local[0].replace(/\/$/, '');
const { chromedriver, chromeBinary } = localChromeOptions();

const SHOTS = [
  ['pack-loading', `/p/${TOKEN_SLOW}`], ['link-loading', `/l/${TOKEN_SLOW}`], ['pack-unavailable', `/p/${TOKEN_GONE}`],
  ['pack-ready', '/__sonda/compartir?kind=pack'],
  ['pack-playing', '/__sonda/compartir?kind=pack', 'play'], ['pack-busy', '/__sonda/compartir?kind=pack&state=busy', 'play'],
  ['link-ready', '/__sonda/compartir?kind=link'],
  ['link-playing', '/__sonda/compartir?kind=link', 'play'],
];
const DEVICES = [
  // Un teléfono no pinta barra de desplazamiento: sin ella, el ancho útil es el del teléfono.
  ['movil-390', { args: ['--hide-scrollbars'], mobileEmulation: { deviceMetrics: { width: 390, height: 844, pixelRatio: 2, mobile: true, touch: true },
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' } }],
  ['movil-320', { args: ['--hide-scrollbars'], mobileEmulation: { deviceMetrics: { width: 320, height: 640, pixelRatio: 2, mobile: true, touch: true } } }],
  ['escritorio-1440', { args: ['--window-size=1440,1000', '--force-device-scale-factor=1'] }],
].filter(([name]) => !values.solo || name.startsWith(values.solo));

const results = [];
try {
  for (const [device, { args, mobileEmulation }] of DEVICES) {
    const browser = await remote({ logLevel: 'error', capabilities: {
      browserName: 'chrome', 'goog:loggingPrefs': { browser: 'ALL' }, 'wdio:chromedriverOptions': { binary: chromedriver },
      'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--no-first-run', ...args], ...(mobileEmulation ? { mobileEmulation } : {}) },
    } });
    try {
      for (const [name, route, action] of SHOTS) {
        await browser.url(APP + route);
        const loaded = name.endsWith('loading') ? 'main[aria-busy="true"]' : name.endsWith('unavailable') ? '.sm-gone [role="alert"]' : '.sm h1';
        await browser.$(loaded).waitForExist({ timeout: 30_000 }).catch(async (error) => { console.error(name, (await browser.getLogs('browser')).map((entry) => entry.message.slice(0, 300))); throw error; });
        if (action === 'play') {
          await browser.$('.sm-acts .bg-btn').click();
          await browser.$('.bg-playbar, .bgp-dock').waitForExist({ timeout: 20_000 });
          if (!name.endsWith('busy')) await browser.waitUntil(() => browser.execute(() => [...document.querySelectorAll('.sm-acts .bg-btn')].some((b) => (b.ariaLabel ?? b.textContent) === 'Pause')), { timeout: 20_000 });
          await sleep(1_800);
        }
        await browser.waitUntil(() => browser.execute(() => [...document.images].every((img) => img.complete)), { timeout: 20_000 }).catch(() => {});
        await sleep(900); // el resplandor y los avisos terminan de entrar
        const file = path.join(OUT, `${device}-${name}.png`);
        await browser.saveScreenshot(file);
        const text = await browser.execute(() => document.body.innerText);
        const cut = await browser.execute(() => [...document.querySelectorAll('.sm *')].filter((node) => !node.closest('.sm-glow') && node.getBoundingClientRect().right > innerWidth + 1).map((node) => node.className || node.tagName).slice(0, 5));
        results.push({ device, name, file, telegram: /telegram/i.test(text), cut });
        console.log(JSON.stringify(results.at(-1)));
      }
    } finally {
      await browser.deleteSession().catch(() => {});
    }
  }
} finally {
  for (const res of hanging) res.destroy();
  await server.close();
}
fs.writeFileSync(path.join(OUT, 'sonda-compartir.json'), JSON.stringify({ note: 'Chrome emulado, no un teléfono', results }, null, 2));
if (results.some((r) => r.cut.length)) { console.error('FALLO: algo se sale por la derecha.'); process.exit(1); }
if (results.some((r) => r.telegram)) { console.error('FALLO: una pantalla nombra al proveedor de almacenamiento.'); process.exit(1); }
console.log(`OK: ${results.length} capturas en ${OUT}`);
