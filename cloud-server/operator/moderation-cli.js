'use strict';
// Ola 4 · S6 CLI de moderación (DISENO-OLA4 §2.6; D4/D5: modera el propietario y nada se oculta sin su decisión) sobre
// catalog/moderation.js (createModerationDesk). Simulación por defecto, como drawers-cli: sin --apply no escribe nada; con --apply enseña el
// plan y pide escribir el id del objeto. Proceso aparte: nunca corre dentro del servicio Cloud. Solo PostgreSQL (los avisos quedan en
// moderation_mail_outbox y los envía el Cloud), salvo store-close, que además lee la orden en PayPal.
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogQueryError } = require('../catalog/cursor');
const { createModerationDesk } = require('../catalog/moderation');
const { salesByCountry, storeIssues } = require('../store/store');
const { taxByQuarter, unfinishedTaxes } = require('../store/tax-report');
const { closePaypalOrder } = require('../store/paypal-close');
const { createPaypalClient } = require('../store/paypal');
const { getRuntimeEnv } = require('../runtime-env');
const { RETRY_KINDS, stuckWork, retryStuck } = require('../stuck-work');
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');

const HELP = `moderation-cli — denuncias y retiradas (Ola 4)

Uso:
  node cloud-server/operator/moderation-cli.js --database-url <url> <comando> [opciones] [--moderator <nombre>] [--apply [--confirm <id>]]

En el servidor: beatgaler-start moderation <comando> [opciones].

La URL de PostgreSQL se pasa SIEMPRE con --database-url (o --database-url-env <NOMBRE>); DATABASE_URL y el resto del entorno se ignoran (store-close,
además, lee PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET y PAYPAL_WEBHOOK_ID: las mismas del Cloud). Sin --apply todo es simulación:
nada se escribe. Con --apply se muestra el plan y hay que escribir el id para confirmarlo; sin terminal (SSM), --confirm <id>. --moderator es obligatorio en las órdenes que
cambian algo y queda en la auditoría. Salida: JSON en stdout. Códigos: 0 ok, 2 uso, 3 rechazo (detalle en stderr), 4 error inesperado.

Comandos:
  list [--state OPEN|ACTIONED|DISMISSED|RESTORED]   Denuncias en ese estado (OPEN por defecto) y apelaciones abiertas.
  show rp-…                                        Denuncia completa: objetivo, instantánea, pruebas, retiradas, apelación y auditoría.
  action rp-… --note "…"                           Actuar: OPEN → ACTIONED y el objetivo queda oculto para todos menos su dueño.
  dismiss rp-… --note "…"                          Desestimar: OPEN → DISMISSED; el objetivo no cambia.
  lift mh-… --reason "…"                           Levantar una retirada: el objetivo vuelve a verse.
  store-issues                                     Tienda: avisos que no se pudieron aplicar (FAILED), devoluciones sin terminar y cobros de PayPal atascados. Solo lectura.
  store-close <pedido> --note "…"                  Tienda: cerrar un pedido de PayPal atascado (openCaptures en store-issues) y soltar su exclusiva. Se niega si
                                                   PayPal enseña un cobro o no contesta. --paypal-sandbox: PayPal de pruebas.
  store-sales                                      Tienda: lo vendido en 12 meses por país del comprador (y estado en EE. UU.). Solo lectura.
  store-taxes 2027 1                               Tienda: impuesto cobrado y devuelto en ese trimestre, por país, y cobros a medias. Solo lectura.
  purchases mh-… pause|resume                      Tienda: pausar (o reanudar) las descargas de lo ya comprado de un beat retirado.
  appeal-decide ma-… upheld|rejected --note "…"    Apelación: upheld levanta la retirada (denuncia RESTORED); rejected la mantiene.
  stuck                                            Qué está atascado: worker, trabajos, pagos, tienda y correo. Solo lectura.
  retry <qué> <id>                                 Volver a intentar una cosa de «stuck». <qué>: ${RETRY_KINDS.join(' | ')}.
                                                   Ningún archivo se vuelve a enviar.

Reincidencia: pendiente de política (D7); esta herramienta no la aplica.`;

