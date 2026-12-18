// Ola 2 · B-2 — ¿el cifrado BGE1 retrasa la reproducción? (gate G-ENC, DISENO-OLA2 §2 «Benchmark plan»). Solo local: ni Telegram ni Cloud.
// Compara lo que reciben hoy los usuarios (claro, sub-lecturas en serie) con BGE1 sobre el reparto corregido (sub-lecturas en paralelo y lecturas
// en trozos enteros) y separa los dos efectos con un tercer brazo (claro en paralelo). DirectPort falso con red simulada, en Chrome local
// (página; --worker para un Worker). El lector cifrado es el prototipo W4 de este archivo (fuera de src/). Uso y reglas: --help
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openBenchChrome } from './bench-chrome.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODULES = { cipher: 'src/features/library/catalog/catalogFileCipher.ts', stream: 'src/features/library/catalog/catalogStreamSource.ts' };
const FILE_BYTES = 6_000_000; // tamaño de un MP3 (~6 MB), sin alinear a nada: el último trozo cifrado es corto
const HELP = `B-2 · ¿el cifrado BGE1 retrasa la reproducción? (gate G-ENC; DISENO-OLA2 §2 «Benchmark plan»). Solo local, sin Telegram ni Cloud.

Uso: node scripts/bench/encryption-playback.mjs [opciones]
  --repeticiones N  muestras por brazo en (a), (b) y (e) (defecto 50; mínimo 20)
  --completas N     muestras por brazo en (c) (defecto 5; mínimo 3)
  --perfiles L      redes simuladas «Mbps/RTT ms» separadas por comas (defecto 20/80,5/150)
  --semilla N       semilla de los saltos de (b) (defecto 1)
  --puerto N        puerto local de Vite (defecto 5182)
  --salida F        guarda las muestras en bruto en F (JSON)
  --worker          ejecuta en un Worker (donde el diseño descifra) y no en la página; solo con el equipo en reposo (ver «ruido»)
  -h, --help        esta ayuda
Requiere Chrome y ChromeDriver locales (scripts/catalog-lab/browser-common.mjs). Con los valores por defecto tarda unos 10 minutos.

Brazos, sobre un archivo aleatorio de ${FILE_BYTES.toLocaleString('es')} bytes (en claro y cifrado BGE1) servido desde memoria por un DirectPort falso:
  claro           lo de hoy: el puerto alinea el inicio a 4 KiB y el Worker parte cada lectura en getFile de tamaño potencia de dos
                  (≤ 512 KiB) que no cruzan un límite de 1 MiB, uno tras otro; Telegram devuelve \`limit\` bytes (webTransport.worker.ts).
  claro-paralelo  el mismo reparto con los getFile de cada lectura en vuelo a la vez (arreglo de W2, vale también sin cifrar).
  bge1            BGE1 con los arreglos: getFile en paralelo; lecturas en trozos enteros que acaban en un límite de trozo; primera lectura y
                  prefijo de 2 trozos (131.040 B de datos, 128 KiB en la red). Lector prototipo W4: plainRangeToCipherRange +
                  CipherStreamDecryptor, que descifra cada respuesta en cuanto llega (en una microtarea: el Worker ya pidió la siguiente).
Red simulada: cada respuesta (un mensaje MTProto) sale tras el RTT y ocupa el enlace bytes / caudal; el enlace sirve las respuestas en
orden, así que las peticiones en paralelo comparten el caudal. Los tres brazos se intercalan en orden rotado.

Escenarios:
  (a) primer audio sin prefijo: claro 131.072 B; bge1 2 trozos. bge1 incluye importar la clave.
  (b) salto: primeros 64 KiB de datos desde un desplazamiento aleatorio, el mismo en los tres brazos. Saltos estratificados (uno en cada
      tramo igual del archivo): la parte que cruza un límite de 1 MiB, que decide el p95, es la del archivo y no la de la suerte.
  (e) Siguiente con el prefijo en caché: la lectura que sigue al prefijo (claro 256 KiB desde 131.072; bge1 4 trozos desde el trozo 2).
      bge1 incluye importar la clave.
  (c) lectura completa con feedStream (catalogStreamSource.ts, el código real): claro 128 KiB, 256 KiB … 2 MiB; bge1 2, 4 … 32 trozos.
  (d) coste del descifrado en bge1: JS síncrono en el hilo, espera a WebCrypto y cola tras el último byte de red.

Reglas (red falsa, sin Mann-Whitney: esa cláusula es para B-3 con red real):
  efecto   Δp50 ≤ 10 ms y Δp95 ≤ 25 ms (umbrales del diseño para el primer audio).
  encargo  Δp95 < máx(5 ms, 5 % del p95 de referencia).
  caudal   (c) el caudal baja como mucho un 3 %.      (d) el descifrado va al menos 10 veces más rápido que la red.
La pregunta del gate es bge1 frente a claro (hoy). Se muestran también bge1 − claro-paralelo (solo el cifrado) y claro-paralelo − claro
(solo el reparto).

Por defecto corre en el hilo principal de la página: con el equipo cargado, Chrome atiende tarde el hilo de un Worker (decenas de ms) y ese
ruido taparía las diferencias. subtle.decrypt trabaja de forma síncrona en el hilo que llama en los dos sitios. «Ruido» = retraso de cada
llegada simulada sobre la prevista; si su p95 no es pequeño frente a las Δ, las cifras no sirven.`;

