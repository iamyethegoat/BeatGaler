// Latencia del clic en Play al primer sonido, con su desglose (LAB con dobles: Cloud real + Telegram FAKE + PostgreSQL efímero; Vite dev).
// Por repetición, en un perfil de Chrome NUEVO (sin caché HTTP, IndexedDB ni caché de shaders):
//   cold        primer Play de la página recién iniciada la sesión (beat A, sin caché de audio)
//   mounted-new otro beat (B) sin caché, con la playbar ya montada
//   mounted-hit el beat A otra vez (en memoria/caché local), con la playbar ya montada
//   reload-hit  recarga con sesión recordada; primer Play de la página, beat A (caché local)
//   reload-new  recarga; primer Play de la página, beat C (sin caché de audio)
// Mide en la página (performance.now): clic → inicio del sonido (instante observado − currentTime, robusto aunque el hilo principal esté
// bloqueado), clic → evento «playing», tiempo dentro de WebGL (contexto, compilación y enlace de shaders, en total y antes del sonido),
// tareas largas tras el clic y las trazas [play-trace]. Opcional: perfil de CPU del clic al sonido (PL_PROFILE=1).
// Variables: PL_RUNS (3), PL_CPU (1; p. ej. 6 = CDP Emulation.setCPUThrottlingRate), PL_PROFILE (0), PL_SETTLE_MS (2000),
// PL_RUN_FROM (1), PL_CHROME_ARGS (argumentos extra separados por espacios, p. ej. «--disable-gpu-shader-disk-cache» o «--use-angle=swiftshader
// --enable-unsafe-swiftshader» para una GPU lenta), PL_CASES (lista separada por comas). Usa --headed: sin ventana Chrome no usa la GPU.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, createRun, requireFakeLab, localChromeOptions, sleep } from './browser-common.mjs';

const args = parseArgs();
const lab = await requireFakeLab();
Object.assign(args, localChromeOptions());
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const RUNS = num(process.env.PL_RUNS, 3);
const CPU = num(process.env.PL_CPU, 1);
const PROFILE = process.env.PL_PROFILE === '1';
const SETTLE = num(process.env.PL_SETTLE_MS, 2000);
// PL_WEB_URL: otra Web sobre el mismo LAB (p. ej. un build de producción servido con `vite preview`).
const WEB = process.env.PL_WEB_URL || null;
const CASES = new Set((process.env.PL_CASES || 'cold,mounted-new,mounted-hit,reload-hit,reload-new').split(','));
args.chromeExtraArgs = (process.env.PL_CHROME_ARGS || '').split(/\s+/).filter(Boolean);
args.out = path.join(lab.L.DEFAULT_OUT, 'play-latency');
fs.mkdirSync(args.out, { recursive: true });

