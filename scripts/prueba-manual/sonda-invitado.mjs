// Recorre la galería de invitado (/create) en un Chrome de verdad: añade un beat sin cuenta, lo reproduce y recarga;
// al soltar un segundo archivo se pide la cuenta sin leerlo ni guardarlo. Comprueba que el beat sigue ahí y que el navegador no pidió nada fuera de la propia página (O2-1).
//
// Con --clave (la prueba manual completa arrancada) sigue: inicia sesión en la cuenta de ejemplo y comprueba que los dos
// beats entran en su galería y la caja local queda vacía (O2-3).
//
// Con --registro crea una cuenta nueva desde la petición de cuenta (el código llega a la bandeja de correo falsa) y
// comprueba lo mismo. Con la puerta del teléfono (--telefono): --app https://127.0.0.1:5174.
//
// Uso:
//   node scripts/prueba-manual/sonda-invitado.mjs --salida <carpeta fuera del repo>   [--app http://127.0.0.1:5170]
//   Opcionales: --clave <contraseña de la cuenta de ejemplo>  --correo demo@prueba.local  |  --registro [--bandeja http://127.0.0.1:5172]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';
import { confirmSignupCode, logIn, register } from './entrada.mjs';

const { values } = parseArgs({ options: { app: { type: 'string', default: 'http://127.0.0.1:5170' }, salida: { type: 'string' }, clave: { type: 'string' }, correo: { type: 'string', default: 'demo@prueba.local' }, registro: { type: 'boolean', default: false }, bandeja: { type: 'string', default: 'http://127.0.0.1:5172' } } });
if (!values.salida) { console.error('Falta --salida.'); process.exit(2); }
if (!/^https?:\/\/(127\.0\.0\.1|localhost):\d+$/.test(values.app) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(values.bandeja)) { console.error('NEGADO: --app debe ser la prueba local.'); process.exit(2); }
const OUT = path.resolve(values.salida);
fs.mkdirSync(OUT, { recursive: true });
const profile = path.join(OUT, 'perfil');
fs.rmSync(profile, { recursive: true, force: true });
/** Un WAV de unos segundos con un tono: se puede reproducir de verdad. */
function tone(file, seconds, hz) {
  const rate = 8000; const samples = rate * seconds; const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 6000), 44 + i * 2);
  fs.writeFileSync(file, wav);
  return file;
}
const AUDIO = [tone(path.join(OUT, 'primero.wav'), 20, 220), tone(path.join(OUT, 'segundo.wav'), 5, 330)];

const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: {
  browserName: 'chrome',
  'wdio:chromedriverOptions': { binary: chromedriver },
  'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--window-size=1280,900', ...(values.app.startsWith('https:') ? ['--ignore-certificate-errors'] : []), `--user-data-dir=${profile}`] },
} });
const ex = (fn, ...args) => browser.execute(fn, ...args);
const exists = (selector) => browser.$(selector).isExisting();
async function waitFor(fn, what, timeout = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`no apareció: ${what}`);
    await sleep(150);
  }
}
const shot = async (id) => { await sleep(450); fs.writeFileSync(path.join(OUT, `${id}.png`), Buffer.from(await browser.takeScreenshot(), 'base64')); };
const press = (text) => waitFor(() => ex((wanted) => {
  const el = [...document.querySelectorAll('button, a')].find((node) => (node.textContent || '').trim() === wanted && !node.disabled);
  el?.click();
  return Boolean(el);
}, text), `el botón «${text}»`, 10_000);
const cards = () => ex(() => [...document.querySelectorAll('[data-guest-gallery] [data-card]')].map((card) => card.textContent));
/** Lo que el navegador pidió fuera de la propia página. */
const outside = () => ex((origin) => performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => !name.startsWith(origin) && !name.startsWith('blob:') && !name.startsWith('data:')), values.app);
/** Arrastra el archivo sobre la página y lo suelta; devuelve si apareció el aviso de dónde soltarlo. */
async function dropFile(file) {
  return ex((base64, fileName) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], fileName, { type: 'audio/wav' }));
    const send = (type) => document.body.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    send('dragenter'); send('dragover');
    return new Promise((resolve) => setTimeout(() => { const hint = Boolean(document.querySelector('[data-testid="catalog-drop-overlay"]')); send('drop'); resolve(hint); }, 200));
  }, fs.readFileSync(file).toString('base64'), path.basename(file));
}
/** Añade un archivo por el diálogo de alta y lo guarda con ese nombre. */
async function add(file, name) {
  {
    await waitFor(() => ex(() => { const choose = [...document.querySelectorAll('button')].find((button) => (button.textContent || '').startsWith('Choose MP3 or WAV')); choose?.click(); return Boolean(choose); }), 'el botón de elegir archivo');
    await waitFor(() => exists('input[type="file"]'), 'el selector de archivo');
    await ex(() => { document.querySelector('input[type="file"]').style.display = 'block'; });
    await browser.$('input[type="file"]').addValue(file);
  }
  const field = await waitFor(async () => { const input = await browser.$('input[aria-invalid]'); return (await input.isExisting()) ? input : null; }, 'la revisión del beat');
  // Lo leído del archivo llega un momento después y rellena la revisión: se escribe cuando ya está.
  await sleep(3000);
  await field.setValue(name);
  await press('Save and finish');
}