const { values } = parseArgs({ options: {
  help: { type: 'boolean', short: 'h', default: false },
  repeticiones: { type: 'string', default: '50' }, completas: { type: 'string', default: '5' },
  perfiles: { type: 'string', default: '20/80,5/150' }, semilla: { type: 'string', default: '1' },
  puerto: { type: 'string', default: '5182' }, salida: { type: 'string' }, worker: { type: 'boolean', default: false },
} });
if (values.help) { console.log(HELP); process.exit(0); }
const reps = Number(values.repeticiones), fullReps = Number(values.completas), seed = Number(values.semilla);
if (!Number.isInteger(reps) || reps < 20) throw new Error('--repeticiones debe ser un entero ≥ 20');
if (!Number.isInteger(fullReps) || fullReps < 3) throw new Error('--completas debe ser un entero ≥ 3');
if (!Number.isInteger(seed)) throw new Error('--semilla debe ser un entero');
const profiles = values.perfiles.split(',').map((p) => {
  const [mbps, rttMs] = p.split('/').map(Number);
  if (!(mbps > 0 && rttMs >= 0)) throw new Error(`perfil inválido: ${p} (se espera Mbps/RTT ms)`);
  return { mbps, rttMs, label: `${mbps} Mbps · ${rttMs} ms` };
});

