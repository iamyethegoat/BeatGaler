'use strict';
// Operador de cajones sin base de datos: derechos por papel, EditAdmin con esos derechos, ritmo de un EditAdmin cada 2 s,
// monitor periódico y la CLI (simulación por defecto, --apply solo con confirmación). Lo que necesita SQL real está en
// tests/catalog/drawer-operator.integration.cjs (CI). Sin Telegram: el cliente MASTER es un doble.
const test = require('node:test');
const assert = require('node:assert/strict');
const op = require('../drawer-operator');
const drawerRights = require('../drawer-rights');
const drawerMaster = require('../drawer-master');
const { createDrawersCli, redact } = require('../operator/drawers-cli');
const { databaseUrlArg, operatorSsl } = require('../operator/database-url-arg');

const ACTION = ['changeInfo', 'postMessages', 'editMessages', 'deleteMessages', 'banUsers', 'inviteUsers', 'pinMessages', 'addAdmins',
  'anonymous', 'manageCall', 'manageTopics', 'postStories', 'editStories', 'deleteStories'];
const granted = (rights) => ACTION.filter((r) => rights[r] === true);

test('permisos por papel: TRANSPORT solo publica; VISITOR ninguno (sigue siendo admin); otro papel se rechaza', () => {
  const transport = drawerRights.drawerAdminRights('TRANSPORT');
  assert.equal(transport.className, 'ChatAdminRights');
  assert.deepEqual(granted(transport), ['postMessages']);
  assert.notEqual(transport.other, true);
  const visitor = drawerRights.drawerAdminRights('VISITOR');
  assert.deepEqual(granted(visitor), []);
  assert.equal(visitor.other, true, 'sin `other` Telegram le quitaría el cargo de admin');
  for (const role of ['FORWARDER', 'MASTER', '', undefined]) assert.throws(() => drawerRights.drawerAdminRights(role), (e) => e.code === 'DRAWER_ROLE_INVALID');
});

test('rightsMatch: acepta lo que Telegram devuelve de verdad a un TRANSPORT (banUsers y other impuestos) y detecta la deriva', () => {
  // Telegram real (2026-12-16): EditAdmin con solo postMessages vuelve con postMessages + banUsers + other.
  const real = { postMessages: true, banUsers: true, other: true };
  assert.equal(drawerRights.rightsMatch(real, 'TRANSPORT'), true);
  assert.equal(drawerRights.rightsMatch({ postMessages: true }, 'TRANSPORT'), true);
  assert.equal(drawerRights.rightsMatch({ ...real, deleteMessages: true }, 'TRANSPORT'), false, 'borrar mensajes sí es deriva');
  assert.equal(drawerRights.rightsMatch({ ...real, editMessages: true }, 'TRANSPORT'), false, 'editar mensajes sí es deriva');
  assert.equal(drawerRights.rightsMatch({ banUsers: true, other: true }, 'TRANSPORT'), false, 'sin publicar no es TRANSPORT');
  assert.equal(drawerRights.rightsMatch({ banUsers: true, other: true }, 'VISITOR'), true);
  assert.equal(drawerRights.rightsMatch({ postMessages: true, banUsers: true, other: true }, 'VISITOR'), false);
});

test('promoteInDrawer: un EditAdmin al canal y al bot con los derechos del papel', async () => {
  const calls = [];
  const master = { async invoke(request) { calls.push(request); return {}; } };
  const channel = { className: 'Channel', id: 1 }; const bot = { className: 'User', id: 2 };
  await drawerRights.promoteInDrawer(master, channel, bot, 'TRANSPORT');
  await drawerRights.promoteInDrawer(master, channel, bot, 'VISITOR');
  assert.deepEqual(calls.map((c) => c.className), ['channels.EditAdmin', 'channels.EditAdmin']);
  assert.equal(calls[0].channel, channel); assert.equal(calls[0].userId, bot);
  assert.deepEqual(granted(calls[0].adminRights), ['postMessages']);
  assert.deepEqual(granted(calls[1].adminRights), []);
  await assert.rejects(drawerRights.promoteInDrawer(master, channel, bot, 'FORWARDER'), (e) => e.code === 'DRAWER_ROLE_INVALID');
  assert.equal(calls.length, 2, 'un papel inválido no llega a Telegram');
});