const PRELOAD = `() => {
  if (window.__pl) return;
  globalThis.__BG_DIAG__ = true;
  const now = () => performance.now();
  const pl = window.__pl = { click: null, playingEvt: null, audioStart: null, gl: [], longtasks: [], traces: [] };
  const info = console.info.bind(console);
  console.info = (...a) => { try { const s = String(a[0] ?? ''); if (s.startsWith('[play-trace]')) pl.traces.push({ t: now(), s: s.slice(13, 400) }); } catch {} return info(...a); };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) pl.longtasks.push({ t: e.startTime, d: e.duration }); }).observe({ type: 'longtask', buffered: true }); } catch {}
  const wrap = (proto, name, label) => { const o = proto && proto[name]; if (!o) return; proto[name] = function (...a) { const t = now(); try { return o.apply(this, a); } finally { const d = now() - t; if (!label || label(a)) pl.gl.push({ n: name, t, d }); } }; };
  if (window.WebGL2RenderingContext) for (const n of ['compileShader', 'linkProgram', 'getShaderParameter', 'getProgramParameter', 'getExtension']) wrap(WebGL2RenderingContext.prototype, n);
  wrap(HTMLCanvasElement.prototype, 'getContext', (a) => String(a[0]).startsWith('webgl'));
  // Compilación de pared: desde que se enlaza cada programa hasta que el driver lo da por terminado (COMPLETION_STATUS_KHR = true, o
  // la lectura de LINK_STATUS, que espera a que acabe). Mide el trabajo del proceso GPU aunque ya no bloquee la página.
  const linkedAt = new WeakMap();
  pl.compile = [];
  if (window.WebGL2RenderingContext) {
    const P = WebGL2RenderingContext.prototype; const link = P.linkProgram; const param = P.getProgramParameter;
    P.linkProgram = function (prog) { linkedAt.set(prog, now()); return link.call(this, prog); };
    P.getProgramParameter = function (prog, pname) { const r = param.call(this, prog, pname); const t0 = linkedAt.get(prog); if (t0 !== undefined && (pname === 0x91B1 ? r : pname === this.LINK_STATUS)) { linkedAt.delete(prog); pl.compile.push({ t0, t1: now() }); } return r; };
  }
  document.addEventListener('click', (e) => { const t = e.target; if (t && t.closest && t.closest('[data-beat-artwork-id]') && pl.click === null) pl.click = now(); }, true);
  const sample = () => {
    const a = window.__v09Audio;
    if (pl.click !== null && a && !a.paused && a.currentTime > 0) { const s = now() - a.currentTime * 1000; if (pl.audioStart === null || s < pl.audioStart) pl.audioStart = s; }
  };
  setInterval(sample, 4);
  const hook = () => { const a = window.__v09Audio; if (a && !a.__plHooked) { a.__plHooked = true; a.addEventListener('playing', () => { if (pl.click !== null && pl.playingEvt === null) pl.playingEvt = now(); }); a.addEventListener('timeupdate', sample); } };
  setInterval(hook, 4);
}`;

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = (x) => (x == null ? null : Math.round(x));
const waitForTrue = async (fn, timeout, msg) => { const s = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - s > timeout) throw new Error('timeout: ' + msg); await sleep(25); } };
const galleryReady = (R) => waitForTrue(async () => { const g = await R.galleryState(); return g.mode === 'postgres' && g.storeStatus !== 'loading' && g.cards > 2 ? g : null; }, 90000, 'gallery con tarjetas');
// Login del diseño actual: «Continue with email» abre el formulario (el helper común espera el formulario directamente).
async function login(R, account) {
  await R.browser.url(R.POSTGRES + '/gallery');
  await waitForTrue(() => R.ex(() => {
    if (document.querySelector('#auth-login-identifier') || document.querySelector('[data-library-scroll="true"]')) return true;
    [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Continue with email')?.click();
    return false;
  }), 120000, 'formulario de login o Gallery');
  if (await R.browser.$('#auth-login-identifier').isExisting()) {
    // Dos pasos: correo y «Continue»; después la contraseña y «Log in».
    const submit = () => R.ex(() => document.querySelector('.bg-auth-form')?.requestSubmit());
    await R.browser.$('#auth-login-identifier').setValue(account.email); await submit();
    await waitForTrue(async () => (await R.browser.$('#auth-login-password').isExisting()) || null, 30000, 'campo de contraseña');
    await R.browser.$('#auth-login-password').setValue(account.password); await submit();
    await waitForTrue(async () => !(await R.browser.$('#auth-login-identifier').isExisting()), 60000, 'login');
  }
}
const throttle = async (R) => { if (CPU > 1) await R.cdp('Emulation.setCPUThrottlingRate', { rate: CPU }); };

function summarizeProfile(p) {
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const self = new Map();
  const dt = p.timeDeltas; let total = 0;
  p.samples.forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const key = `${f.functionName || '(anon)'} ${f.url.replace(/^.*\//, '').replace(/\?.*$/, '')}:${f.lineNumber + 1}`; const d = (dt[i + 1] ?? 0) / 1000; total += d; self.set(key, (self.get(key) || 0) + d); });
  return { totalMs: r1(total), top: [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => [k, r1(v)]) };
}