// Se ejecuta en la página o en un Worker de Chrome y se envía como texto: sin referencias externas. `mods` = { cipher, stream }, del repositorio.
async function benchPlayback({ cipher: c, stream: s }, o) {
  const now = () => performance.now();
  const P = c.PLAIN_CHUNK_BYTES, PREFIX = 2 * P; // PREFIX = PREFIX_BYTES de catalogPrefixCache (dos trozos BGE1: 131.040 bytes en claro)
  const size = o.fileBytes;
  let state = o.seed >>> 0; // mulberry32: los mismos saltos en cada ejecución, perfil y brazo
  const random = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const plain = new Uint8Array(size);
  for (let i = 0; i < size; i += 65536) crypto.getRandomValues(plain.subarray(i, Math.min(size, i + 65536)));
  const { keyId, raw } = c.generateFileKey();
  const cachedKey = await c.importFileKey(raw); // (b) y (c): la clave ya está en la caché del Worker
  const sealed = await c.encryptPart(cachedKey, keyId, 0, plain, size, 0);
  const lateMs = []; // retraso de cada llegada sobre la prevista: el ruido de la propia simulación

  // Espera precisa: setTimeout hasta 25 ms antes (en Windows los temporizadores largos van a saltos de ~16 ms) y el resto cediendo el hilo con
  // MessageChannel. El hilo sigue atendiendo los descifrados mientras espera.
  const waitUntil = async (due) => {
    const coarse = due - now() - 25;
    if (coarse > 0) await new Promise((resolve) => setTimeout(resolve, coarse));
    const ch = new MessageChannel();
    await new Promise((resolve) => { ch.port1.onmessage = () => (now() >= due ? resolve() : ch.port2.postMessage(0)); ch.port2.postMessage(0); });
    ch.port1.close();
  };
  // Red simulada: cada respuesta (un mensaje MTProto, entero) sale tras el RTT y ocupa el enlace bytes/caudal; el enlace sirve las respuestas en
  // orden de petición, así que las peticiones en paralelo comparten el caudal.
  const network = () => {
    let linkFree = 0;
    const net = { requests: 0, wireBytes: 0, async getFile(object, pos, limit) {
      const issued = now();
      const bytes = object.slice(pos, Math.min(object.length, pos + limit)); // Telegram devuelve `limit` bytes (menos al final del objeto)
      net.requests++; net.wireBytes += bytes.length;
      const due = Math.max(issued + o.profile.rttMs, linkFree) + (bytes.length * 8) / (o.profile.mbps * 1000);
      linkFree = due;
      await waitUntil(due);
      lateMs.push(now() - due);
      return bytes;
    } };
    return net;
  };

  // El reparto de webTransport.worker.ts (catalogRead): cada sub-lectura es UN getFile con `limit` potencia de dos (≤ 512 KiB) que no cruza un
  // límite de 1 MiB, y el Worker se queda con `sub` bytes. Hoy van una tras otra; `parallel` las pone todas en vuelo (arreglo de W2). Las
  // respuestas se entregan en orden.
  async function workerRead(net, object, offset, length, onPart, parallel) {
    const subs = [];
    for (let got = 0; got < length;) {
      const pos = offset + got, remain = length - got, boundary = (Math.floor(pos / 1048576) + 1) * 1048576;
      let chunk = 4096; while (chunk < Math.min(524288, remain)) chunk *= 2;
      while (chunk > 4096 && pos + chunk > boundary) chunk /= 2;
      subs.push({ pos, chunk, sub: Math.min(remain, chunk) });
      got += Math.min(remain, chunk);
    }
    const fetchSub = (x) => net.getFile(object, x.pos, x.chunk).then((bytes) => {
      if (bytes.length < x.sub) throw new Error(`lectura corta en ${x.pos}`);
      return bytes.subarray(0, x.sub);
    });
    const inFlight = parallel ? subs.map(fetchSub) : null;
    for (let i = 0; i < subs.length; i++) onPart(await (inFlight ? inFlight[i] : fetchSub(subs[i])));
  }

  // Brazos en claro: catalogDirectPort.read (inicio alineado a 4 KiB y recorte) sobre el Worker. Lecturas ≤ 16 MiB: una llamada al Worker.
  async function readPlain(net, offset, length, parallel) {
    const position = Math.floor(offset / 4096) * 4096, skip = offset - position;
    const out = new Uint8Array(skip + length); let at = 0;
    await workerRead(net, plain, position, skip + length, (part) => { out.set(part, at); at += part.length; }, parallel);
    return out.subarray(skip);
  }

  // Brazo BGE1, lector prototipo W4: el rango de datos se lleva a trozos enteros (alineados a 64 KiB: el puerto no recorta) y se lee con el Worker
  // en paralelo; cada respuesta pasa al descifrador en cuanto llega, en una microtarea (en Chrome 152 subtle.decrypt trabaja de forma síncrona en
  // el hilo que llama, ~0,11 ms por trozo: hacerlo antes de pedir la siguiente retrasaría cada petición).
  // `cost`: JS síncrono en push() (hilo), de push() a sus datos (WebCrypto) y del último byte de red a los datos listos (cola).
  async function readSealed(net, key, offset, length, cost) {
    const d = new c.CipherStreamDecryptor(key, keyId, 0, size, offset, length);
    const out = new Uint8Array(length); let at = 0, lastByte = 0, ready = Promise.resolve();
    const decrypt = (part) => {
      const t = now(); const opened = d.push(part); cost.threadMs += now() - t; cost.cipherBytes += part.length;
      opened.then(() => { cost.cryptoMs += now() - t; }, () => {});
      return opened;
    };
    await workerRead(net, sealed, d.range.cipherOffset, d.range.cipherLength, (part) => {
      lastByte = now();
      const opened = Promise.resolve().then(() => decrypt(part));
      ready = ready.then(() => opened).then((pieces) => { for (const piece of pieces) { out.set(piece, at); at += piece.length; } });
    }, true);
    await ready;
    d.finish();
    cost.tailMs += now() - lastByte;
    if (at !== length) throw new Error(`BGE1: ${at} de ${length} bytes`);
    return out;
  }

  const check = (bytes, offset) => { for (let i = 0; i < bytes.length; i++) if (bytes[i] !== plain[offset + i]) throw new Error(`bytes distintos en ${offset + i}`); };
  const newCost = () => ({ threadMs: 0, cryptoMs: 0, tailMs: 0, cipherBytes: 0 });
  // Lectura cronometrada; la comprobación de los bytes queda fuera del tiempo.
  const timed = async (read, offset) => {
    const net = network(), cost = newCost(); const t = now();
    const out = await read(net, cost); const ms = now() - t;
    check(out, offset);
    return { ms, net, cost };
  };
  // Primera lectura de un archivo en esta sesión: la clave aún no está en la caché del Worker (se importa dentro del tiempo, antes de leer).
  const sealedFirst = (offset, length) => () => timed(async (net, cost) => readSealed(net, await c.importFileKey(raw), offset, length, cost), offset);
  const plainAt = (offset, length) => ({
    claro: () => timed((net) => readPlain(net, offset, length, false), offset),
    'claro-paralelo': () => timed((net) => readPlain(net, offset, length, true), offset),
  });
  let plan;
  if (o.group === 'arranque') plan = { ...plainAt(0, PREFIX), bge1: sealedFirst(0, 2 * P) };
  else if (o.group === 'siguiente') plan = { ...plainAt(PREFIX, 2 * PREFIX), bge1: sealedFirst(2 * P, 4 * P) }; // la lectura que sigue al prefijo
  else if (o.group === 'salto') {
    // Saltos estratificados (uno al azar en cada tramo igual del archivo): la proporción de lecturas que cruzan un límite de 1 MiB es la del
    // archivo; con saltos libres el p95 de cada brazo cae a un lado u otro de ese borde según la semilla.
    const count = o.warmup + o.reps, span = size - 65536 + 1;
    const offsets = Array.from({ length: count }, (_, i) => Math.floor(((i + random()) * span) / count));
    plan = {
      claro: (i) => timed((net) => readPlain(net, offsets[i], 65536, false), offsets[i]),
      'claro-paralelo': (i) => timed((net) => readPlain(net, offsets[i], 65536, true), offsets[i]),
      bge1: (i) => timed((net, cost) => readSealed(net, cachedKey, offsets[i], 65536, cost), offsets[i]),
    };
  } else if (o.group === 'completa') {
    // feedStream real con un sumidero que solo guarda los trozos (sin MSE ni hash: iguales en los tres brazos).
    const feed = (read, schedule) => async () => {
      const net = network(), cost = newCost(), pieces = [];
      const sink = { append: async (b) => { pieces.push(b); }, end: async () => {}, fail: () => {} };
      const t = now();
      await s.feedStream({ size, fileSha256: null, prefix: null, sink, signal: new AbortController().signal, read: (off, len) => read(net, off, len, cost), ...schedule });
      const ms = now() - t;
      let at = 0; for (const piece of pieces) { check(piece, at); at += piece.length; }
      if (at !== size) throw new Error(`lectura completa: ${at} de ${size}`);
      return { ms, net, cost };
    };
    plan = {
      claro: feed((net, off, len) => readPlain(net, off, len, false), {}),
      'claro-paralelo': feed((net, off, len) => readPlain(net, off, len, true), {}),
      bge1: feed((net, off, len, cost) => readSealed(net, cachedKey, off, len, cost), { firstBytes: 2 * P, chunkBytes: 4 * P, maxChunkBytes: 32 * P }),
    };
  } else throw new Error(`grupo desconocido: ${o.group}`);

  const names = Object.keys(plan), arms = {};
  for (let i = 0; i < o.warmup + o.reps; i++) {
    for (let j = 0; j < names.length; j++) {
      const name = names[(i + j) % names.length]; // orden rotado: ningún brazo va siempre primero
      const { ms, net, cost } = await plan[name](i);
      if (i < o.warmup) continue;
      const a = (arms[name] ??= { ms: [], wireBytes: [], requests: [], threadMs: [], cryptoMs: [], tailMs: [], cipherBytes: [] });
      a.ms.push(ms); a.wireBytes.push(net.wireBytes); a.requests.push(net.requests);
      if (cost.cipherBytes) { a.threadMs.push(cost.threadMs); a.cryptoMs.push(cost.cryptoMs); a.tailMs.push(cost.tailMs); a.cipherBytes.push(cost.cipherBytes); }
    }
  }
  return { arms, lateMs, env: { crossOriginIsolated: globalThis.crossOriginIsolated, cores: navigator.hardwareConcurrency, plainBytes: size, cipherBytes: sealed.length } };
}

