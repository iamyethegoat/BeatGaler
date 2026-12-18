// Ola 2 · B-1 — microbenchmark del cifrado BGE1 (src/features/library/catalog/catalogFileCipher.ts). Solo local: no hay red, ni Telegram, ni Cloud.
// Mide p50/p95 de cifrar y descifrar un trozo de 64 KiB, cifrar una parte de subida de 512 KiB e importar la clave, y el caudal de descifrado en
// flujo (16 MiB entregados de 1 MiB en 1 MiB, como las lecturas del Worker). Primero en Node; después, si hay Chrome y ChromeDriver locales (ver
// scripts/catalog-lab/browser-common.mjs; no se descarga nada), en Chrome sin ventana: página, Worker y Worker con la CPU frenada ×4 (CDP).
// Chrome se abre con bench-chrome.mjs (127.0.0.1 con aislamiento de origen cruzado: performance.now() con resolución de 5 µs).
// Umbrales del diseño (DISENO-OLA2 §2, gate G-ENC): descifrar un trozo p95 < 1 ms y caudal de descifrado ≥ 10 × 20 Mbps (25 MB/s).
//
// Uso: node scripts/bench/encryption-micro.mjs [--solo-node] [--puerto 5181] [--iteraciones 3000]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openBenchChrome } from './bench-chrome.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODULE = 'src/features/library/catalog/catalogFileCipher.ts'; // la misma fuente que importa la prueba unitaria
const { values } = parseArgs({ options: { 'solo-node': { type: 'boolean', default: false }, puerto: { type: 'string', default: '5181' }, iteraciones: { type: 'string', default: '3000' } } });
const iterations = Number(values.iteraciones);
if (!Number.isInteger(iterations) || iterations < 100) throw new Error('--iteraciones debe ser un entero ≥ 100');
const OPTS = { iterations, warmup: Math.ceil(iterations / 10), partIterations: Math.ceil(iterations / 6), streamMiB: 16, streamRepeats: 8 };
const NETWORK_MBPS = 20;
const MIN_DECRYPT_MBPS = 10 * NETWORK_MBPS; // 200 Mbps = 25 MB/s
const MAX_DECRYPT_P95_MS = 1;

// Se ejecuta tal cual en Node, en la página y en el Worker (se envía como texto): sin referencias externas. `m` = el módulo de cifrado.
async function measure({ m }, opts) {
  const now = () => performance.now();
  const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  const stats = (xs) => ({ p50: pct(xs, 0.5), p95: pct(xs, 0.95), n: xs.length });
  const fill = (n) => { const b = new Uint8Array(n); for (let o = 0; o < n; o += 65536) crypto.getRandomValues(b.subarray(o, Math.min(n, o + 65536))); return b; };
  const timed = async (count, warmup, fn) => { const out = []; for (let i = 0; i < warmup + count; i++) { const t = now(); await fn(); const d = now() - t; if (i >= warmup) out.push(d); } return out; };
  let resolution = Infinity;
  for (let i = 0, last = now(); i < 200000 && resolution > 0.001; i++) { const t = now(); if (t > last) { resolution = Math.min(resolution, t - last); last = t; } }

  const { keyId, raw } = m.generateFileKey();
  const key = await m.importFileKey(raw);
  const P = m.PLAIN_CHUNK_BYTES;
  const partPlainSize = 16 * P + 1; // el trozo 3 es completo y no final, como casi todos
  const plain = fill(P);
  const sealed = await m.encryptChunk(key, keyId, 0, plain, partPlainSize, 3);
  const keyImport = await timed(opts.iterations, opts.warmup, () => m.importFileKey(raw));
  const encryptChunk = await timed(opts.iterations, opts.warmup, () => m.encryptChunk(key, keyId, 0, plain, partPlainSize, 3));
  const decryptChunk = await timed(opts.iterations, opts.warmup, () => m.decryptChunk(key, keyId, 0, sealed, partPlainSize, 3));
  const twoParts = fill(2 * m.UPLOAD_PART_PLAIN_BYTES);
  const firstPart = twoParts.subarray(0, m.UPLOAD_PART_PLAIN_BYTES);
  const encryptPart = await timed(opts.partIterations, Math.ceil(opts.partIterations / 10), () => m.encryptPart(key, keyId, 0, firstPart, twoParts.length, 0));

  const streamSize = opts.streamMiB * 1024 * 1024;
  const streamCipher = await m.encryptPart(key, keyId, 0, fill(streamSize), streamSize, 0);
  const streamMBps = [];
  for (let r = 0; r <= opts.streamRepeats; r++) {
    const d = new m.CipherStreamDecryptor(key, keyId, 0, streamSize);
    const t = now(); let bytes = 0;
    for (let o = 0; o < streamCipher.length; o += 1 << 20) for (const piece of await d.push(streamCipher.subarray(o, o + (1 << 20)))) bytes += piece.length;
    d.finish();
    const ms = now() - t;
    if (r > 0) streamMBps.push(bytes / ms / 1000);
  }
  return {
    timerResolutionMs: resolution, crossOriginIsolated: globalThis.crossOriginIsolated ?? null,
    keyImport: stats(keyImport), encryptChunk: stats(encryptChunk), decryptChunk: stats(decryptChunk), encryptPart512k: stats(encryptPart),
    streamDecryptMBps: { p50: pct(streamMBps, 0.5), min: Math.min(...streamMBps) },
    sequentialDecryptMBps: P / pct(decryptChunk, 0.5) / 1000,
  };
}