const result = {};
try {
  await browser.url(`${values.app}/create`);
  await waitFor(() => exists('[data-guest-gallery]'), 'la galería de invitado', 90_000);
  await shot('invitado-1-vacia');
  result.empty = await ex(() => document.querySelector('[data-guest-gallery] .bg-catalog-status')?.textContent ?? null);
  await press('Add beat');
  await shot('invitado-2-alta');
  await add(AUDIO[0], 'Mi primer beat');
  await waitFor(async () => (await cards()).length === 1, 'la tarjeta del beat');
  await shot('invitado-3-un-beat');

  // Se apunta cada reproductor que suene, para saber después si alguno sigue sonando.
  await ex(() => { const play = HTMLMediaElement.prototype.play; window.__audios = new Set(); HTMLMediaElement.prototype.play = function playAndNote() { window.__audios.add(this); return play.apply(this, arguments); }; });
  // Se reproduce desde el archivo local.
  await browser.$('[data-card]').moveTo();
  await browser.$('[aria-label="Play Mi primer beat"]').click();
  result.playing = await waitFor(() => exists('[data-card] [aria-label="Pause Mi primer beat"]'), 'la reproducción', 15_000);
  await shot('invitado-4-reproduciendo');
  // Salir a la portada por el logo detiene el sonido: no queda ningún reproductor sonando.
  await ex(() => document.querySelector('a[aria-label="BeatGaler home"]').click());
  await waitFor(async () => !(await exists('[data-guest-gallery]')), 'la salida a la portada', 30_000);
  await sleep(500);
  result.soundAfterLeaving = await ex(() => ({ players: window.__audios.size, playing: [...window.__audios].filter((one) => !one.paused).length }));
  await browser.url(`${values.app}/create`);
  await waitFor(async () => (await cards()).length === 1, 'la galería de invitado al volver', 60_000);

  await browser.refresh();
  await waitFor(async () => (await cards()).length === 1, 'el beat tras recargar', 60_000);
  result.afterReload = await cards();
  await shot('invitado-5-tras-recargar');

  // Un segundo archivo soltado sobre la página no se lee ni se guarda: se pide crear la cuenta, en el centro.
  result.dropHint = await dropFile(AUDIO[1]);
  await waitFor(() => exists('[role="dialog"][aria-label="Create your account to add more beats"]'), 'la petición de cuenta');
  result.shownBeats = (await cards()).length;
  result.keptBeats = await ex(() => new Promise((resolve) => { const open = indexedDB.open('beatgaler-guest-box'); open.onsuccess = () => { const all = open.result.transaction('beats').objectStore('beats').getAll(); all.onsuccess = () => resolve(all.result.length); }; open.onerror = () => resolve(-1); }));
  result.askCentered = await ex(() => { const box = document.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]').getBoundingClientRect(); return Math.abs(box.left + box.width / 2 - innerWidth / 2) < 4 && Math.abs(box.top + box.height / 2 - innerHeight / 2) < 4; });
  result.reviewOpened = await exists('input[aria-invalid]');
  result.askText = await ex(() => document.querySelector('[role="dialog"][aria-label="Create your account to add more beats"] h2').textContent);
  await shot('invitado-6-pide-cuenta');
  result.outside = await outside();

  const enters = values.registro || Boolean(values.clave);
  if (values.registro) {
    // Crea una cuenta desde la petición de cuenta; el código de 6 cifras llega a la bandeja falsa.
    await press('Sign up');
    const stamp = Date.now().toString(36);
    const mail = 'invitado-' + stamp + '@prueba.local';
    await register(browser, { email: mail, password: 'Invitado-prueba-2026!' });
    const code = await waitFor(async () => {
      const inbox = await (await fetch(values.bandeja + '/correo')).text();
      const at = inbox.lastIndexOf(mail);
      return at < 0 ? null : [...inbox.slice(at).matchAll(/\b(\d{3})-?(\d{3})\b/g)].map((m) => m[1] + m[2])[0] ?? null;
    }, 'el código en la bandeja de correo', 30_000);
    await shot('invitado-6b-codigo');
    await confirmSignupCode(browser, code);
    result.registered = true;
  } else if (values.clave) {
    // Inicia sesión desde la petición de cuenta: los dos beats tienen que aparecer en la galería de la cuenta.
    await press('Log in');
    await logIn(browser, values.correo, values.clave);
  }
  if (enters) {
    const names = () => ex(() => [...document.querySelectorAll('button[aria-label^="More options for "]')].map((node) => node.getAttribute('aria-label').slice('More options for '.length)));
    // Nada más abrirse la galería de la cuenta, el beat ya tiene su tarjeta (subiendo o ya guardado): nunca se ve vacía.
    await waitFor(() => exists('[data-library-scroll="true"]'), 'la galería de la cuenta', 120_000);
    result.firstView = await waitFor(() => ex(() => { const cards = document.querySelectorAll('[data-library-scroll="true"] [data-pending-import], [data-library-scroll="true"] [data-card]').length; const empty = /Empty Gallery/.test(document.querySelector('[data-library-scroll="true"]').textContent); return cards || empty ? { cards, empty } : null; }), 'la primera vista de la galería', 60_000);
    await shot('invitado-6c-primera-vista');
    result.migrated = await waitFor(async () => { const now = await names(); return now.includes('Mi primer beat') ? now.filter((name) => name.startsWith('Mi ')) : null; }, 'el beat del invitado en la galería de la cuenta', 180_000);
    await shot('invitado-7-en-la-cuenta');
    // La caja se vacía solo tras confirmarse; y volver a /create con sesión lleva a la galería.
    result.boxAfter = await waitFor(async () => { const left = await ex(() => new Promise((resolve) => { const open = indexedDB.open('beatgaler-guest-box'); open.onsuccess = () => { const all = open.result.transaction('beats').objectStore('beats').getAll(); all.onsuccess = () => resolve(all.result.length); }; open.onerror = () => resolve(-1); })); return left === 0 ? 'vacía' : null; }, 'la caja vacía', 60_000);
    await browser.refresh();
    await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería tras recargar', 90_000);
    result.afterMigrationReload = (await names()).filter((name) => name.startsWith('Mi ')).sort();
  }
  result.ok = /Empty Gallery/.test(result.empty ?? '') && result.afterReload.length === 1 && /Mi primer beat/.test(result.afterReload[0]) && result.shownBeats === 1 && result.keptBeats === 1 && result.reviewOpened === false && result.askCentered === true && result.soundAfterLeaving?.players === 1 && result.soundAfterLeaving.playing === 0 && result.dropHint === true && result.playing === true && result.outside.length === 0
    && (!enters || (result.boxAfter === 'vacía' && result.afterMigrationReload.join() === 'Mi primer beat' && result.migrated.join() === 'Mi primer beat' && result.firstView.cards === 1 && result.firstView.empty === false));
} catch (error) {
  result.error = String(error.message).slice(0, 300);
  try { await shot('invitado-error'); } catch { /* sin captura */ }
} finally {
  await browser.deleteSession().catch(() => {});
}
fs.writeFileSync(path.join(OUT, 'resultado.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