// ---------- Ejecución ----------
const GROUPS = ['arranque', 'salto', 'siguiente', 'completa'];
const chrome = await openBenchChrome({ root: ROOT, port: Number(values.puerto), modules: MODULES, label: 'bge1-b2', scriptTimeoutMs: 3_600_000 });
const where = values.worker ? 'Worker' : 'página';
console.log(`BGE1 · B-2 en ${chrome.version} (${where}): ${reps} muestras por brazo en (a), (b) y (e); ${fullReps} en (c).`);
const runs = [];
try {
  for (const profile of profiles) for (const group of GROUPS) {
    const started = Date.now(), full = group === 'completa';
    const opts = { group, profile, reps: full ? fullReps : reps, warmup: full ? 1 : 5, fileBytes: FILE_BYTES, seed };
    const result = await (values.worker ? chrome.inWorker(benchPlayback, opts) : chrome.inPage(benchPlayback, opts));
    runs.push({ profile, group, ...result });
    console.log(`  ${profile.label} · ${group}: ${Math.round((Date.now() - started) / 1000)} s`);
  }
} finally { await chrome.close(); }
if (values.salida) fs.writeFileSync(values.salida, JSON.stringify({ when: new Date().toISOString(), chrome: chrome.version, where, reps, fullReps, seed, fileBytes: FILE_BYTES, runs }));

