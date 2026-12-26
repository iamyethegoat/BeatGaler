// Recorre el Publisher en un Chrome de verdad sobre la prueba manual: elige beats en la galería, pasa por Beats, Visual,
// Metadata y Publish, conecta el canal, genera los vídeos y los sube. Google es de mentira y local (google-falso.mjs):
// nada sale del equipo y no se publica nada. Deja una captura por pantalla para la revisión visual.
//
// Uso (con `node scripts/prueba-manual.cjs --publisher --cliente-google prueba.apps.googleusercontent.com` ya arrancado):
//   node scripts/prueba-manual/sonda-publisher.mjs --clave <contraseña de la cuenta de ejemplo> --salida <carpeta fuera del repo>
//   Opcionales: --app http://127.0.0.1:5170  --correo demo@prueba.local
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from './navegador.mjs';
import { ENTRY, logIn } from './entrada.mjs';
import { startFakeGoogle } from './google-falso.mjs';
import png from './png.cjs';

const { solidPng } = png;

const { values } = parseArgs({ options: {
  app: { type: 'string', default: 'http://127.0.0.1:5170' }, correo: { type: 'string', default: 'demo@prueba.local' },
  clave: { type: 'string' }, salida: { type: 'string' },
} });
if (!values.clave || !values.salida) { console.error('Faltan --clave y --salida.'); process.exit(2); }
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(values.app)) { console.error('NEGADO: --app debe ser la prueba local.'); process.exit(2); }
const OUT = path.resolve(values.salida);
fs.mkdirSync(OUT, { recursive: true });
const profile = path.join(OUT, 'perfil');
fs.rmSync(profile, { recursive: true, force: true });

// Imagen para los beats sin portada.
const image = path.join(OUT, 'imagen.png');
fs.writeFileSync(image, solidPng(640, 360, [120, 40, 160]));

// La primera subida se corta una vez a medias: tiene que continuar sola.
const google = await startFakeGoogle({ dir: path.join(OUT, 'google'), cutAfterBytes: 20_000 });
const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: {
  browserName: 'chrome',
  'wdio:chromedriverOptions': { binary: chromedriver },
  'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--window-size=1280,900', `--user-data-dir=${profile}`, ...google.chromeArgs] },
} });

/** El beat de ejemplo que la prueba manual siembra con portada. */
const WITH_COVER = 'Beat de ejemplo 10';
const PRESET = 'Prueba';
const PUBLISHER = '[role="dialog"][aria-label="Upload to YouTube"]';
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
/** Pulsa el botón (o la entrada de menú) con ese texto exacto; dentro del Publisher si está abierto. */
const press = (text) => waitFor(() => ex((wanted, scope) => {
  const root = document.querySelector('dialog[open]') ?? document.querySelector(scope) ?? document;
  const el = [...root.querySelectorAll('button, div, span')]
    .find((node) => (node.tagName === 'BUTTON' || node.children.length === 0) && (node.textContent || '').trim() === wanted && !node.disabled);
  if (!el) return false;
  el.click();
  return true;
}, text, PUBLISHER), `el botón «${text}»`, 10_000);
/** Abre el menú de presets y devuelve sus entradas; con `pick`, pulsa esa. */
const presetMenu = async (pick = null) => {
  await browser.$(`${PUBLISHER} button[aria-label="Select preset"]`).click();
  const entries = await waitFor(() => ex((wanted) => {
    const buttons = [...document.querySelectorAll('.pv3-control-menu button')];
    if (!buttons.length) return null;
    buttons.find((button) => button.textContent.trim() === wanted)?.click();
    return buttons.map((button) => button.textContent.trim());
  }, pick), 'el menú de presets', 10_000);
  if (!pick) await browser.keys('Escape');
  return entries;
};
const status = () => ex((scope) => document.querySelector(`${scope} .pv3-footer-message`)?.textContent ?? '', PUBLISHER);
const rows = () => ex(() => [...document.querySelectorAll('.pv3-run-row')].map((row) => ({
  stage: row.getAttribute('data-stage'), text: row.querySelector('small')?.textContent ?? '', link: row.querySelector('a')?.href ?? null,
})));
const openFromMenu = async (title) => {
  await browser.$(`button[aria-label=${JSON.stringify(`More options for ${title}`)}]`).click();
  await press('Upload to YouTube');
  await waitFor(() => exists(PUBLISHER), 'el Publisher');
};
/** De Publish hasta el final: conecta si hace falta, publica y espera a que todo esté subido. */
const publishAll = async (count) => {
  await press('Generate & Upload');
  const startedAt = Date.now();
  const done = await waitFor(async () => {
    const now = await rows();
    return now.length === count && now.every((row) => row.stage === 'published' || row.stage === 'failed') ? now : null;
  }, 'el final de la publicación', 240_000);
  return { rows: done, wallMs: Date.now() - startedAt };
};
/** Abre en el navegador un vídeo recibido por el Google de mentira y lo mide. */
const measure = (id) => ex((address) => new Promise((resolve) => {
  const video = document.createElement('video');
  video.onloadedmetadata = () => resolve({ width: video.videoWidth, height: video.videoHeight, seconds: Math.round(video.duration * 10) / 10 });
  video.onerror = () => resolve({ error: 'no se pudo abrir' });
  video.src = address;
}), `https://www.googleapis.com/subido/${id}`);

