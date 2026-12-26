#!/usr/bin/env node
// Recorrido completo: la Web real contra el Cloud real, en un Chrome sin ventana, como lo haría una persona nueva.
//   registro con código → subir un MP3 con portada → recargar → la portada se ve y el beat suena →
//   entrar desde otro navegador → se ve y suena igual → subir un WAV, que el navegador convierte a MP3 → suena →
//   borrar la cuenta → ya no se puede entrar.
// Lo hace dos veces: a 1280 px y como teléfono de 390 px. Termina en error si falla cualquier paso, si el Cloud
// responde un 5xx o si la prueba manual no se cierra limpia.
//
//   node scripts/recorrido.mjs [--salida <carpeta fuera del repo>] [--solo 1280|390] [--puerto 5270]
//
// Levanta y para `scripts/prueba-manual.cjs` (base PostgreSQL desechable; correo, Telegram y cobro falsos). No prueba
// el transporte real con Telegram, ni Safari, ni cobros. En GitHub, el PostgreSQL llega por BEATGALER_CLOUD_TEST_*.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { registerMp3Encoder } from '@mediabunny/mp3-encoder';
import { AudioSample, AudioSampleSource, BufferTarget, Mp3OutputFormat, Output, Quality } from 'mediabunny';
import { remote } from 'webdriverio';
import { confirmSignupCode, ENTRY, logIn, register } from './prueba-manual/entrada.mjs';
import { localChromeOptions, sleep } from './prueba-manual/navegador.mjs';

const { solidPng } = createRequire(import.meta.url)('./prueba-manual/png.cjs');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { salida: { type: 'string' }, solo: { type: 'string' }, puerto: { type: 'string', default: '5270' } } });
const BASE = Number(values.puerto);
const APP = `http://127.0.0.1:${BASE}`;
const MAIL = `http://127.0.0.1:${BASE + 2}/correo.json`;
const OUT = path.resolve(values.salida || path.join(os.tmpdir(), 'beatgaler-recorrido'));
if (OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: la salida debe quedar fuera del repositorio.'); process.exit(2); }

const PASSWORD = 'Recorrido-prueba-2026!';
const COVER = [200, 40, 90];
const RATE = 44_100;
const MP3 = { name: 'Beat del recorrido', hz: 440, cover: true };
const WAV = { name: 'WAV del recorrido', hz: 880, cover: false };
const DEVICES = {
  1280: { args: ['--window-size=1280,900'] },
  390: { mobileEmulation: {
    deviceMetrics: { width: 390, height: 664, pixelRatio: 2, mobile: true, touch: true },
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  } },
};

const tone = (hz, seconds) => Int16Array.from({ length: RATE * seconds }, (_, i) => Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * 9000));

/** Un MP3 de verdad (un tono) con su portada dentro, en la etiqueta ID3. */
async function mp3WithCover({ name, hz }, seconds) {
  registerMp3Encoder();
  const target = new BufferTarget();
  const output = new Output({ format: new Mp3OutputFormat({ xingHeader: false }), target });
  const encoder = new AudioSampleSource({ codec: 'mp3', quality: new Quality({ bitrate: 128_000 }) });
  output.addAudioTrack(encoder);
  await output.start();
  await encoder.add(new AudioSample({ data: tone(hz, seconds), format: 's16', numberOfChannels: 1, sampleRate: RATE, timestamp: 0 }));
  await output.finalize();
  const frame = (id, body) => { const head = Buffer.alloc(10); head.write(id, 0, 'latin1'); head.writeUInt32BE(body.length, 4); return Buffer.concat([head, body]); };
  const tags = Buffer.concat([
    frame('TIT2', Buffer.from(`\0${name}`, 'latin1')),
    frame('APIC', Buffer.concat([Buffer.from('\0image/png\0\x03\0', 'latin1'), solidPng(320, 320, COVER)])),
  ]);
  const size = [21, 14, 7, 0].map((shift) => (tags.length >> shift) & 0x7f);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, ...size]), tags, Buffer.from(target.buffer)]);
}

/** Un WAV mono de 16 bits con un tono. */
function wavOf({ hz }, seconds) {
  const samples = Buffer.from(tone(hz, seconds).buffer);
  const head = Buffer.from('RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\0\0\0\0\0\0\0\0\x02\0\x10\0data\0\0\0\0', 'latin1');
  head.writeUInt32LE(36 + samples.length, 4);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}