const usage = (message) => new NativeCliError('USAGE', 'USAGE', message);
const stop = (kind, code, message, detail = {}) => new NativeCliError(code, kind, message, detail);
const flag = (flags, key) => {
  const value = flags[key];
  if (typeof value !== 'string' || !value.trim()) throw usage(`--${key} is required`);
  return value;
};

// args(posicionales, flags) → argumentos de la orden; target → lo que el operador escribe para confirmar.
const COMMANDS = Object.freeze({
  action: { n: 1, args: ([reportId], f) => ({ reportId, note: flag(f, 'note') }), target: (a) => a.reportId, call: (desk, a) => desk.action(a) },
  dismiss: { n: 1, args: ([reportId], f) => ({ reportId, note: flag(f, 'note') }), target: (a) => a.reportId, call: (desk, a) => desk.dismiss(a) },
  lift: { n: 1, args: ([holdId], f) => ({ holdId, reason: flag(f, 'reason') }), target: (a) => a.holdId, call: (desk, a) => desk.lift(a) },
  purchases: { n: 2, args: ([holdId, what]) => { if (what !== 'pause' && what !== 'resume') throw usage('purchases needs pause or resume'); return { holdId, pause: what === 'pause' }; },
    target: (a) => a.holdId, call: (desk, a) => desk.pausePurchases(a) },
  'store-close': { n: 1, args: ([orderId], f) => ({ orderId, note: flag(f, 'note'), sandbox: f['paypal-sandbox'] === true }), target: (a) => a.orderId,
    call: (_desk, { sandbox, ...a }, { pool, paypal }) => closePaypalOrder({ pool, api: paypal({ sandbox }), ...a }) },
  retry: { n: 2, args: ([what, id]) => { if (!RETRY_KINDS.includes(what)) throw usage(`retry needs one of: ${RETRY_KINDS.join(', ')}`); return { what, id }; },
    target: (a) => a.id, call: (_desk, a, { pool }) => retryStuck(pool, a) },
  'appeal-decide': { n: 2, args: ([appealId, decision], f) => ({ appealId, decision, note: flag(f, 'note') }), target: (a) => a.appealId, call: (desk, a) => desk.decideAppeal(a) },
});

