// B1 (Ola 3, puerta G-SHARE en LAB) — Quick Packs y enlaces de punta a punta contra el LAB REAL (Telegram de pruebas: Bot20, MASTER de prueba y
// el cajón del LAB). El dueño crea un pack y un enlace en la Web; un visitante SIN cuenta los abre en un perfil de Chrome nuevo, escucha, busca,
// descarga y se cuentan plays y downloads. Chrome aislado; no borra nada en el almacenamiento.
// Chrome emulado NO es un teléfono: no reproduce Safari, ManagedMediaSource, el tacto real, la barra del navegador ni la red móvil.
//   node scripts/catalog-lab/probe-share-real.mjs --phase owner-create
//   node scripts/catalog-lab/probe-share-real.mjs --phase visitor --target packDl|packNoDl|link --view mobile|desktop [--expect gone]
//   node scripts/catalog-lab/probe-share-real.mjs --phase owner-check|owner-off --target packDl
// El LAB real tiene un solo bot: entre el dueño y los visitantes, `real-bot-role.cjs VISITOR` + `real-drawers.cjs monitor --apply`.
// Las direcciones creadas quedan en <LAB_STATE_DIR>/share.json (ignorado por Git; un token de enlace del LAB, que muere con su base).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cardActions, parseArgs, createRun, localChromeOptions } from './browser-common.mjs';

const args = parseArgs();
const arg = (k, d = null) => { const i = args.rest.indexOf(k); return i >= 0 ? args.rest[i + 1] : d; };
const phase = arg('--phase', 'owner-create');
const view = arg('--view', 'desktop');
const target = arg('--target', 'packDl');
const expect = arg('--expect', null);
const visitor = phase === 'visitor';
Object.assign(args, localChromeOptions()); // driver y Chrome locales: no se descarga nada
if (visitor) {
  process.env.LAB_PROFILE_TAG = `${target}-${view}-${Date.now()}`; // un perfil nuevo por visita: sin cuenta, sin caché
  if (view === 'mobile') args.chromeExtraArgs = ['--window-size=390,844'];
}
const R = await createRun({ kind: visitor ? 'share-visitor' : 'share-owner', args });
if (!R) process.exit(0);
const { rec, ex, shot, waitFor, login, galleryState, typeSearch, browser, POSTGRES, cfg, sleep, L } = R;
const SHARE_FILE = L.statePath('share.json');
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const NAMES = ['E72 Beat A', 'E72 Beat B', 'E72 Beat C'];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const api = (p, init) => ex(async (p0, i0) => { const r = await fetch('/beatgaler-api/catalog/v1' + p0, { credentials: 'include', headers: { 'X-BeatGaler-Client': 'web' }, ...(i0 || {}) }); return { status: r.status, body: await r.json().catch(() => null) }; }, p, init || null);
const press = (label) => ex((t) => { const b = [...document.querySelectorAll('button')].find((x) => (x.textContent.trim() === t || x.getAttribute('aria-label') === t) && !x.disabled && x.offsetParent !== null); b?.click(); return Boolean(b); }, label);
const setField = (ariaOrPlaceholder, value) => ex((k, v) => { const i = [...document.querySelectorAll('input')].find((e) => e.offsetParent !== null && (e.getAttribute('aria-label') === k || e.placeholder === k)); if (!i) return false; i.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, v); i.dispatchEvent(new Event('input', { bubbles: true })); return true; }, ariaOrPlaceholder, value);
const openGallery = async () => { await login(POSTGRES, cfg.account); await waitFor(async () => { const g = await galleryState(); return g.mode === 'postgres' && g.storeStatus !== 'loading' ? g : null; }, { timeout: Number(process.env.LAB_GALLERY_TIMEOUT_MS) || 120000, msg: 'gallery' }); await sleep(1500); };
const shares = async () => (await api('/shares')).body || {};
const packUrl = () => ex(() => document.querySelector('.bgo-url span')?.textContent || null);
const dump = () => ex(() => ({ buttons: [...document.querySelectorAll('button')].filter((e) => e.offsetParent !== null).map((e) => (e.getAttribute('aria-label') || e.textContent.trim()).slice(0, 30)).filter(Boolean).slice(0, 50), notice: document.querySelector('.bg-catalog-notice')?.textContent || null }));