const result = { ok: false };
try {
  await browser.url(`${values.app}/gallery`);
  await waitFor(async () => (await exists(ENTRY)) || (await exists('[data-library-scroll="true"]')), 'inicio de sesión o galería', 90_000);
  if (await exists(ENTRY)) await logIn(browser, values.correo, values.clave);
  await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería con beats', 90_000);
  const titles = await ex(() => [...document.querySelectorAll('button[aria-label^="More options for "]')].map((node) => node.getAttribute('aria-label').slice('More options for '.length)));

  // 1. Un beat sin portada: pide una imagen, se conecta el canal y se publica. La subida se corta una vez.
  const single = {};
  result.single = single;
  await openFromMenu(titles[0]);
  await shot('publisher-1-beats');
  await press('Continue');
  await shot('publisher-2-visual');
  // Sin imagen no se pasa de Visual, ni con «Continue» ni por la barra de pasos: lo dice y deja el beat a la vista.
  await press('Continue');
  await browser.$(`${PUBLISHER} .pv3-step-pill button:nth-of-type(4)`).click();
  single.blockedAt = await ex((scope) => document.querySelector(`${scope} [aria-current="step"]`)?.textContent, PUBLISHER);
  single.withoutImage = await status();
  // En la lista sale la imagen que genera la galería, no un recuadro gris; no sirve para el vídeo.
  single.listPicture = await ex((scope) => { const img = document.querySelector(`${scope} .pv3-beat-row img`); return { generated: img.src.startsWith('data:image/') && !img.src.includes('svg'), drawn: img.naturalWidth > 8 }; }, PUBLISHER);
  await shot('publisher-2b-sin-imagen');
  await browser.$(`${PUBLISHER} input[type="file"]`).addValue(image);
  await waitFor(() => exists(`${PUBLISHER} .pv3-source-icon[data-custom]`), 'la imagen elegida');
  await shot('publisher-4-imagen-propia');
  await press('Continue');
  // Un preset guardado aquí tiene que seguir ahí tras recargar: vive en el servidor, no en el navegador.
  await presetMenu('Save as preset…');
  await browser.$('dialog[open] input').setValue(PRESET);
  await press('Save');
  await waitFor(async () => (await status()) === 'Preset saved', 'el aviso de preset guardado');
  await shot('publisher-3-metadata');
  await press('Continue');
  // Los días anteriores a hoy no se pueden elegir.
  single.days = await ex((scope) => { const days = [...document.querySelectorAll(`${scope} .pv3-day`)]; const today = new Date().getDate(); return { past: days.filter((d) => d.disabled).length, expected: today - 1 }; }, PUBLISHER);
  single.withoutChannel = await status();
  single.publishDisabledWithoutChannel = await ex((scope) => document.querySelector(`${scope} .pv3-footer .pv3-primary`).disabled, PUBLISHER);
  await shot('publisher-5-publish-sin-canal');
  await press('Add channel');
  await waitFor(async () => (await ex((scope) => document.querySelector(`${scope} .pv3-channel > span:last-child`)?.textContent, PUBLISHER)) === 'Canal de prueba', 'el canal conectado');
  single.ready = await status();
  await shot('publisher-6-publish-con-canal');
  Object.assign(single, await publishAll(1));
  await shot('publisher-7-publicado');
  single.video = await measure(1);
  await press('Done');
  await waitFor(async () => !(await exists(PUBLISHER)), 'el cierre del Publisher');

  // 2. Varios beats elegidos en la galería, uno de ellos con portada: van juntos y cada uno se publica una vez.
  //    Son dos porque el plan gratuito de la cuenta de ejemplo da tres vídeos al día y ya va uno.
  const several = {};
  result.several = several;
  await browser.refresh();
  await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería tras recargar', 90_000);
  await press('Select');
  for (const title of [titles[0], WITH_COVER]) {
    await waitFor(() => ex((wanted) => { const box = document.querySelector(`[role="checkbox"][aria-label=${JSON.stringify(`Select ${wanted}`)}]`); box?.click(); return Boolean(box); }, title), `la casilla de ${title}`, 10_000);
    await waitFor(() => exists(`[role="checkbox"][aria-checked="true"][aria-label=${JSON.stringify(`Select ${title}`)}]`), `${title} seleccionado`, 15_000);
  }
  several.selected = await ex(() => document.querySelectorAll('[data-card][data-selected="true"]').length);
  several.checked = await ex(() => document.querySelectorAll('[role="checkbox"][aria-checked="true"]').length);
  await shot('publisher-8-seleccion');
  await openFromMenu(titles[0]);
  several.brought = await ex((scope) => document.querySelector(`${scope} h1`)?.textContent, PUBLISHER);
  await shot('publisher-8-varios-beats');
  await press('Continue');
  // Los beats sin portada reciben la imagen uno a uno; el que tiene portada se publica con ella.
  for (let index = 0; index < 2; index++) {
    await browser.$(`${PUBLISHER} .pv3-beat-row:nth-of-type(${index + 1})`).click();
    const title = await ex((scope) => document.querySelector(`${scope} .pv3-beat-row[aria-current="true"] strong`).textContent, PUBLISHER);
    if (title !== WITH_COVER) await browser.$(`${PUBLISHER} input[type="file"]`).addValue(image);
    await sleep(200);
  }
  await browser.$(`${PUBLISHER} .pv3-step-pill button:nth-of-type(3)`).click();
  several.presetsAfterReload = await presetMenu();
  await browser.$(`${PUBLISHER} .pv3-step-pill button:nth-of-type(4)`).click();
  // Tras recargar no hay permiso de Google, pero el canal de antes se ofrece con un clic.
  several.withoutChannelAfterReload = await status();
  several.remembered = await ex((scope) => [...document.querySelectorAll(`${scope} span`)].map((node) => (node.textContent || '').trim()).find((text) => text.startsWith('Reconnect ')) ?? null, PUBLISHER);
  if (!several.remembered) throw new Error('no se ofrece el canal conectado antes');
  await press(several.remembered);
  await waitFor(async () => /beats ready/.test(await status()), 'los beats listos');
  await shot('publisher-9-varios-publish');
  // Uno de los dos ya se publicó en el paso anterior: la primera pulsación solo avisa.
  await press('Generate & Upload');
  several.repeatNotice = await waitFor(async () => { const text = await status(); return /already published/.test(text) ? text : null; }, 'el aviso de beat ya publicado');
  several.publishedAfterNotice = (await rows()).length;
  Object.assign(several, await publishAll(2));
  await shot('publisher-10-varios-publicados');

  // 3. Una lista larga: su barra de desplazamiento va sobre el material del Publisher, sin el fondo que la página pinta a las demás.
  await press('Done');
  await waitFor(async () => !(await exists(PUBLISHER)), 'el cierre del Publisher');
  await browser.refresh();
  await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería tras recargar', 90_000);
  await press('Select');
  const many = titles;
  for (const title of many) {
    await waitFor(() => ex((wanted) => { const box = document.querySelector(`[role="checkbox"][aria-label=${JSON.stringify(`Select ${wanted}`)}]`); box?.click(); return Boolean(box); }, title), `la casilla de ${title}`, 10_000);
    await waitFor(() => exists(`[role="checkbox"][aria-checked="true"][aria-label=${JSON.stringify(`Select ${title}`)}]`), `${title} seleccionado`, 15_000);
  }
  await openFromMenu(many[0]);
  await press('Continue');
  await browser.$(`${PUBLISHER} .pv3-list-scroll`).moveTo();
  result.list = await ex((scope) => {
    const list = document.querySelector(`${scope} .pv3-list-scroll`); const row = list.querySelector('.pv3-beat-row');
    const bar = getComputedStyle(list, '::-webkit-scrollbar');
    return { rows: list.querySelectorAll('.pv3-beat-row').length, scrolls: list.scrollHeight > list.clientHeight, barWidth: list.offsetWidth - list.clientWidth, barBackground: bar.backgroundColor, rowFills: Math.round(row.getBoundingClientRect().width) >= list.clientWidth - 6 };
  }, PUBLISHER);
  await shot('publisher-11-lista-larga');

  // 4. Con los tres vídeos del día gastados, el plan no da otro: lo dice, no sube nada y lleva a los planes.
  const limit = {};
  result.limit = limit;
  await browser.refresh();
  await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería tras recargar', 90_000);
  await openFromMenu(WITH_COVER);
  await browser.$(`${PUBLISHER} .pv3-step-pill button:nth-of-type(4)`).click();
  await press('Reconnect Canal de prueba');
  await waitFor(async () => /beat ready/.test(await status()), 'el beat listo');
  await press('Generate & Upload');
  await waitFor(async () => /already published/.test(await status()), 'el aviso de beat ya publicado');
  await press('Generate & Upload');
  limit.notice = await waitFor(() => ex(() => document.querySelector('.pv3-run-error')?.textContent ?? null), 'el aviso del límite del plan', 20_000);
  await shot('publisher-12-limite');
  await press('See plans');
  limit.plansShown = await waitFor(() => ex((scope) => document.querySelector(scope)?.hidden === true && /video limit/.test(document.body.textContent), PUBLISHER), 'los planes', 15_000);
  await shot('publisher-13-planes');

  result.google = { ...google.seen, uploads: google.uploads.map((upload) => ({ bytes: upload.total, received: upload.held.length, pieces: upload.pieces.length, type: upload.type, title: upload.details.snippet?.title, privacy: upload.details.status?.privacyStatus, publishAt: upload.details.status?.publishAt ?? null })) };
  const published = (run) => run.rows.every((row) => row.stage === 'published' && row.link);
  result.ok = published(single) && published(several) && single.video.width === 1920 && single.video.height === 1080
    && single.publishDisabledWithoutChannel === true && several.presetsAfterReload.includes(PRESET) && google.uploads.length === 3 && /^Your plan allows 3 videos a day./.test(limit.notice) && limit.plansShown === true && google.uploads.every((upload) => upload.held.length === upload.total);
} catch (error) {
  result.error = String(error.message).slice(0, 300);
  try { await shot('publisher-error'); } catch { /* sin captura */ }
} finally {
  await browser.deleteSession().catch(() => {});
  await google.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
fs.writeFileSync(path.join(OUT, 'resultado.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