// ---------- Estadística y reglas ----------
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const stat = (xs) => ({ p50: pct(xs, 0.5), p95: pct(xs, 0.95) });
const RULES = {
  efecto: (base, arm) => arm.p50 - base.p50 <= 10 && arm.p95 - base.p95 <= 25,
  encargo: (base, arm) => arm.p95 - base.p95 < Math.max(5, 0.05 * base.p95),
  caudal: (base, arm) => 1 - base.p50 / arm.p50 <= 0.03,
};
const TITLES = { arranque: '(a) primer audio sin prefijo', salto: '(b) salto: primeros 64 KiB', siguiente: '(e) Siguiente, prefijo en caché', completa: '(c) lectura completa (feedStream)' };
const ARM_LABELS = { claro: 'claro (hoy)', 'claro-paralelo': 'claro, getFile en paralelo', bge1: 'BGE1 con los arreglos' };
// [brazo, referencia, etiqueta, ¿es la pregunta del gate?]
const COMPARISONS = [['bge1', 'claro', 'BGE1 − claro de hoy (gate)', true], ['bge1', 'claro-paralelo', 'BGE1 − claro en paralelo (solo cifrado)', false],
  ['claro-paralelo', 'claro', 'claro en paralelo − claro de hoy (solo reparto)', false]];