async function playAndMeasure(R, id, label) {
  await sleep(SETTLE);
  await R.ex(() => { const pl = window.__pl; pl.click = null; pl.playingEvt = null; pl.audioStart = null; pl.glassAt = null; pl.mark = performance.now(); });
  if (PROFILE) { await R.cdp('Profiler.enable'); await R.cdp('Profiler.setSamplingInterval', { interval: 200 }); await R.cdp('Profiler.start'); }
  await (await R.browser.$(`[data-beat-card-id="${id}"] [data-beat-artwork-id]`)).click();
  await waitForTrue(() => R.ex(() => window.__pl.audioStart !== null && window.__pl.playingEvt !== null), 120000, `sonido tras play (${label})`);
  // El vidrio de la playbar (WebGL) listo, o su vidrio CSS de respaldo: así cada caso empieza sin una compilación en curso.
  await waitForTrue(() => R.ex(() => { const s = document.querySelector('.bg-playbar')?.dataset.studioMaterial; if (s && window.__pl.glassAt == null) window.__pl.glassAt = performance.now(); return Boolean(s); }), 120000, `vidrio de la playbar (${label})`);
  await sleep(300);
  const profile = PROFILE ? summarizeProfile((await R.cdp('Profiler.stop')).profile) : null;
  const d = await R.ex(() => {
    const pl = window.__pl; const c = pl.click;
    const gl = pl.gl.filter((g) => g.t >= pl.mark);
    const glBefore = gl.filter((g) => g.t < pl.audioStart);
    const sum = (l) => l.reduce((n, g) => n + g.d, 0);
    return {
      glassReadyMs: pl.glassAt - c, glass: document.querySelector('.bg-playbar')?.dataset.studioMaterial ?? null,
      soundMs: pl.audioStart - c, playingEvtMs: pl.playingEvt - c,
      compileWallMs: (() => { const c = pl.compile.filter((x) => x.t0 >= pl.mark); return c.length ? Math.max(...c.map((x) => x.t1)) - Math.min(...c.map((x) => x.t0)) : null; })(),
      glMs: sum(gl), glBeforeSoundMs: sum(glBefore), glCalls: gl.length, glFirstAtMs: gl.length ? gl[0].t - c : null,
      glTop: gl.sort((a, b) => b.d - a.d).slice(0, 4).map((g) => `${g.n}@${Math.round(g.t - c)}+${Math.round(g.d)}`),
      longtasks: pl.longtasks.filter((l) => l.t + l.d >= c).map((l) => `${Math.round(l.t - c)}+${Math.round(l.d)}`),
      // Informe de rendimiento de la app (perfMonitor): la última reproducción (concesión, modo, prefijo, primer append, «playing»).
      perfPlay: (() => { try { const r = JSON.parse(localStorage.getItem('beatgaler:perf-report:v1') || 'null'); return r && r.plays ? r.plays[r.plays.length - 1] : null; } catch { return null; } })(),
      traces: pl.traces.filter((x) => x.t >= c).map((x) => `${Math.round(x.t - c)} ${x.s.replace(/"(t_epoch_ms|t_perf_ms|epoch_ms|perf_ms)":[0-9.]+,?/g, '')}`).slice(0, 40),
    };
  });
  await R.ex(() => { window.__v09Audio?.pause(); });
  const row = { case: label, beat: id, soundMs: r1(d.soundMs), playingEvtMs: r1(d.playingEvtMs), compileWallMs: r1(d.compileWallMs), glassReadyMs: r1(d.glassReadyMs), glass: d.glass, glMs: r1(d.glMs), glBeforeSoundMs: r1(d.glBeforeSoundMs), glCalls: d.glCalls, glFirstAtMs: r1(d.glFirstAtMs), glTop: d.glTop, perfPlay: d.perfPlay, longtasks: d.longtasks, traces: d.traces, profile };
  console.log('CASE ' + JSON.stringify({ case: label, soundMs: row.soundMs, playingEvtMs: row.playingEvtMs, compileWallMs: row.compileWallMs, glassReadyMs: row.glassReadyMs, glass: row.glass, glMs: row.glMs, glBeforeSoundMs: row.glBeforeSoundMs, glFirstAtMs: row.glFirstAtMs, perfPlay: d.perfPlay, longtasks: d.longtasks.slice(0, 6) }));
  return row;
}