test('ritmo: como mucho un EditAdmin cada 2 s, también con llamadas a la vez', async () => {
  let t = 1_000; const starts = [];
  const paced = drawerRights.createPacer({ now: () => t, sleep: async (ms) => { t += ms; } });
  await Promise.all([1, 2, 3].map((n) => paced(async () => { starts.push(t); return n; })));
  await paced(async () => { starts.push(t); });
  assert.equal(drawerRights.EDIT_ADMIN_SPACING_MS, 2_000);
  assert.deepEqual(starts, [1_000, 3_000, 5_000, 7_000]);
  t += 10_000; const later = t;
  await paced(async () => { starts.push(t); });
  assert.equal(starts.at(-1), later, 'pasado el intervalo no espera');
});

test('monitor: una pasada por intervalo, nunca dos a la vez; un fallo se registra y no lo para; stop() lo detiene', async () => {
  let runs = 0; let inFlight = 0; let overlap = false; const logs = [];
  const operator = {
    async monitorOnce() {
      runs++; inFlight++; if (inFlight > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      if (runs === 2) throw Object.assign(new Error('boom'), { code: 'PROVIDER_TIMEOUT' });
      return { drawers: 1, missing: [], drift: [], repaired: [], failed: [], stoppedBy: null };
    },
  };
  const stop = op.startMembershipMonitor({ operator, intervalMs: 5, log: (event, fields) => logs.push({ event, ...fields }) });
  while (runs < 3) await new Promise((r) => setTimeout(r, 5));
  await stop();
  const after = runs;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runs, after, 'después de stop() no hay más pasadas');
  assert.equal(overlap, false);
  assert.ok(logs.some((l) => l.event === 'drawer-monitor-failed' && l.code === 'PROVIDER_TIMEOUT'));
  assert.ok(logs.some((l) => l.event === 'drawer-monitor' && l.drawers === 1));
  assert.throws(() => op.startMembershipMonitor({ operator: {} }), /drawer operator/);
});

test('monitor: MASTER ocupado salta la pasada; una pasada colgada vence su plazo (señal abortada) y la siguiente se programa; stop() no espera más de stopMs', async () => {
  const logs = []; const signals = []; let runs = 0;
  const operator = {
    monitorOnce({ signal }) {
      runs++; signals.push(signal);
      if (runs === 1) return Promise.reject(Object.assign(new Error('busy'), { code: 'MASTER_BUSY' }));
      return new Promise(() => {}); // colgada: nunca responde
    },
  };
  const stop = op.startMembershipMonitor({ operator, intervalMs: 5, passMs: 200, stopMs: 30, log: (event, fields) => logs.push({ event, ...fields }) });
  while (runs < 3) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(logs.slice(0, 2), [{ event: 'drawer-monitor-skipped', code: 'MASTER_BUSY' }, { event: 'drawer-monitor-failed', code: 'MASTER_DEADLINE_EXCEEDED' }]);
  assert.equal(signals[1].aborted, true, 'la pasada vencida recibe la señal abortada (cierra MASTER)');
  const t0 = Date.now();
  await stop(); // la 3.ª pasada sigue colgada
  const waited = Date.now() - t0;
  assert.ok(waited >= 25 && waited < 150, `stop() espera stopMs, no el plazo de la pasada (${waited} ms)`);
  const after = runs;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runs, after);
});