// ---------- La prueba manual, como un proceso aparte ----------
function startApp() {
  // Directorio temporal propio: su registro no choca con una prueba manual abierta por una persona.
  const temp = path.join(OUT, 'tmp');
  fs.mkdirSync(temp, { recursive: true });
  const pass = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'LANG', 'CI', 'BEATGALER_CLOUD_TEST_ADMIN_URL', 'BEATGALER_CLOUD_TEST_INSTANCE_ID'];
  const env = { ...Object.fromEntries(pass.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])), TEMP: temp, TMP: temp, TMPDIR: temp };
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'prueba-manual.cjs'), '--puerto', String(BASE), '--beats', '0'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  const ready = new Promise((resolve, reject) => {
    let said = '';
    child.stdout.on('data', (chunk) => { said += chunk; if (said.includes('Para PARAR')) resolve(); });
    void exit.then((code) => reject(new Error(`la prueba manual terminó antes de estar lista (código ${code})`)));
  });
  return { ready, stop: async () => { if (child.exitCode === null) child.stdin.write('stop\n'); return exit; } };
}

// ---------- El navegador ----------
async function openBrowser(device, name) {
  const { chromedriver, chromeBinary } = localChromeOptions();
  const { args = [], ...emulation } = DEVICES[device];
  const profile = path.join(OUT, `perfil-${device}-${name}`);
  fs.rmSync(profile, { recursive: true, force: true });
  const browser = await remote({ logLevel: 'error', capabilities: {
    browserName: 'chrome', 'goog:loggingPrefs': { performance: 'ALL', browser: 'ALL' }, 'wdio:chromedriverOptions': { binary: chromedriver },
    'goog:chromeOptions': { binary: chromeBinary, ...emulation, args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run', `--user-data-dir=${profile}`, ...args] },
  } });
  const ex = (fn, ...rest) => browser.execute(fn, ...rest);
  async function waitFor(fn, what, timeout = 45_000) {
    const until = Date.now() + timeout;
    for (;;) {
      const value = await fn().catch(() => null);
      if (value) return value;
      if (Date.now() > until) throw new Error(`no apareció: ${what}`);
      await sleep(200);
    }
  }
  const exists = (selector) => browser.$(selector).isExisting();
  /** Pulsa el control activo que se llama así (o empieza así) y que una persona podría pulsar: nada lo tapa. */
  const press = (text) => waitFor(() => ex((wanted) => {
    const names = (node) => [node.getAttribute('aria-label') || '', node.textContent || ''].map((name) => name.trim());
    const all = [...document.querySelectorAll('button, a, [role="menuitem"], .bg-row')].filter((node) => !node.disabled);
    const same = all.filter((node) => names(node).includes(wanted));
    const node = [...same, ...all.filter((item) => names(item).some((name) => name.startsWith(wanted)))].find((item) => {
      item.scrollIntoView({ block: 'nearest' });
      const box = item.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && item.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    node?.click();
    return Boolean(node);
  }, text), `el botón «${text}»`, 20_000);
  /** Respuestas 5xx del Cloud: una pantalla que «se ve bien» no las perdona. Solo se admite la del cobro, que aquí no existe. */
  const serverErrors = async () => (await browser.getLogs('performance'))
    .map((entry) => JSON.parse(entry.message).message)
    .filter((message) => message.method === 'Network.responseReceived' && message.params.response.status >= 500 && !message.params.response.url.endsWith('/billing/portal/availability'))
    .map((message) => `${message.params.response.status} ${message.params.response.url}`);
  /** Lo último que dijo la consola (con las trazas del reproductor): sirve para entender una FALLA. */
  const said = async () => (await browser.getLogs('browser')).slice(-25).map((entry) => entry.message.slice(0, 400));
  const shot = async (id) => fs.writeFileSync(path.join(OUT, `${device}-${id}.png`), Buffer.from(await browser.takeScreenshot(), 'base64'));
  return { device, browser, ex, waitFor, exists, press, serverErrors, said, shot };
}

// ---------- Los pasos ----------
const GALLERY = '[data-library-scroll="true"], [data-library-composition]';
const card = ({ name }) => `[data-beat-card-id] .bg-card-cover[aria-label$=" ${name}"]`;

async function signUp(at, email) {
  await at.browser.url(`${APP}/signup`);
  await register(at.browser, { email, password: PASSWORD });
  const code = await at.waitFor(async () => (await (await fetch(MAIL)).json()).findLast((mail) => mail.to === email && mail.kind === 'email_verification')?.code, 'el código en el correo');
  await confirmSignupCode(at.browser, code);
  await at.waitFor(() => at.exists(GALLERY), 'la galería nueva', 90_000);
}

async function upload(at, song) {
  // Sin ventana, Chrome cancela solo el diálogo del sistema: aquí no se abre y el archivo se entrega como lo haría él.
  await at.ex(() => { const { click } = HTMLInputElement.prototype; HTMLInputElement.prototype.click = function clickExceptFiles() { if (this.type !== 'file') click.call(this); }; });
  await at.press('Add beat');
  await at.press('Choose MP3 or WAV');
  await at.waitFor(() => at.exists('input[type="file"]'), 'el selector de archivo');
  await at.ex(() => { for (const input of document.querySelectorAll('input[type="file"]')) input.style.display = 'block'; });
  await at.browser.$('input[type="file"]').addValue(song.file);
  // El nombre sale del archivo y la portada, de su etiqueta: guardar antes de leerla sería otra prueba.
  await at.waitFor(() => at.ex((name) => [...document.querySelectorAll('input')].some((input) => input.value === name), song.name), 'el nombre del archivo');
  if (song.cover) await at.waitFor(() => at.ex(showsCover, 'img', COVER), 'la portada leída del MP3');
  await at.shot(song.cover ? '2-revision' : '5-revision-wav');
  await at.press('Save and finish');
  await at.waitFor(async () => (await at.exists(card(song))) && !(await at.exists('[data-pending-import], .bg-card-busy[data-state="busy"]')), 'el beat guardado', 120_000);
}

/** En la página: alguna imagen de `selector` es NUESTRA portada. Se lee su color, no solo que haya una imagen. */
function showsCover(selector, color) {
  return [...document.querySelectorAll(selector)].filter((image) => image.complete && image.naturalWidth).some((image) => {
    const paint = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
    paint.drawImage(image, 0, 0, 1, 1);
    const pixel = paint.getImageData(0, 0, 1, 1).data;
    return color.every((value, i) => Math.abs(value - pixel[i]) < 16);
  });
}

async function coverIsSeen(at) {
  await at.waitFor(() => at.exists(card(MP3)), 'la tarjeta del beat', 90_000);
  await at.waitFor(() => at.ex(showsCover, `${card(MP3)} img`, COVER), 'la portada del MP3 en la tarjeta');
}

/** Suena NUESTRO audio: el reproductor avanza y la nota más fuerte es la del tono subido. */
async function beatSounds(at, song) {
  await at.ex(() => {
    const play = HTMLMediaElement.prototype.play;
    window.__players = new Set();
    window.__BG_DIAG__ = true;
    HTMLMediaElement.prototype.play = function playAndNote(...args) { window.__players.add(this); return play.apply(this, args); };
  });
  await at.ex((selector) => document.querySelector(selector).click(), card(song));
  const heard = await at.waitFor(() => at.ex(async () => {
    const player = [...window.__players].find((item) => !item.paused && item.currentTime > 0.5);
    if (!player) return null;
    const context = new AudioContext();
    // Sin suavizado: con él, una sola lectura sale 14 dB por debajo de lo que suena.
    const analyser = Object.assign(context.createAnalyser(), { fftSize: 8192, smoothingTimeConstant: 0 });
    context.createMediaStreamSource(player.captureStream()).connect(analyser);
    const from = player.currentTime;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    const loudest = bins.indexOf(Math.max(...bins));
    const hz = Math.round((loudest * context.sampleRate) / analyser.fftSize);
    await context.close();
    return { hz, level: Math.round(bins[loudest]), advanced: player.currentTime - from };
  }), 'el sonido del beat', 60_000);
  if (Math.abs(heard.hz - song.hz) > 12 || heard.level < -70 || heard.advanced < 0.6) throw new Error(`el beat no suena como el archivo subido: ${JSON.stringify(heard)}`);
}

async function deleteAccount(at) {
  await at.press('Account');
  if (at.device === '390') {
    // Entra deslizándose: hasta que llega, el botón «Account» de la cabecera sigue a la vista.
    await at.waitFor(() => at.ex(() => document.querySelector('.bg-push-page[aria-label="Profile"]')?.getBoundingClientRect().left === 0), 'la página del perfil en el teléfono');
    await at.press('Account');
  } else await at.press('Settings');
  await at.waitFor(() => at.ex(() => { const row = document.querySelector('[data-settings-account-data]'); row?.scrollIntoView({ block: 'end' }); return Boolean(row); }), 'los datos de la cuenta en Settings');
  await at.press('Delete');
  await at.browser.$('[data-settings-account-data] input[type="password"]').setValue(PASSWORD);
  await at.shot('6-borrar');
  await at.press('Delete my account');
  await at.waitFor(async () => !(await at.exists(GALLERY)), 'la salida de la galería tras borrar');
}

async function entryIsRefused(at, email) {
  await at.browser.url(`${APP}/gallery`);
  await at.waitFor(() => at.exists(ENTRY), 'la entrada', 90_000);
  await logIn(at.browser, email, PASSWORD);
  await at.waitFor(() => at.ex(() => document.querySelector('.bg-auth-form [role="alert"], .bg-auth-shell [role="alert"]')?.textContent?.trim()), 'el rechazo de la entrada');
  if (await at.exists(GALLERY)) throw new Error('una cuenta borrada volvió a entrar');
}

async function journey(device) {
  const email = `recorrido-${device}-${Date.now().toString(36)}@prueba.local`;
  const open = [];
  const failures = [];
  let step = '';
  const at = async (name) => { const page = await openBrowser(device, name); open.push(page); return page; };
  const run = async (name, fn) => { step = name; const from = Date.now(); await fn(); console.log(`  ok  ${device} · ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`); };
  try {
    const first = await at('primero');
    await run('registro con código', () => signUp(first, email));
    await first.shot('1-galeria-vacia');
    await run('subir un MP3 con portada', () => upload(first, MP3));
    await run('recargar: se ve', async () => { await first.browser.refresh(); await coverIsSeen(first); });
    await run('recargar: suena', () => beatSounds(first, MP3));
    await first.shot('3-tras-recargar');
    const second = await at('segundo');
    await run('otro navegador: entra y se ve', async () => { await second.browser.url(`${APP}/gallery`); await logIn(second.browser, email, PASSWORD); await coverIsSeen(second); });
    await run('otro navegador: suena', () => beatSounds(second, MP3));
    await second.shot('4-otro-navegador');
    await run('subir un WAV: se convierte', async () => { await second.browser.refresh(); await coverIsSeen(second); await upload(second, WAV); });
    await run('el WAV suena', async () => { await second.browser.refresh(); await coverIsSeen(second); await beatSounds(second, WAV); });
    await run('borrar la cuenta', () => deleteAccount(second));
    await run('la cuenta borrada no entra', () => entryIsRefused(second, email));
    await second.shot('7-no-entra');
    step = 'respuestas del Cloud';
    for (const page of open) failures.push(...await page.serverErrors());
    if (failures.length) throw new Error(`el Cloud respondió con errores: ${failures.join(' · ')}`);
    return true;
  } catch (error) {
    console.error(`  FALLA ${device} · ${step}: ${error.message}`);
    for (const [index, page] of open.entries()) {
      await page.shot(`FALLA-${index + 1}`).catch(() => {});
      for (const line of await page.serverErrors().catch(() => [])) console.error(`        Cloud: ${line}`);
      for (const line of await page.said().catch(() => [])) console.error(`        consola ${index + 1}: ${line}`);
    }
    return false;
  } finally {
    for (const page of open) await page.browser.deleteSession().catch(() => {});
  }
}

const devices = Object.keys(DEVICES).filter((device) => !values.solo || values.solo === device);
if (!devices.length) { console.error('--solo admite 1280 o 390.'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
MP3.file = path.join(OUT, `${MP3.name}.mp3`);
WAV.file = path.join(OUT, `${WAV.name}.wav`);
fs.writeFileSync(MP3.file, await mp3WithCover(MP3, 20));
fs.writeFileSync(WAV.file, wavOf(WAV, 20));

const app = startApp();
let ok = false;
try {
  await app.ready;
  const results = [];
  for (const device of devices) results.push(await journey(device));
  ok = results.every(Boolean);
} catch (error) {
  console.error(`recorrido: ${error.message}`);
}
const code = await app.stop();
if (code !== 0) { console.error(`recorrido: la prueba manual terminó con código ${code}`); ok = false; }
console.log(ok ? 'recorrido: COMPLETO' : `recorrido: FALLA (capturas en ${OUT})`);
process.exit(ok ? 0 : 1);