// ---------- Node ----------
const rows = [];
const cipher = await import(new URL(`../../${MODULE}`, import.meta.url).href);
rows.push({ where: `Node ${process.version}`, ...(await measure({ m: cipher }, OPTS)) });

// ---------- Chrome (opcional, local) ----------
let chromeNote = null;
if (values['solo-node']) chromeNote = 'Chrome no medido (--solo-node).';
else {
  try { rows.push(...await measureChrome()); } catch (error) { chromeNote = `Chrome no medido: ${error?.message ?? error}`; }
}

async function measureChrome() {
  // Falla si no hay Chrome/ChromeDriver locales: no se descarga nada.
  const chrome = await openBenchChrome({ root: ROOT, port: Number(values.puerto), modules: { m: MODULE }, label: 'bge1-bench' });
  try {
    const out = [];
    out.push({ where: `${chrome.version} página`, ...(await chrome.inPage(measure, OPTS)) });
    out.push({ where: `${chrome.version} Worker`, ...(await chrome.inWorker(measure, OPTS)) });
    // CDP frena el hilo de la página con pausas periódicas; en Chrome 152 subtle.decrypt trabaja de forma síncrona en el hilo que llama, pero ×4
    // no cambia la mediana de un trozo (medido: ~0,11 ms con y sin ×4): no simula un equipo lento para el cifrado.
    await chrome.cdp('Emulation.setCPUThrottlingRate', { rate: 4 });
    try {
      out.push({ where: `${chrome.version} página CPU×4`, ...(await chrome.inPage(measure, OPTS)) });
      out.push({ where: `${chrome.version} Worker CPU×4`, ...(await chrome.inWorker(measure, OPTS)) });
    } finally { await chrome.cdp('Emulation.setCPUThrottlingRate', { rate: 1 }); }
    return out;
  } finally { await chrome.close(); }
}

// ---------- Tabla ----------
const ms = (s) => `${s.p50.toFixed(3)} / ${s.p95.toFixed(3)}`;
const mbps = (MBps) => `${MBps.toFixed(0)} MB/s (${(MBps * 8).toFixed(0)} Mbps)`;
const header = ['dónde', 'importar clave p50/p95 ms', 'cifrar 64 KiB p50/p95 ms', 'descifrar 64 KiB p50/p95 ms', 'cifrar 512 KiB p50/p95 ms', 'descifrado en flujo p50 (mín)', 'descifrado trozo a trozo', 'reloj', 'veredicto'];
const table = rows.map((r) => {
  const pass = r.decryptChunk.p95 < MAX_DECRYPT_P95_MS && r.streamDecryptMBps.min * 8 >= MIN_DECRYPT_MBPS && r.sequentialDecryptMBps * 8 >= MIN_DECRYPT_MBPS;
  return [r.where, ms(r.keyImport), ms(r.encryptChunk), ms(r.decryptChunk), ms(r.encryptPart512k), `${mbps(r.streamDecryptMBps.p50)} (${r.streamDecryptMBps.min.toFixed(0)})`,
    mbps(r.sequentialDecryptMBps), `${(r.timerResolutionMs * 1000).toFixed(0)} µs${r.crossOriginIsolated === false ? ' (sin aislar)' : ''}`, pass ? 'PASA' : 'NO PASA'];
});
const widths = header.map((h, i) => Math.max(h.length, ...table.map((row) => row[i].length)));
const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join(' | ');
console.log(`BGE1 · B-1 microbenchmark (local, sin red). ${iterations} iteraciones por trozo, ${OPTS.partIterations} por parte de 512 KiB, flujo de ${OPTS.streamMiB} MiB ×${OPTS.streamRepeats}.`);
console.log(line(header));
console.log(widths.map((w) => '-'.repeat(w)).join('-|-'));
for (const row of table) console.log(line(row));
console.log(`Umbrales: descifrar un trozo p95 < ${MAX_DECRYPT_P95_MS} ms; caudal de descifrado (flujo mínimo y trozo a trozo) ≥ ${MIN_DECRYPT_MBPS} Mbps (10 × ${NETWORK_MBPS} Mbps).`);
if (chromeNote) console.log(chromeNote);