// CLI con un operador doble que anota cada llamada.
function cliHarness({ confirmed = false } = {}) {
  const calls = []; const masters = []; const confirms = [];
  const createOperator = ({ master }) => {
    const rec = (name) => async (args) => { calls.push({ name, args, master: Boolean(master) }); return { name, dryRun: args.dryRun }; };
    return { createDrawer: rec('createDrawer'), addBots: rec('addBots'), addBotsToFamily: rec('addBotsToFamily'), openDrawer: rec('openDrawer'), sealDrawer: rec('sealDrawer'),
      monitorOnce: rec('monitorOnce'), readAdminLog: rec('readAdminLog'), syncBots: rec('syncBots'), retireBot: rec('retireBot'), setBotRole: rec('setBotRole') };
  };
  const pool = { query: async () => ({ rows: [] }) };
  const openMaster = async ({ pool: lockPool, masterId }) => { assert.equal(lockPool, pool, 'el cerrojo MASTER usa el pool de la CLI'); const s = { masterId, closed: false }; masters.push(s); return { port: { client: {} }, close: async () => { s.closed = true; } }; };
  const confirm = async (request) => { confirms.push(request); return confirmed; };
  const cli = createDrawersCli({ pool, openMaster, confirm, createOperator });
  return { cli, calls, masters, confirms };
}

test('CLI: simulación por defecto, sin MASTER cuando no hace falta y sin aplicar nada', async () => {
  const h = cliHarness();
  const out = await h.cli.run(['add-bots', '--drawer', 'dr-A-1', '--bots', 'Bot20, Bot21', '--role', 'TRANSPORT']);
  assert.equal(out.exitCode, 0); assert.equal(out.result.mode, 'dry-run');
  assert.deepEqual(h.calls, [{ name: 'addBots', args: { drawerId: 'dr-A-1', botIds: ['Bot20', 'Bot21'], role: 'TRANSPORT', dryRun: true }, master: false }]);
  assert.equal(h.masters.length, 0, 'la simulación de add-bots no abre la sesión MASTER');
  assert.equal(h.confirms.length, 0);
  await h.cli.run(['monitor']);
  assert.deepEqual(h.calls.at(-1), { name: 'monitorOnce', args: { dryRun: true }, master: true }, 'la simulación del monitor lee Telegram');
  assert.ok(h.masters.every((m) => m.closed), 'la sesión MASTER siempre se cierra');
});

test('CLI: --apply sin confirmación no aplica (STOP-APPROVAL); con confirmación aplica una vez y cierra MASTER', async () => {
  const no = cliHarness({ confirmed: false });
  await assert.rejects(no.cli.run(['seal-drawer', '--drawer', 'dr-A-1', '--reason', 'lleno', '--apply']), (e) => {
    const d = no.cli.describeError(e);
    assert.deepEqual([d.stop, d.code, d.exit_code], ['STOP-APPROVAL', 'NOT_CONFIRMED', 3]);
    return true;
  });
  assert.deepEqual(no.calls.map((c) => c.args.dryRun), [true], 'solo el plan; nada aplicado');
  assert.equal(no.confirms[0].target, 'dr-A-1');

  const yes = cliHarness({ confirmed: true });
  const out = await yes.cli.run(['create-drawer', '--family', 'A', '--apply', '--master-id', 'Master02']);
  assert.equal(out.result.mode, 'apply');
  assert.deepEqual(yes.calls.map((c) => [c.name, c.args.dryRun, c.master]), [['createDrawer', true, true], ['createDrawer', false, true]]);
  assert.deepEqual(yes.masters.map((m) => [m.masterId, m.closed]), [['Master02', true]]);
});

test('CLI: con MASTER ocupado por otro proceso se para con STOP-ENV MASTER_BUSY, sin plan ni cambios', async () => {
  const calls = [];
  const busy = Object.assign(new Error('Another MASTER session is running'), { code: 'MASTER_BUSY', stop: 'STOP-ENV', detail: {} });
  const cli = createDrawersCli({ pool: { query: async () => ({ rows: [] }) }, openMaster: async () => { throw busy; }, confirm: async () => true,
    createOperator: () => new Proxy({}, { get: (_, name) => async () => { calls.push(name); } }) });
  await assert.rejects(cli.run(['monitor', '--apply']), (e) => {
    assert.deepEqual(cli.describeError(e), { stop: 'STOP-ENV', code: 'MASTER_BUSY', message: busy.message, detail: {}, exit_code: 3 });
    return true;
  });
  assert.deepEqual(calls, []);
});