const rows = [];
const FROM = num(process.env.PL_RUN_FROM, 1); // elige otros beats (A, B y C dependen del número de repetición)
for (let i = FROM; i < FROM + RUNS; i++) {
  const kind = `play-latency-${Date.now()}-${i}`; // perfil siempre nuevo: un Chrome anterior puede retener el suyo
  const dir = path.join(lab.L.STATE_DIR, `${kind}-chrome-profile`);
  const removeProfile = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* retenido: lo limpia lab.cjs down */ } };
  const step = (what) => console.log(`STEP run ${i} ${what}`);
  step('chrome');
  const R = await createRun({ kind, args });
  if (!R) throw new Error('no se pudo abrir Chrome');
  if (WEB) R.POSTGRES = WEB;
  try {
    await R.browser.scriptAddPreloadScript({ functionDeclaration: PRELOAD });
    step('login'); await login(R, lab.cfg.account);
    step('gallery'); await galleryReady(R); await R.installAudioCapture(); await throttle(R);
    const ids = await R.ex(() => [...document.querySelectorAll('[data-beat-card-id]')].map((e) => e.getAttribute('data-beat-card-id')));
    const [A, B, C] = [ids[(i * 3) % ids.length], ids[(i * 3 + 1) % ids.length], ids[(i * 3 + 2) % ids.length]];
    const go = async (label, id) => { if (CASES.has(label)) rows.push({ run: i, ...(await playAndMeasure(R, id, label)) }); };
    await go('cold', A);
    await go('mounted-new', B);
    await go('mounted-hit', A);
    for (const [label, id] of [['reload-hit', A], ['reload-new', C]]) {
      if (!CASES.has(label)) continue;
      await R.browser.url(R.POSTGRES + '/gallery'); await galleryReady(R); await R.installAudioCapture(); await throttle(R);
      await go(label, id);
    }
  } catch (e) { console.log('FAIL run ' + i + ' ' + String(e && e.message).slice(0, 300)); await R.shot('fail-' + i); }
  await R.finish(); await sleep(400);
  removeProfile();
}

const table = {};
for (const c of CASES) {
  const l = rows.filter((r) => r.case === c);
  table[c] = { n: l.length, soundMs: median(l.map((r) => r.soundMs)), playingEvtMs: median(l.map((r) => r.playingEvtMs)), glBeforeSoundMs: median(l.map((r) => r.glBeforeSoundMs)), compileWallMs: median(l.map((r) => r.compileWallMs).filter((x) => x != null)), glassReadyMs: median(l.map((r) => r.glassReadyMs)), glMs: median(l.map((r) => r.glMs)), values: l.map((r) => r.soundMs) };
}
const file = path.join(args.out, `play-latency-cpu${CPU}${args.chromeExtraArgs.length ? '-' + args.chromeExtraArgs.join('').replace(/[^a-z0-9]+/gi, '_').slice(0, 40) : ''}-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify({ label: 'LAB con dobles (Telegram FAKE, Vite dev): no es latencia de producción', cpu: CPU, chromeArgs: args.chromeExtraArgs, table, rows }, null, 2));
for (const [c, s] of Object.entries(table)) console.log(`TABLE ${c.padEnd(12)} n=${s.n} sonido=${s.soundMs}ms playing=${s.playingEvtMs}ms webglAntesDelSonido=${s.glBeforeSoundMs}ms webglTotal=${s.glMs}ms compilacion=${s.compileWallMs}ms vidrioListo=${s.glassReadyMs}ms valores=${JSON.stringify(s.values)}`);
console.log('OUT ' + file);
