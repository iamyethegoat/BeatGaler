// Chrome para las sondas y el recorrido de la prueba manual. No descarga nada: usa el Chrome y el ChromeDriver instalados
// (en GitHub, los de la máquina; en Windows, Chrome y el ChromeDriver que ya guardó WebdriverIO). SMOKE_CHROME y
// SMOKE_CHROMEDRIVER fijan otros.
// `getHTML` de WebdriverIO no sirve aquí: carga cheerio, que no entiende el domutils sin fallos de seguridad que fija
// package.json. Para leer HTML: browser.execute(() => document.body.outerHTML).
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function localChromeOptions() {
  const firstExisting = (files) => files.filter(Boolean).find((file) => fs.existsSync(file));
  const windows = process.platform === 'win32';
  const cache = path.join(process.env.TEMP || process.env.TMP || '', 'chromedriver');
  let cached = [];
  if (windows) {
    try { cached = fs.readdirSync(cache).map((version) => path.join(cache, version, 'chromedriver-win64', 'chromedriver.exe')); } catch { /* puede llegar por variable */ }
  }
  const chromedriver = firstExisting([process.env.SMOKE_CHROMEDRIVER, ...cached,
    ...(windows ? [] : [process.env.CHROMEWEBDRIVER && path.join(process.env.CHROMEWEBDRIVER, 'chromedriver'), '/usr/bin/chromedriver'])]);
  const programs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const chromeBinary = firstExisting([process.env.SMOKE_CHROME, ...(windows
    ? programs.map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : ['/usr/bin/google-chrome', '/usr/bin/chromium'])]);
  if (!chromedriver) throw new Error('ChromeDriver no encontrado: fija SMOKE_CHROMEDRIVER=<ruta> (no se descarga nada)');
  if (!chromeBinary) throw new Error('Chrome no encontrado: fija SMOKE_CHROME=<ruta>');
  return { chromedriver, chromeBinary };
}
