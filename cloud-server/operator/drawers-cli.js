'use strict';
// Ola 2 · CLI de operador de los cajones (contrato §2.9) sobre drawer-operator.js. Simulación por defecto, como catalog/native-cli.js:
// sin --apply no escribe en PostgreSQL ni en Telegram. Con --apply enseña el plan y pide escribir el destino antes de hacer nada.
// Como mucho un EditAdmin cada 2 s (lo garantiza el operador). Proceso aparte: nunca corre dentro del servicio Cloud. La sesión MASTER lleva
// el cerrojo MASTER (master-storage.js): si el monitor del Cloud u otra herramienta la tiene, se para con STOP-ENV MASTER_BUSY.
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogQueryError } = require('../catalog/cursor');
const { createDrawerOperator, openMasterSession } = require('../drawer-operator');
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');

const HELP = `drawers-cli — cajones compartidos (Ola 2)

Uso:
  node cloud-server/operator/drawers-cli.js --database-url <url> <comando> [opciones] [--apply [--confirm <destino>]] [--master-id Master01]

La URL de PostgreSQL se pasa SIEMPRE de forma explícita: --database-url <url>, o --database-url-env <NOMBRE> para leerla de esa variable
(así no aparece en la lista de procesos; en producción lo hace «beatgaler-start drawers»). DATABASE_URL nunca se toma por defecto. Sin
--apply todo es simulación: nada se escribe en PostgreSQL ni en Telegram. Con --apply se muestra el plan y hay que escribir el destino para
confirmarlo; sin terminal (SSM), --confirm <destino> exacto hace de confirmación. Ningún token sale en la salida ni en los errores.
Salida: JSON en stdout. Códigos: 0 ok, 2 uso, 3 rechazo (detalle en stderr), 4 error inesperado. Si otro proceso (el monitor del Cloud u
otra herramienta) tiene la sesión MASTER: STOP-ENV MASTER_BUSY, sin cambios; repetir más tarde.

Comandos:
  status                                         Bots (papel, familia, identidad, permitido, elegible, arriendos), familias y cajones
                                                 con sus miembros y los bots de su familia que faltan (solo SQL).
  sync-bots                                      Pool del servidor (TRANSPORT_BOTS_FILE, como el Cloud) → transport_bots: getMe con
                                                 plazo, alta de los que faltan e identidad de los que no la tienen. Idempotente; un
                                                 conflicto de identidad no se toca. Avisa de los que faltan en la activación nativa
                                                 (native-cli allow-bots) y de los de SQL que ya no están en el pool. Destino: transport_bots.
  create-drawer --family A                       MASTER crea un canal privado; fila PROVISIONING (crea la familia si no existe).
  add-bots --drawer dr-… --bots B1,B2 --role TRANSPORT|VISITOR
                                                 SQL: miembros PENDING; Telegram: EditAdmin (TRANSPORT solo publica, VISITOR
                                                 ninguno), uno cada 2 s, y comprobación; SQL: ACTIVE.
  add-bots --family A --role TRANSPORT|VISITOR [--bots B1,B2]
                                                 Lo mismo en cada cajón vivo de la familia (idempotente: los ACTIVE no se tocan).
                                                 Sin --bots: los bots de la familia con ese papel. Destino: la familia.
  retire-bot --bot B1 --reason "…"               El bot deja de ser elegible (cuarentena) y sus miembros pasan a REMOVED; no borra
                                                 historia y queda en audit_events. Solo SQL. Destino: el bot.
  set-role --bot B1 --role TRANSPORT|VISITOR --reason "…"
                                                 Cambia el papel de un bot de la familia: sus miembros de cajón pasan a REMOVED (sin
                                                 cuarentena) y el papel cambia; después add-bots con el papel nuevo. Solo SQL; se niega
                                                 con cuarentena o arriendos vivos; queda en audit_events. Destino: el bot.
  open-drawer --drawer dr-…                      PROVISIONING → OPEN si todos sus miembros están ACTIVE (solo SQL).
  seal-drawer --drawer dr-… --reason "…"         OPEN → SEALED; las lecturas siguen (solo SQL).
  monitor                                        Una pasada del monitor: ausentes → MISSING en SQL, después MASTER los repara.
                                                 La simulación lee Telegram y no cambia nada.
  admin-log --drawer dr-…                        Borrados, ediciones y salidas de bots en el registro del canal, con sus arriendos.
                                                 La simulación lee Telegram; --apply los guarda en drawer_membership_events.`;

const usage = (message) => new NativeCliError('USAGE', 'USAGE', message);
const stop = (kind, code, message, detail = {}) => new NativeCliError(code, kind, message, detail);
const required = (flags, key) => {
  const value = flags[key];
  if (typeof value !== 'string' || !value.trim()) throw usage(`--${key} is required`);
  return value.trim();
};