test('CLI: errores de uso (exit 2) y ayuda', async () => {
  const h = cliHarness();
  for (const argv of [[], ['nope'], ['add-bots', '--drawer', 'dr-A-1'], ['seal-drawer', '--drawer', 'dr-A-1'], ['monitor', 'extra']]) {
    await assert.rejects(h.cli.run(argv), (e) => h.cli.describeError(e).exit_code === 2, JSON.stringify(argv));
  }
  assert.match((await h.cli.run(['--help'])).result.help, /add-bots/);
  assert.equal(h.calls.length, 0);
});

// ---------- alta de bots e informe ----------

const TOKEN = '123456789:AAH-secret_secret_secret_secret_secret';

test('identidad de un bot del pool: getMe con su credencial y plazo; el token no aparece en ningún error', async () => {
  const urls = [];
  const credential = async () => ({ token: TOKEN, telegramUserId: '42' });
  const ok = async (url, init) => { urls.push(url); assert.ok(init.signal instanceof AbortSignal, 'getMe lleva plazo'); return { json: async () => ({ ok: true, result: { id: 42, is_bot: true, username: 'galer_bot' } }) }; };
  assert.deepEqual(await drawerMaster.poolBotIdentity('Bot01', { credential, fetchImpl: ok }), { username: 'galer_bot', telegramUserId: '42' });
  assert.equal(urls[0], `https://api.telegram.org/bot${TOKEN}/getMe`);
  const noSecret = (code) => (e) => { assert.equal(e.code, code); assert.doesNotMatch(JSON.stringify({ m: e.message, d: e.detail }), /secret/); return true; };
  // Sin respuesta en plazo: la señal aborta la petición.
  // El temporizador de AbortSignal.timeout no retiene el proceso: uno propio lo mantiene vivo hasta el aborto.
  const hang = (url, init) => new Promise((_, reject) => { const keep = setTimeout(() => {}, 5_000); init.signal.addEventListener('abort', () => { clearTimeout(keep); reject(new Error(`timeout ${url}`)); }); });
  await assert.rejects(drawerMaster.poolBotIdentity('Bot01', { credential, fetchImpl: hang, timeoutMs: 20 }), noSecret('BOT_IDENTITY_UNAVAILABLE'));
  const leaky = async (url) => { throw new Error(`fetch failed for ${url}`); };
  await assert.rejects(drawerMaster.poolBotIdentity('Bot01', { credential, fetchImpl: leaky }), noSecret('BOT_IDENTITY_UNAVAILABLE'));
  const other = async () => ({ json: async () => ({ ok: true, result: { id: 7, is_bot: true, username: 'x_bot' } }) });
  await assert.rejects(drawerMaster.poolBotIdentity('Bot01', { credential, fetchImpl: other }), noSecret('BOT_IDENTITY_MISMATCH'));
  const noCred = async () => { throw Object.assign(new Error(`Bot01: bad ${TOKEN}`), { code: 'BOT_UNKNOWN' }); };
  await assert.rejects(drawerMaster.poolBotIdentity('Bot01', { credential: noCred, fetchImpl: ok }), (e) => noSecret('BOT_CREDENTIAL_UNAVAILABLE')(e) && e.detail.cause === 'BOT_UNKNOWN');
});

