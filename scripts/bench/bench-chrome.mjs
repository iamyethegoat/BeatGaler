// Ola 2 · bancos BGE1 (gate G-ENC): Chrome local sin ventana para medir módulos del repositorio. Vite sirve las fuentes (TypeScript) en 127.0.0.1
// con aislamiento de origen cruzado (COOP/COEP, así performance.now() tiene resolución de 5 µs) y sin leer ningún .env (envDir vacío); WebdriverIO
// abre el Chrome y el ChromeDriver locales (scripts/catalog-lab/browser-common.mjs; no se descarga nada).
// `inPage`/`inWorker` ejecutan una función autocontenida `(mods, opts) => resultado`, enviada como texto, con `mods` = los módulos pedidos.
// Lo usan B-1 (encryption-micro.mjs) y B-2 (encryption-playback.mjs): un solo arranque de Chrome para los bancos.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ISOLATION = Object.freeze({ 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });

/** `modules`: { nombre: 'ruta/desde/root.ts' }. Llamar siempre a `close()`. */
export async function openBenchChrome({ root, port, modules, label = 'bench', scriptTimeoutMs = 600_000 }) {
  const { localChromeOptions } = await import('../catalog-lab/browser-common.mjs');
  const { chromedriver, chromeBinary } = localChromeOptions(); // falla si no hay Chrome/ChromeDriver locales
  const { createServer } = await import('vite');
  const { remote } = await import('webdriverio');
  const urls = Object.fromEntries(Object.entries(modules).map(([name, file]) => [name, `/${file}`]));
  const workerSource = `${Object.entries(urls).map(([name, url]) => `import * as ${name} from '${url}';`).join('\n')}
const mods = { ${Object.keys(urls).join(', ')} };
self.onmessage = async (e) => { try { const fn = new Function('return (' + e.data.src + ')')(); self.postMessage({ ok: true, result: await fn(mods, e.data.opts) }); }
  catch (error) { self.postMessage({ ok: false, error: String(error && error.stack || error) }); } };`;
  const send = (res, type, body) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', ...ISOLATION }); res.end(body); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  const emptyEnv = path.join(tmp, 'env'); fs.mkdirSync(emptyEnv);
  const server = await createServer({
    root, configFile: false, envDir: emptyEnv, appType: 'custom', clearScreen: false, logLevel: 'warn',
    plugins: [{ name: 'bench-pages', configureServer(s) {
      s.middlewares.use('/__bench/page.html', (req, res) => send(res, 'text/html', `<!doctype html><meta charset="utf-8"><title>${label}</title><p>${label}</p>`));
      s.middlewares.use('/__bench/worker.js', (req, res) => send(res, 'text/javascript', workerSource));
    } }],
    optimizeDeps: { noDiscovery: true, include: [] }, server: { host: '127.0.0.1', port, strictPort: true, open: false, headers: ISOLATION, hmr: false },
  });
  let browser = null;
  const close = async () => {
    if (browser) await browser.deleteSession().catch(() => {});
    await server.close();
    // Chrome puede tardar en soltar su perfil al cerrarse (EBUSY en Windows): limpiar no debe tapar las cifras.
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.warn(`Aviso: no se pudo borrar ${tmp}`); }
  };
  try {
    await server.listen();
    // WebdriverIO 9 ejecuta los scripts por WebDriver BiDi, con su propio plazo de respuesta (180 s por defecto): el mismo que el del script.
    browser = await remote({ logLevel: 'error', bidiResponseTimeout: scriptTimeoutMs, capabilities: {
      browserName: 'chrome',
      'wdio:chromedriverOptions': { binary: chromedriver },
      'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--disable-default-apps', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--user-data-dir=${path.join(tmp, 'perfil')}`] },
    } });
    await browser.setTimeout({ script: scriptTimeoutMs });
    await browser.url(`http://127.0.0.1:${port}/__bench/page.html`);
  } catch (error) { await close(); throw error; }
  return {
    version: `Chrome ${String(browser.capabilities.browserVersion).split('.')[0]}`,
    inPage: (fn, opts) => browser.execute(async (src, u, o) => {
      const mods = {};
      for (const [name, url] of Object.entries(u)) mods[name] = await import(url);
      return new Function(`return (${src})`)()(mods, o);
    }, fn.toString(), urls, opts),
    inWorker: (fn, opts) => browser.execute((src, o) => new Promise((resolve, reject) => {
      const w = new Worker('/__bench/worker.js', { type: 'module' });
      w.onmessage = (e) => { w.terminate(); if (e.data.ok) resolve(e.data.result); else reject(new Error(e.data.error)); };
      w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'worker error')); };
      w.postMessage({ src, opts: o });
    }), fn.toString(), opts),
    cdp: (command, params) => browser.sendCommand(command, params),
    close,
  };
}