// ---- Etiquetas ID3v2 y ZIP sin compresión, leídos aquí (fuera de la página) ----
function id3Of(buf) {
  if (!(buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)) return { bytes: 0, frames: {} };
  const major = buf[3]; const safe = (o) => ((buf[o] & 127) << 21) | ((buf[o + 1] & 127) << 14) | ((buf[o + 2] & 127) << 7) | (buf[o + 3] & 127);
  const size = safe(6); const end = 10 + size; const frames = {};
  for (let at = 10; at + 10 <= end;) {
    const id = buf.toString('latin1', at, at + 4); if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const len = major >= 4 ? safe(at + 4) : buf.readUInt32BE(at + 4); const body = buf.subarray(at + 10, at + 10 + len);
    if (id[0] === 'T') { const enc = body[0]; const raw = body.subarray(1); frames[id] = (enc === 1 || enc === 2 ? new TextDecoder(enc === 1 ? 'utf-16' : 'utf-16be').decode(raw) : new TextDecoder(enc === 3 ? 'utf-8' : 'latin1').decode(raw)).replace(/\u0000+$/, ''); } else frames[id] = `${len} B`;
    at += 10 + len;
  }
  return { bytes: end + (buf[5] & 0x10 ? 10 : 0), version: `2.${major}`, frames };
}
function zipEntries(buf) {
  let eocd = buf.length - 22; while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) return null;
  const out = []; let at = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0 && buf.readUInt32LE(at) === 0x02014b50; n -= 1) {
    const method = buf.readUInt16LE(at + 10); const size = buf.readUInt32LE(at + 20); const nameLen = buf.readUInt16LE(at + 28); const extra = buf.readUInt16LE(at + 30); const comment = buf.readUInt16LE(at + 32); const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen); const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.push({ name, method, size, data: buf.subarray(start, start + size) });
    at += 46 + nameLen + extra + comment;
  }
  return out;
}
const audioShaOf = (buf) => sha(buf.subarray(id3Of(buf).bytes));