test('CLI: redacta tokens; la URL de PostgreSQL solo llega de forma explícita (--database-url o --database-url-env NOMBRE)', () => {
  assert.equal(redact(`x ${TOKEN} y`), 'x <redacted> y');
  assert.equal(redact('Bot20 1020 dr-A-0123456789'), 'Bot20 1020 dr-A-0123456789');
  const env = { DATABASE_URL: 'postgres://u@h/db', OTHER: '' };
  assert.deepEqual(databaseUrlArg(['status', '--database-url', 'postgres://a@b/c'], env), { url: 'postgres://a@b/c', rest: ['status'] });
  assert.deepEqual(databaseUrlArg(['--database-url-env', 'DATABASE_URL', 'status'], env), { url: 'postgres://u@h/db', rest: ['status'] });
  for (const argv of [['status'], ['--database-url-env', 'OTHER', 'status'], ['--database-url-env', 'MISSING'], ['--database-url-env', 'lower'], ['--database-url', '--apply']]) {
    assert.equal(databaseUrlArg(argv, env), null, JSON.stringify(argv));
  }
});

test('CLI M2: sync-bots y retire-bot sin MASTER; add-bots --family; --confirm exacto aplica sin terminal y otro no', async () => {
  const h = cliHarness();
  await h.cli.run(['sync-bots']);
  await h.cli.run(['retire-bot', '--bot', 'Bot21', '--reason', 'token expuesto']);
  await h.cli.run(['add-bots', '--family', 'A', '--role', 'TRANSPORT']);
  await h.cli.run(['add-bots', '--family', 'A', '--role', 'VISITOR', '--bots', 'Bot30']);
  await h.cli.run(['set-role', '--bot', 'Bot21', '--role', 'VISITOR', '--reason', 'pasa a lector']);
  assert.deepEqual(h.calls.map((c) => [c.name, c.args, c.master]), [
    ['syncBots', { dryRun: true }, false],
    ['retireBot', { botId: 'Bot21', reason: 'token expuesto', dryRun: true }, false],
    ['addBotsToFamily', { familyId: 'A', botIds: null, role: 'TRANSPORT', dryRun: true }, false],
    ['addBotsToFamily', { familyId: 'A', botIds: ['Bot30'], role: 'VISITOR', dryRun: true }, false],
    ['setBotRole', { botId: 'Bot21', role: 'VISITOR', reason: 'pasa a lector', dryRun: true }, false],
  ]);
  await assert.rejects(h.cli.run(['set-role', '--bot', 'Bot21', '--role', 'VISITOR']), (e) => h.cli.describeError(e).exit_code === 2);
  await assert.rejects(h.cli.run(['add-bots', '--family', 'A', '--drawer', 'dr-A-1', '--role', 'TRANSPORT']), (e) => h.cli.describeError(e).exit_code === 2);
  await assert.rejects(h.cli.run(['retire-bot', '--bot', 'Bot21']), (e) => h.cli.describeError(e).exit_code === 2);

  const y = cliHarness({ confirmed: false });
  await assert.rejects(y.cli.run(['sync-bots', '--apply', '--confirm', 'Bot21']), (e) => y.cli.describeError(e).code === 'NOT_CONFIRMED');
  assert.equal(y.confirms.length, 0, 'con --confirm no se pregunta en la terminal');
  const out = await y.cli.run(['add-bots', '--family', 'A', '--role', 'TRANSPORT', '--apply', '--confirm', 'A']);
  assert.equal(out.result.mode, 'apply');
  assert.deepEqual(y.calls.map((c) => [c.name, c.args.dryRun, c.master]), [['syncBots', true, false], ['addBotsToFamily', true, true], ['addBotsToFamily', false, true]]);
  assert.ok(y.masters.every((m) => m.closed));
});

test('las CLI de operador usan TLS verificado solo con BEATGALER_POSTGRES_SSL_MODE=require (producción, RDS)', () => {
  assert.deepEqual(operatorSsl({ BEATGALER_POSTGRES_SSL_MODE: 'require' }), { rejectUnauthorized: true });
  assert.deepEqual(operatorSsl({ BEATGALER_POSTGRES_SSL_MODE: 'REQUIRE' }), { rejectUnauthorized: true });
  assert.equal(operatorSsl({ BEATGALER_POSTGRES_SSL_MODE: 'disable' }), false);
  assert.equal(operatorSsl({}), false);
});