// telegram: [en simulación, al aplicar] — si el comando abre la sesión MASTER.
const COMMANDS = Object.freeze({
  'create-drawer': { telegram: [false, true], args: (f) => ({ familyId: required(f, 'family') }), target: (a) => a.familyId, call: (op, a) => op.createDrawer(a) },
  'add-bots': {
    telegram: [false, true],
    args: (f) => {
      if (Boolean(f.drawer) === Boolean(f.family)) throw usage('add-bots needs exactly one of --drawer or --family');
      const botIds = f.family && f.bots === undefined ? null : required(f, 'bots').split(',').map((b) => b.trim()).filter(Boolean);
      return f.drawer ? { drawerId: required(f, 'drawer'), botIds, role: required(f, 'role') } : { familyId: required(f, 'family'), botIds, role: required(f, 'role') };
    },
    target: (a) => a.drawerId || a.familyId,
    call: (op, a) => (a.drawerId ? op.addBots(a) : op.addBotsToFamily(a)),
  },
  'sync-bots': { telegram: [false, false], args: () => ({}), target: () => 'transport_bots', call: (op, a) => op.syncBots(a) },
  'retire-bot': { telegram: [false, false], args: (f) => ({ botId: required(f, 'bot'), reason: required(f, 'reason') }), target: (a) => a.botId, call: (op, a) => op.retireBot(a) },
  'set-role': { telegram: [false, false], args: (f) => ({ botId: required(f, 'bot'), role: required(f, 'role'), reason: required(f, 'reason') }), target: (a) => a.botId, call: (op, a) => op.setBotRole(a) },
  'open-drawer': { telegram: [false, false], args: (f) => ({ drawerId: required(f, 'drawer') }), target: (a) => a.drawerId, call: (op, a) => op.openDrawer(a) },
  'seal-drawer': { telegram: [false, false], args: (f) => ({ drawerId: required(f, 'drawer'), reason: required(f, 'reason') }), target: (a) => a.drawerId, call: (op, a) => op.sealDrawer(a) },
  monitor: { telegram: [true, true], args: () => ({}), target: () => 'monitor', call: (op, a) => op.monitorOnce(a) },
  'admin-log': { telegram: [true, true], args: (f) => ({ drawerId: required(f, 'drawer') }), target: (a) => a.drawerId, call: (op, a) => op.readAdminLog(a) },
});

// Un token de bot (`<id>:<secreto>`) nunca sale por la salida ni por los errores, aunque venga en el texto de una excepción ajena.
const TOKEN_RE = /\b\d{5,}:[A-Za-z0-9_-]{30,}\b/g;
const redact = (text) => String(text).replace(TOKEN_RE, '<redacted>');

/**
 * `openMaster({ pool, masterId })` → { port, close() }: la sesión MASTER con su cerrojo, solo si el comando la necesita. `confirm({ command, target, plan })` → boolean.
 */
function createDrawersCli({ pool, openMaster, confirm, log = () => {}, now, sleep, createOperator = createDrawerOperator }) {
  async function run(argv) {
    const parsed = parseArgs(argv);
    const [command, ...extra] = parsed._;
    if (parsed.flags.help || command === 'help') return { exitCode: 0, result: { help: HELP } };
    if (!command) throw usage('a command is required (status | sync-bots | create-drawer | add-bots | open-drawer | seal-drawer | retire-bot | set-role | monitor | admin-log | --help)');
    if (extra.length) throw usage(`unexpected positional arguments: ${extra.join(' ')}`);
    if (command === 'status') return { exitCode: 0, result: { command, mode: 'read-only', ...(await createOperator({ pool, log }).status()) } };
    const spec = COMMANDS[command];
    if (!spec) throw usage(`unknown command "${command}"`);
    const apply = parsed.flags.apply === true;
    const args = spec.args(parsed.flags);
    let session = null;
    try {
      if (spec.telegram[apply ? 1 : 0]) session = await openMaster({ pool, masterId: parsed.flags['master-id'] || 'Master01' });
      const operator = createOperator({ pool, master: session && session.port, log, ...(now ? { now } : {}), ...(sleep ? { sleep } : {}) });
      const plan = await spec.call(operator, { ...args, dryRun: true });
      if (!apply) return { exitCode: 0, result: { command, mode: 'dry-run', plan, apply_hint: 'repeat with --apply to make these changes' } };
      const target = spec.target(args);
      const given = parsed.flags.confirm;
      if (!(given === undefined ? await confirm({ command, target, plan }) : given === target)) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was changed: the operator did not confirm "${target}"`);
      return { exitCode: 0, result: { command, mode: 'apply', result: await spec.call(operator, { ...args, dryRun: false }) } };
    } finally {
      if (session) await session.close();
    }
  }
  function describeError(error) {
    if (error instanceof NativeCliError || (error && error.code === 'MASTER_BUSY')) return { stop: error.stop, code: error.code, message: redact(error.message), detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogQueryError) return { stop: 'STOP-DATA', code: error.code, message: redact(error.message), detail: error.detail || {}, exit_code: 3 };
    return { stop: 'ERROR', code: error && typeof error.code === 'string' ? error.code : 'UNEXPECTED', message: redact(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
  }
  return Object.freeze({ run, describeError });
}

// Confirmación en la terminal: hay que escribir el destino exacto. Sin terminal no se aplica nada.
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
  const db = databaseUrlArg(argv);
  if (!db) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url <url> or --database-url-env <NAME> explicitly; DATABASE_URL is never taken by default', exit_code: 2 })}\n`);
    return 2;
  }
  const { Pool } = require('pg');
  // Una conexión la ocupa el cerrojo MASTER mientras dura la sesión; las otras dos, el operador.
  const pool = new Pool({ connectionString: db.url, ssl: operatorSsl(), max: 3, application_name: 'beatgaler-drawers-cli' });
  pool.on('error', () => {});
  const log = (event, fields) => process.stderr.write(`${redact(JSON.stringify({ event, ...fields }))}\n`);
  const cli = createDrawersCli({ pool, openMaster: openMasterSession, confirm: confirmOnTerminal, log });
  try {
    const out = await cli.run(db.rest);
    process.stdout.write(`${redact(typeof out.result.help === 'string' ? out.result.help : JSON.stringify(out.result, null, 2))}\n`);
    return out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${redact(JSON.stringify(described))}\n`); // nunca incluye la URL ni credenciales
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

module.exports = { createDrawersCli, redact, HELP };