try {
  if (phase === 'owner-create') {
    await openGallery();
    const ctx = (await api('/context')).body || {};
    rec('OWNER-CONTEXT', ctx.capabilities?.sharing ? 'PASS' : 'FAIL', { capabilities: ctx.capabilities });
    const { menu } = cardActions(ex);
    const cardOf = (name) => ex((n) => { const c = [...document.querySelectorAll('[data-beat-card-id]')].find((x) => x.textContent.includes(n)); return c ? c.getAttribute('data-beat-card-id') : null; }, name);
    const closeObject = async () => { await browser.keys('Escape'); await sleep(600); if (await packUrl()) { await press('Close'); await sleep(500); } };

    // 1) Pack con descargas: Select → Select All → Quick Pack (toma la selección del servidor) → Create link.
    let t0 = Date.now();
    await press('Select'); await waitFor(() => ex(() => Boolean(document.querySelector('[role="toolbar"][aria-label="Selection"]'))), { timeout: 15000, msg: 'dock' });
    await press('Select All');
    await waitFor(() => ex(() => document.querySelector('[data-selection-count="3"][data-selection-status="active"]') !== null), { timeout: 30000, msg: 'selección de 3 activa' });
    await press('Quick Pack');
    await waitFor(() => setField('Pack name', 'B1 Pack'), { timeout: 15000, msg: 'objeto Quick Pack' }); await sleep(300);
    const rowsDl = await ex(() => [...document.querySelectorAll('.bg-object .bg-row b, [class*="object"] .bg-row b')].map((b) => b.textContent));
    await press('Create link');
    const urlDl = await waitFor(() => packUrl(), { timeout: 30000, msg: 'enlace del pack' }).catch(async (e) => { rec('PACK-CREATE-DUMP', 'INFO', await dump()); throw e; });
    rec('PACK-CREATE-DOWNLOADS', urlDl ? 'PASS' : 'FAIL', { ms: Date.now() - t0, shown: urlDl.replace(/[A-Za-z0-9_-]{22}$/, '<token>'), rows: rowsDl });
    await shot('owner-pack-created');
    await browser.url(`${POSTGRES}/gallery`); await openGallery(); // sale del modo Select

    // 2) Pack sin descargas: menú de la tarjeta → Quick Pack → Allow downloads apagado → Create link.
    t0 = Date.now();
    await typeSearch(NAMES[1]); const idB = await waitFor(() => cardOf(NAMES[1]), { timeout: 30000, interval: 500, msg: 'tarjeta B' });
    await menu(idB, 'Quick Pack');
    await waitFor(() => setField('Pack name', 'B1 Solo escucha'), { timeout: 15000, msg: 'objeto Quick Pack (tarjeta)' }); await sleep(300);
    const off = await ex(() => { const s = document.querySelector('[role="switch"][aria-label="Allow downloads"]'); if (!s) return null; if (s.getAttribute('aria-checked') === 'true') s.click(); return true; }); await sleep(300);
    const offNow = await ex(() => document.querySelector('[role="switch"][aria-label="Allow downloads"]')?.getAttribute('aria-checked'));
    await press('Create link');
    const urlNo = await waitFor(() => packUrl(), { timeout: 30000, msg: 'enlace del pack sin descargas' });
    rec('PACK-CREATE-NO-DOWNLOADS', urlNo && off && offNow === 'false' ? 'PASS' : 'FAIL', { ms: Date.now() - t0, switchChecked: offNow });
    await closeObject();

    // 3) Enlace de un beat: menú de la tarjeta → Copy link (solo escucha por defecto, D3).
    t0 = Date.now();
    await typeSearch(NAMES[0]); const idA = await waitFor(() => cardOf(NAMES[0]), { timeout: 30000, interval: 500, msg: 'tarjeta A' });
    await menu(idA, 'Copy link');
    const link = await waitFor(async () => ((await shares()).links || []).find((l) => l.beatId === idA) || null, { timeout: 30000, interval: 500, msg: 'enlace del beat' });
    const notice = await ex(() => document.querySelector('.bg-catalog-notice')?.textContent || null);
    rec('LINK-CREATE', link && link.state === 'ON' && link.allowDownload === false ? 'PASS' : 'FAIL', { ms: Date.now() - t0, state: link.state, allowDownload: link.allowDownload, notice });

    const s = await shares();
    const packs = s.packs || []; const byTitle = (t) => packs.find((p) => p.title === t);
    const out = { ownerName: String(cfg.account.userId).replace(/[^a-z0-9]/gi, '').slice(0, 20), packDl: byTitle('B1 Pack'), packNoDl: byTitle('B1 Solo escucha'), link, beats: { A: idA, B: idB } };
    fs.writeFileSync(SHARE_FILE, JSON.stringify(out, null, 2));
    rec('OWNER-SHARES', out.packDl && out.packNoDl && out.link && out.packDl.beatCount === 3 && out.packNoDl.beatCount === 1 ? 'PASS' : 'FAIL',
      { packs: packs.map((p) => ({ title: p.title, state: p.state, beatCount: p.beatCount, plays: p.plays, downloads: p.downloads, expiresAt: p.expiresAt })), links: (s.links || []).length, sharedBeatIds: (s.sharedBeatIds || []).length, limits: s.limits });
    await typeSearch(''); await sleep(800);
    rec('OWNER-PACKS-ROW', 'INFO', { row: await ex(() => [...document.querySelectorAll('.bgs-packs-row button')].map((b) => b.textContent)), dots: await ex(() => document.querySelectorAll('.bg-dot').length) });
    await shot('owner-gallery-packs');
  }

  if (phase === 'owner-check' || phase === 'owner-off') {
    const saved = JSON.parse(fs.readFileSync(SHARE_FILE, 'utf8'));
    const pack = saved[target];
    await openGallery();
    await browser.url(`${POSTGRES}/gallery?pack=${encodeURIComponent(pack.packId)}`);
    await waitFor(() => ex(() => Boolean(document.querySelector('.bgs-pack[data-pack]'))), { timeout: 90000, msg: 'página del pack del dueño' }); await sleep(800);
    const read = () => ex(() => ({ title: document.querySelector('.bgs-pack h1')?.textContent || null, activity: document.querySelector('.bgs-pack-activity')?.textContent || null, lines: [...document.querySelectorAll('.bgs-pack aside p')].map((p) => p.textContent), rows: document.querySelectorAll('.bgs-pack .bg-list .bg-row').length - 1 }));
    const page = await read(); const fromApi = (await api(`/packs/${encodeURIComponent(pack.packId)}`)).body || {};
    const wantPlays = Number(arg('--plays', -1)); const wantDownloads = Number(arg('--downloads', -1));
    if (phase === 'owner-check') {
      const ok = page.activity === `${fromApi.plays} play${fromApi.plays === 1 ? '' : 's'} · ${fromApi.downloads} download${fromApi.downloads === 1 ? '' : 's'}${fromApi.saves === undefined ? '' : ` · ${fromApi.saves} save${fromApi.saves === 1 ? '' : 's'}`}`
        && (wantPlays < 0 || fromApi.plays === wantPlays) && (wantDownloads < 0 || fromApi.downloads === wantDownloads);
      rec('OWNER-PACK-COUNTERS', ok ? 'PASS' : 'FAIL', { page, api: { plays: fromApi.plays, downloads: fromApi.downloads, saves: fromApi.saves, state: fromApi.state }, expected: { plays: wantPlays, downloads: wantDownloads } });
      await shot(`owner-pack-${target}`);
    } else {
      const t0 = Date.now();
      await press('More options'); await sleep(500);
      const picked = await ex(() => { const m = [...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent.trim() === 'Turn off link'); m?.click(); return Boolean(m); });
      const offState = await waitFor(async () => { const p = (await api(`/packs/${encodeURIComponent(pack.packId)}`)).body; return p && p.state === 'OFF' ? p : null; }, { timeout: 30000, interval: 500, msg: 'enlace apagado' }).catch(() => null);
      await sleep(500);
      rec('OWNER-LINK-OFF', picked && offState ? 'PASS' : 'FAIL', { ms: Date.now() - t0, picked, state: offState && offState.state, page: await read() });
      await shot(`owner-pack-${target}-off`);
    }
  }

  if (visitor) {
    const saved = JSON.parse(fs.readFileSync(SHARE_FILE, 'utf8'));
    const item = saved[target]; const isPack = target !== 'link'; const downloads = target === 'packDl';
    const url = `${process.env.SHARE_WEB_URL || POSTGRES}${item.path}`; // SHARE_WEB_URL: un build de producción servido con vite preview
    const settleMs = Number(arg('--settle', 0)); // espera antes del toque: «tibio» (la cabecera del primer beat ya está leída)
    if (view === 'mobile') {
      await R.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
      await R.cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await R.cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36', platform: 'Android' });
    }
    // Instrumento: llamadas a /share/v1 (estado y tiempo; de `open`, solo la forma), descargas guardadas, avisos de consola y errores del Worker.
    await browser.scriptAddPreloadScript({ functionDeclaration: `() => {
      window.__share = []; window.__open = null; const of = window.fetch.bind(window);
      window.fetch = async (...a) => { const u = String((a[0] && a[0].url) || a[0]); if (!u.includes('/share/v1/')) return of(...a); const e = { p: u.split('/share/v1')[1], t: Math.round(performance.now()) }; window.__share.push(e);
        try { const r = await of(...a); e.status = r.status; e.ms = Math.round(performance.now()) - e.t; e.retryAfter = r.headers.get('Retry-After');
          try { const j = await r.clone().json(); if (e.p === '/open' && j && j.page) window.__open = { kind: j.page.kind, title: j.page.title, ownerName: j.page.ownerName, downloads: j.page.downloads, expiresAt: j.page.expiresAt, beats: j.page.beats.map((b) => ({ name: b.name, files: b.files.map((f) => f.slot + ':' + f.mime), hasArtwork: b.hasArtwork })), session: j.session ? { leaseState: j.session.lease_state || j.session.leaseState || null, keys: Object.keys(j.session) } : null, sessionRetryAfterMs: j.sessionRetryAfterMs || null, prefetch: (j.prefetch || []).map((x) => x.slot + (x.access ? '' : ':null')) };
            else if (j && ('counted' in j || 'accepted' in j || 'code' in j)) e.body = { counted: j.counted, accepted: j.accepted, code: j.code }; } catch (_) {}
          return r; } catch (err) { e.err = String(err && err.name); throw err; } };
      window.__saved = []; const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (!this.download) return click.call(this); const name = this.download; const href = this.href; const rec = { name, t: Math.round(performance.now()), done: false }; window.__saved.push(rec); fetch(href).then((r) => r.arrayBuffer()).then((b) => { rec.buf = b; rec.size = b.byteLength; rec.done = true; }, (e) => { rec.err = String(e); rec.done = true; }); };
      window.__cons = []; for (const lv of ['warn', 'error']) { const o = console[lv].bind(console); console[lv] = (...a) => { try { window.__cons.push(lv + ': ' + a.map((x) => (x && x.message) || (typeof x === 'string' ? x : JSON.stringify(x))).join(' ').slice(0, 240)); } catch (e) {} return o(...a); }; }
      const W = window.Worker; window.__wk = { n: 0, errs: [], reads: [] };
      window.Worker = function (...a) { const w = new W(...a); const pm = w.postMessage.bind(w); const sent = new Map();
        w.postMessage = (m, ...r) => { try { if (m && m.requestId) sent.set(m.requestId, { op: m.op, t: performance.now() }); } catch (e) {} return pm(m, ...r); };
        w.addEventListener('message', (e) => { try { const d = e.data || {}; window.__wk.n++; const s = sent.get(d.requestId); if (s && s.op === 'catalog_read') window.__wk.reads.push(Math.round(performance.now() - s.t)); if (d.error) window.__wk.errs.push(String((s && s.op) + ' ' + (d.error.code || d.error.message || d.error)).slice(0, 120)); } catch (_) {} });
        return w; };
      window.Worker.prototype = W.prototype;
    }` });

    const tNav = Date.now();
    await browser.url(url);
    const gone = () => ex(() => document.querySelector('.sm-gone p[role="alert"]')?.textContent || null);
    const ready = () => ex(() => { const m = document.querySelector('main.sm:not(.sm-gone)'); return m && !m.hasAttribute('aria-busy') && m.querySelector('h1') ? { kind: m.getAttribute('data-kind'), title: m.querySelector('h1').textContent, line: m.querySelector('.sm-head p')?.textContent || null } : null; });
    const first = await waitFor(async () => (await ready()) || (await gone()) || null, { timeout: 120000, interval: 50, msg: 'página del enlace' });
    const openMs = Date.now() - tNav;
    const env = await ex(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, coarse: matchMedia('(pointer: coarse)').matches, ua: /Mobile/.test(navigator.userAgent) ? 'mobile' : 'desktop', cookies: document.cookie.length, mse: typeof MediaSource === 'function', mms: typeof ManagedMediaSource === 'function' }));
    const tag = `${target}-${view}`;

    if (expect === 'gone') {
      const text = typeof first === 'string' ? first : await gone();
      const body = await ex(() => document.body.innerText);
      rec(`VISITOR-GONE-${tag}`, text === "This link isn't available." && !/telegram/i.test(body) ? 'PASS' : 'FAIL', { openMs, text, env, calls: await ex(() => window.__share.map((c) => ({ p: c.p, status: c.status }))) });
      await shot(`visitor-${tag}-gone`);
    } else {
      if (typeof first === 'string') throw new Error(`el enlace no abre: ${first}`);
      const open = await ex(() => window.__open);
      const ownerOk = open && open.ownerName === saved.ownerName && String(first.line || '').startsWith(saved.ownerName);
      rec(`VISITOR-OPEN-${tag}`, open && open.session && open.kind === (isPack ? 'PACK' : 'LINK') && open.downloads === downloads && ownerOk && env.cookies === 0 ? 'PASS' : 'FAIL', { openMs, page: first, env, open });

      // Play: del toque en Play a que el audio avanza. Se mide en la página (el reloj de la sonda no cuenta). Sin --settle el toque llega
      // en cuanto hay página (frío: la sesión aún se está vinculando); con --settle, cuando la cabecera del primer beat ya está leída.
      if (settleMs) await sleep(settleMs);
      const playCold = await ex(async (to) => {
        const b = [...document.querySelectorAll('.sm-acts button')].find((x) => x.textContent.trim() === 'Play'); if (!b) return { error: 'no-play-button' };
        const t0 = performance.now(); b.click();
        for (;;) { const a = window.__v09Audio; if (a && !a.paused && a.currentTime > 0.05 && a.readyState >= 3 && !a.error) return { ms: Math.round(performance.now() - t0), sinceNavMs: Math.round(performance.now()), src: (a.currentSrc || '').slice(0, 5), duration: a.duration };
          if (performance.now() - t0 > to) return { timeout: true, err: a && a.error ? a.error.code : null, t: a ? a.currentTime : null, ready: a ? a.readyState : null, paused: a ? a.paused : null }; await new Promise((r) => setTimeout(r, 5)); }
      }, 90000);
      rec(`VISITOR-PLAY-COLD-${tag}`, playCold.ms !== undefined ? 'PASS' : 'FAIL', { ...playCold, settleMs, linkToFirstSoundMs: settleMs ? null : playCold.sinceNavMs, probeOpenMs: openMs, web: process.env.SHARE_WEB_URL ? 'build' : 'dev' });
      await sleep(1500); // pasa del primer segundo: la reproducción se cuenta
      const mode = await ex(() => ({ started: document.querySelector('main.sm')?.hasAttribute('data-started') }));

      // Seek: 0,6 → 0,8 → 0,1 del archivo, seguidos (0,9 de un beat de 10 s llega al final y pasa al siguiente).
      const seekTo = (frac) => ex(async (f, to) => {
        const a = window.__v09Audio; const targetS = a.duration * f; const t0 = performance.now(); a.currentTime = targetS;
        for (;;) { if (!a.seeking && !a.paused && a.readyState >= 3 && a.currentTime >= targetS && a.currentTime < targetS + 5 && !a.error) { const ms = Math.round(performance.now() - t0); const c0 = a.currentTime; await new Promise((r) => setTimeout(r, 1000)); return { ok: a.currentTime > c0 + 0.5, ms, target: Number(targetS.toFixed(1)), at: Number(a.currentTime.toFixed(1)) }; }
          if (performance.now() - t0 > to) return { timeout: true, target: targetS, at: a.currentTime, paused: a.paused, seeking: a.seeking, ready: a.readyState, err: a.error ? a.error.code : null }; await new Promise((r) => setTimeout(r, 20)); }
      }, frac, 60000);
      const seeks = []; for (const f of [0.6, 0.8, 0.1]) seeks.push(await seekTo(f));
      rec(`VISITOR-SEEK-${tag}`, seeks.every((s) => s.ok) ? 'PASS' : 'FAIL', { seeks, mode });
      const pause = await ex(async () => { const b = [...document.querySelectorAll('.sm-acts button')].find((x) => x.textContent.trim() === 'Pause'); b?.click(); const a = window.__v09Audio; await new Promise((r) => setTimeout(r, 700)); const paused = a.paused; const t = a.currentTime; const p = [...document.querySelectorAll('.sm-acts button')].find((x) => x.textContent.trim() === 'Play'); p?.click(); await new Promise((r) => setTimeout(r, 1200)); return { paused, resumed: !a.paused && a.currentTime > t }; });
      rec(`VISITOR-PAUSE-RESUME-${tag}`, pause.paused && pause.resumed ? 'PASS' : 'FAIL', pause);

      if (isPack && open.beats.length > 1) {
        // Otro beat del pack: tocar su fila (tibio: la sesión ya está vinculada).
        const next = await ex(async (to) => {
          const row = document.querySelectorAll('main.sm .bg-list > .bg-row')[1]; if (!row) return { error: 'no-row' };
          const a = window.__v09Audio; const prev = a.currentSrc; const t0 = performance.now(); row.click();
          for (;;) { if (a.currentSrc && a.currentSrc !== prev && !a.paused && a.currentTime > 0.05 && a.readyState >= 3 && !a.error) return { ms: Math.round(performance.now() - t0), current: document.querySelector('main.sm .bg-list > .bg-row[data-current], main.sm .bg-list > .bg-row[aria-current]')?.textContent || null };
            if (performance.now() - t0 > to) return { timeout: true, err: a.error ? a.error.code : null, srcChanged: a.currentSrc !== prev, hasSrc: Boolean(a.currentSrc), paused: a.paused, t: a.currentTime, ready: a.readyState, ended: a.ended, rows: document.querySelectorAll('main.sm .bg-list > .bg-row').length, toast: document.querySelector('.sm-toast')?.textContent || null }; await new Promise((r) => setTimeout(r, 5)); }
        }, 60000);
        rec(`VISITOR-PLAY-SECOND-${tag}`, next.ms !== undefined ? 'PASS' : 'FAIL', next);
        await sleep(1500);
      }
      await ex(() => { window.__v09Audio?.pause(); });

      const dlButtons = await ex(() => [...document.querySelectorAll('main.sm button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter((t) => /^Download/.test(t)));
      const savedFile = async (index, timeout) => {
        await waitFor(() => ex((i) => Boolean(window.__saved[i] && window.__saved[i].done), index), { timeout, interval: 250, msg: `descarga ${index}` });
        const meta = await ex((i) => { const s = window.__saved[i]; return { name: s.name, size: s.size || 0, err: s.err || null }; }, index);
        const parts = []; for (let at = 0; at < meta.size; at += 384 * 1024) parts.push(Buffer.from(await ex((i, from, len) => { const u = new Uint8Array(window.__saved[i].buf, from, Math.min(len, window.__saved[i].buf.byteLength - from)); let s = ''; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode.apply(null, u.subarray(k, k + 0x8000)); return btoa(s); }, index, at, 384 * 1024), 'base64'));
        return { ...meta, bytes: Buffer.concat(parts) };
      };
      if (downloads) {
        const original = fs.readFileSync(path.join(ROOT, 'tmp', 'gallery-test', 'Galer E2E Beat.mp3'));
        // Descarga de un MP3: el botón de su fila.
        let t0 = Date.now();
        const clicked = await press(`Download ${NAMES[0]}`);
        const one = await savedFile(0, 120000);
        const tags = id3Of(one.bytes);
        const audioSame = audioShaOf(one.bytes) === audioShaOf(original);
        rec(`VISITOR-DOWNLOAD-MP3-${tag}`, clicked && one.name === `${NAMES[0]}.mp3` && audioSame ? 'PASS' : 'FAIL', { ms: Date.now() - t0, name: one.name, size: one.size, audioEqualsOriginal: audioSame, id3: { version: tags.version, bytes: tags.bytes, frames: tags.frames } });
        rec(`VISITOR-ID3-AUTHOR-${tag}`, tags.frames.TPE1 === saved.ownerName && tags.frames.TIT2 === NAMES[0] ? 'PASS' : 'FAIL', { TPE1: tags.frames.TPE1, ownerName: saved.ownerName, TIT2: tags.frames.TIT2, artwork: tags.frames.APIC || null });
        // «Download all»: un ZIP sin compresión con los MP3 en orden.
        t0 = Date.now();
        const all = await press('Download all');
        const zip = await savedFile(1, 180000);
        const entries = zipEntries(zip.bytes) || [];
        const order = open.beats.map((b) => `${b.name}.mp3`);
        const authors = entries.map((e) => id3Of(e.data).frames.TPE1);
        const firstSame = entries[order.indexOf(`${NAMES[0]}.mp3`)] ? audioShaOf(entries[order.indexOf(`${NAMES[0]}.mp3`)].data) === audioShaOf(original) : false;
        rec(`VISITOR-DOWNLOAD-ALL-${tag}`, all && zip.name === 'B1 Pack.zip' && JSON.stringify(entries.map((e) => e.name)) === JSON.stringify(order) && entries.every((e) => e.method === 0) && authors.every((a) => a === saved.ownerName) && firstSame ? 'PASS' : 'FAIL',
          { ms: Date.now() - t0, name: zip.name, size: zip.size, entries: entries.map((e) => ({ name: e.name, size: e.size, method: e.method })), authors, fullBeatAudioEqualsOriginal: firstSame });
        await sleep(1500);
      } else {
        // Sin descarga permitida: ni botones ni archivos descargables, y el servidor no cuenta una descarga.
        const filesOffered = open.beats.reduce((n, b) => n + b.files.length, 0);
        rec(`VISITOR-NO-DOWNLOAD-${tag}`, dlButtons.length === 0 && filesOffered === 0 && open.downloads === false ? 'PASS' : 'FAIL', { downloadButtons: dlButtons, filesOffered, downloads: open.downloads });
      }
      const calls = await ex(() => window.__share.map((c) => ({ p: c.p, status: c.status, ms: c.ms, body: c.body, retryAfter: c.retryAfter })));
      if (!downloads) {
        const beatId = target === 'link' ? item.beatId : saved.beats.B;
        const refused = await ex(async (tokenPath, id) => { const token = tokenPath.split('/').pop(); const r = await fetch('/beatgaler-api/share/v1/downloaded', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BeatGaler-Share': '1' }, credentials: 'omit', body: JSON.stringify({ token, beatId: id, visitor: sessionStorage.getItem('bg:share-visitor:v1') }) }); return { status: r.status, body: await r.json().catch(() => null) }; }, item.path, beatId);
        rec(`VISITOR-DOWNLOAD-NOT-COUNTED-${tag}`, refused.status === 200 && refused.body && refused.body.counted === false ? 'PASS' : 'FAIL', { response: refused });
      }
      const played = calls.filter((c) => c.p === '/played'); const downloaded = calls.filter((c) => c.p === '/downloaded' && c.body && c.body.counted);
      rec(`VISITOR-COUNTED-${tag}`, played.some((c) => c.body && c.body.counted) ? 'PASS' : 'FAIL', { played: played.map((c) => c.body), downloaded: downloaded.length });
      const wk = await ex(() => ({ messages: window.__wk.n, errors: window.__wk.errs, reads: window.__wk.reads }));
      const cons = await ex(() => window.__cons);
      const sorted = [...wk.reads].sort((a, b) => a - b); const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null);
      const flood = [...wk.errors, ...cons].filter((x) => /FLOOD/i.test(x)); const busy = calls.filter((c) => c.status === 429 || c.status === 503);
      rec(`VISITOR-NO-FLOOD-${tag}`, flood.length === 0 && busy.length === 0 ? 'PASS' : 'FAIL', { flood, busy, reads: { n: sorted.length, p50: pct(0.5), p90: pct(0.9), max: sorted.at(-1) ?? null }, workerErrors: wk.errors, console: cons.slice(-8) });
      const body = await ex(() => `${document.title}\n${document.body.innerText}`);
      rec(`VISITOR-TEXT-${tag}`, !/telegram/i.test(body) ? 'PASS' : 'FAIL', { title: body.split('\n')[0], chars: body.length });
      rec(`VISITOR-CALLS-${tag}`, 'INFO', { calls: calls.map((c) => `${c.p} ${c.status} ${c.ms}ms`) });
      await shot(`visitor-${tag}`);
    }
    await browser.url('about:blank'); await sleep(800); // la página suelta su arriendo al cerrarse
  }
} catch (e) {
  rec('SHARE', 'ERROR', { message: String(e && e.message).slice(0, 400) });
  await shot('error').catch(() => {});
}
const summary = await R.finish();
process.exitCode = summary.FAIL || summary.ERROR ? 1 : 0;