// ---------- Tablas ----------
const f1 = (x) => x.toFixed(1);
const sgn = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}`;
const verdict = (ok) => (ok == null ? '—' : ok ? 'PASA' : 'NO PASA');
const wire = (a) => `${Math.round(pct(a.wireBytes, 0.5) / 1024)} KiB / ${pct(a.requests, 0.5)}`;
function printTable(header, rows) {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join(' | ');
  console.log(line(header)); console.log(widths.map((w) => '-'.repeat(w)).join('-|-'));
  for (const r of rows) console.log(line(r));
}

const armRows = [], compareRows = [], costRows = [], gate = [];
for (const run of runs) {
  const title = TITLES[run.group], full = run.group === 'completa', st = {};
  for (const [key, label] of Object.entries(ARM_LABELS)) {
    st[key] = stat(run.arms[key].ms);
    armRows.push([key === 'claro' ? run.profile.label : '', key === 'claro' ? title : '', label, f1(st[key].p50), f1(st[key].p95), wire(run.arms[key])]);
  }
  for (const [arm, base, label, isGate] of COMPARISONS) {
    const a = st[arm], b = st[base];
    const result = full ? { caudal: RULES.caudal(b, a) } : { efecto: RULES.efecto(b, a), encargo: RULES.encargo(b, a) };
    compareRows.push([run.profile.label, title.slice(0, 3), label, sgn(a.p50 - b.p50), sgn(a.p95 - b.p95), verdict(result.efecto), verdict(result.encargo),
      full ? `${sgn(-100 * (1 - b.p50 / a.p50))} % ${verdict(result.caudal)}` : '—']);
    if (isGate) gate.push({ where: `${run.profile.label} · ${title.slice(0, 3)}`, dp50: a.p50 - b.p50, dp95: a.p95 - b.p95, ...result });
  }
  const arm = run.arms.bge1;
  const mbps = arm.cipherBytes.map((bytes, i) => (bytes * 8) / (arm.cryptoMs[i] * 1000)); // Mbps de descifrado por operación
  const tail = stat(arm.tailMs), ratio = pct(mbps, 0.5) / run.profile.mbps;
  costRows.push([run.profile.label, title.slice(0, 3), pct(arm.threadMs, 0.5).toFixed(3), pct(arm.cryptoMs, 0.5).toFixed(3), `${tail.p50.toFixed(3)} / ${tail.p95.toFixed(3)}`,
    `${(pct(mbps, 0.5) / 8).toFixed(0)} MB/s (×${ratio.toFixed(0)})`, full ? verdict(ratio >= 10) : '—']);
  if (full) gate.push({ where: `${run.profile.label} · (d)`, decrypt: ratio >= 10 });
}
const late = runs.flatMap((r) => r.lateMs), env = runs[0].env;
console.log(`\nArchivo: ${env.plainBytes} B en claro, ${env.cipherBytes} B cifrado. Origen aislado: ${env.crossOriginIsolated}; ${env.cores} hilos lógicos; ejecución en ${where}.`);
console.log(`Ruido de la simulación (retraso de cada llegada sobre la prevista): p50 ${pct(late, 0.5).toFixed(3)} ms, p95 ${pct(late, 0.95).toFixed(3)} ms, máx ${Math.max(...late).toFixed(2)} ms.`);
console.log('\nBrazos (ms). Red = KiB recibidos / peticiones getFile (mediana).');
printTable(['perfil', 'escenario', 'brazo', 'p50', 'p95', 'red'], armRows);
console.log('\nComparaciones (ms). efecto: Δp50 ≤ 10 y Δp95 ≤ 25 · encargo: Δp95 < máx(5 ms, 5 % del p95 de referencia) · caudal (c): baja ≤ 3 %.');
printTable(['perfil', 'esc.', 'comparación', 'Δp50', 'Δp95', 'efecto', 'encargo', 'caudal'], compareRows);
console.log(`\n(d) Descifrado en bge1, mediana por operación (ms): hilo = JS síncrono en push() en el hilo que lee (${where}); WebCrypto = de push() a sus datos; cola = del último byte de red a los datos listos.`);
printTable(['perfil', 'esc.', 'hilo', 'WebCrypto', 'cola p50 / p95', 'descifrado (× red)', '≥ 10× red'], costRows);

// Una regla falla si falla en (a), (b) o (e), o si fallan el caudal de (c) o el descifrado de (d) (comunes a las dos reglas).
const fails = (rule) => gate.filter((g) => g[rule] === false || g.caudal === false || g.decrypt === false).map((g) => g.where);
const latency = gate.filter((g) => g.efecto !== undefined);
console.log('\nG-ENC · B-2: BGE1 con los arreglos frente a lo que reciben hoy los usuarios (claro).');
console.log(`  Mayor Δ en (a), (b) y (e): Δp50 ${sgn(Math.max(...latency.map((g) => g.dp50)))} ms, Δp95 ${sgn(Math.max(...latency.map((g) => g.dp95)))} ms.`);
for (const rule of ['efecto', 'encargo']) {
  const bad = fails(rule);
  console.log(`  Regla ${rule} (con el caudal de (c) y el descifrado de (d)): ${bad.length ? `NO PASA en ${bad.join(', ')}` : 'PASA'}`);
}
const answer = (rule) => (fails(rule).length ? 'SÍ' : 'NO');
console.log(`Con los arreglos, ¿el cifrado añade un retraso por encima de los umbrales frente a hoy? ${answer('efecto')} con la regla de efecto; ${answer('encargo')} con la del encargo.`);