/** `confirm({ command, target, plan })` → boolean. `paypal({ sandbox })` → a store/paypal.js client (store-close only). */
function createModerationCli({ pool, confirm, createDesk = createModerationDesk, paypal = () => { throw stop('STOP-ENV', 'PAYPAL_REQUIRED', 'PayPal is not configured'); } }) {
  const desk = createDesk({ pool });
  async function run(argv) {
    const parsed = parseArgs(argv);
    const [command, ...rest] = parsed._;
    if (parsed.flags.help || command === 'help') return { exitCode: 0, result: { help: HELP } };
    if (!command) throw usage('a command is required (list | show | action | dismiss | lift | appeal-decide | --help)');
    if (command === 'list') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      return { exitCode: 0, result: { command, mode: 'read-only', ...(await desk.list({ state: parsed.flags.state || 'OPEN' })) } };
    }
    if (command === 'stuck') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      return { exitCode: 0, result: { command, mode: 'read-only', ...(await stuckWork(pool)) } };
    }
    if (command === 'store-issues') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      return { exitCode: 0, result: { command, mode: 'read-only', ...(await storeIssues(pool)) } };
    }
    if (command === 'store-sales') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      return { exitCode: 0, result: { command, mode: 'read-only', currency: 'usd', sales: await salesByCountry(pool) } };
    }
    if (command === 'store-taxes') {
      const [year, quarter] = rest.map(Number);
      if (rest.length !== 2 || !/^20\d\d$/.test(rest[0]) || !/^[1-4]$/.test(rest[1])) throw usage('store-taxes needs a year and a quarter (store-taxes 2027 1)');
      return { exitCode: 0, result: { command, mode: 'read-only', ...(await taxByQuarter(pool, { year, quarter })), unfinished: await unfinishedTaxes(pool) } };
    }
    if (command === 'show') {
      if (rest.length !== 1) throw usage('show needs one report id (rp-…)');
      return { exitCode: 0, result: { command, mode: 'read-only', ...(await desk.show({ reportId: rest[0] })) } };
    }
    const spec = COMMANDS[command];
    if (!spec) throw usage(`unknown command "${command}"`);
    if (rest.length !== spec.n) throw usage(`${command} needs ${spec.n} positional argument${spec.n > 1 ? 's' : ''}`);
    const args = { ...spec.args(rest, parsed.flags), moderator: flag(parsed.flags, 'moderator') };
    const { plan } = await spec.call(desk, { ...args, dryRun: true }, { pool, paypal });
    if (parsed.flags.apply !== true) return { exitCode: 0, result: { command, mode: 'dry-run', plan, apply_hint: 'repeat with --apply to make this change' } };
    const target = spec.target(args);
    const given = parsed.flags.confirm;
    if (!(given === undefined ? await confirm({ command, target, plan }) : given === target)) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was changed: the operator did not confirm "${target}"`);
    const { result } = await spec.call(desk, { ...args, dryRun: false }, { pool, paypal });
    return { exitCode: 0, result: { command, mode: 'apply', result } };
  }
  function describeError(error) {
    if (error instanceof NativeCliError) return { stop: error.stop, code: error.code, message: error.message, detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogQueryError) return { stop: 'STOP-DATA', code: error.code, message: error.message, detail: error.detail || {}, exit_code: 3 };
    return { stop: 'ERROR', code: error && typeof error.code === 'string' ? error.code : 'UNEXPECTED', message: String(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
  }
  return Object.freeze({ run, describeError });
}

// PayPal REAL salvo --paypal-sandbox: con las claves del otro lado PayPal contesta 401 y no se cierra nada.
function paypalFromEnv({ sandbox }) {
  const { PAYPAL_CLIENT_ID: clientId, PAYPAL_CLIENT_SECRET: clientSecret, PAYPAL_WEBHOOK_ID: webhookId } = getRuntimeEnv();
  try { return createPaypalClient({ clientId, clientSecret, webhookId, live: !sandbox }); } catch {
    throw stop('STOP-ENV', 'PAYPAL_REQUIRED', 'store-close needs PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET and PAYPAL_WEBHOOK_ID in the environment');
  }
}

// Confirmación en la terminal: hay que escribir el id exacto. Sin terminal no se aplica nada.
async function confirmOnTerminal({ command, target, plan }) {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = require('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
    return (await rl.question(`Escribe "${target}" para aplicar ${command}: `)).trim() === target;
  } finally { rl.close(); }
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(`${HELP}\n`);
    return argv.length ? 0 : 2;
  }
  const database = databaseUrlArg(argv);
  if (!database) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url <url> or --database-url-env <NAME> explicitly; inherited environment variables are ignored', exit_code: 2 })}\n`);
    return 2;
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: database.url, ssl: operatorSsl(), max: 2, application_name: 'beatgaler-moderation-cli' });
  pool.on('error', () => {});
  const cli = createModerationCli({ pool, confirm: confirmOnTerminal, paypal: paypalFromEnv });
  try {
    const out = await cli.run(database.rest);
    process.stdout.write(`${typeof out.result.help === 'string' ? out.result.help : JSON.stringify(out.result, null, 2)}\n`);
    return out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${JSON.stringify(described)}\n`); // nunca incluye la URL ni credenciales
    return described.exit_code;
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    process.stderr.write(`${JSON.stringify({ stop: 'ERROR', code: 'UNEXPECTED', message: String(error && error.message ? error.message : error), exit_code: 4 })}\n`);
    process.exit(4);
  });
}

module.exports = { createModerationCli, HELP };
