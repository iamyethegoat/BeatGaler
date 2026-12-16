'use strict';
// Ola 2 · CLI de operador de los cajones (contrato §2.9) sobre drawer-operator.js. Simulación por defecto, como catalog/native-cli.js:
// sin --apply no escribe en PostgreSQL ni en Telegram. Con --apply enseña el plan y pide escribir el destino antes de hacer nada.
// Como mucho un EditAdmin cada 2 s (lo garantiza el operador). Proceso aparte: nunca corre dentro del servicio Cloud.
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogQueryError } = require('../catalog/cursor');
const { createDrawerOperator, createMasterPort } = require('../drawer-operator');

const HELP = `drawers-cli — cajones compartidos (Ola 2)

Uso:
  node cloud-server/operator/drawers-cli.js --database-url <url> <comando> [opciones] [--apply] [--master-id Master01]

La URL de PostgreSQL se pasa SIEMPRE con --database-url; DATABASE_URL y el resto del entorno se ignoran. Sin --apply todo es simulación:
nada se escribe en PostgreSQL ni en Telegram. Con --apply se muestra el plan y hay que escribir el destino para confirmarlo.
Salida: JSON en stdout. Códigos: 0 ok, 2 uso, 3 rechazo (detalle en stderr), 4 error inesperado.

Comandos:
  status                                         Familias, cajones y miembros (solo SQL).
  create-drawer --family A                       MASTER crea un canal privado; fila PROVISIONING (crea la familia si no existe).
  add-bots --drawer dr-… --bots B1,B2 --role TRANSPORT|VISITOR
                                                 SQL: miembros PENDING; Telegram: EditAdmin (TRANSPORT solo publica, VISITOR
                                                 ninguno), uno cada 2 s, y comprobación; SQL: ACTIVE.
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
    args: (f) => ({ drawerId: required(f, 'drawer'), botIds: required(f, 'bots').split(',').map((b) => b.trim()).filter(Boolean), role: required(f, 'role') }),
    target: (a) => a.drawerId,
    call: (op, a) => op.addBots(a),
  },
  'open-drawer': { telegram: [false, false], args: (f) => ({ drawerId: required(f, 'drawer') }), target: (a) => a.drawerId, call: (op, a) => op.openDrawer(a) },
  'seal-drawer': { telegram: [false, false], args: (f) => ({ drawerId: required(f, 'drawer'), reason: required(f, 'reason') }), target: (a) => a.drawerId, call: (op, a) => op.sealDrawer(a) },
  monitor: { telegram: [true, true], args: () => ({}), target: () => 'monitor', call: (op, a) => op.monitorOnce(a) },
  'admin-log': { telegram: [true, true], args: (f) => ({ drawerId: required(f, 'drawer') }), target: (a) => a.drawerId, call: (op, a) => op.readAdminLog(a) },
});

async function status(pool) {
  const families = (await pool.query('SELECT family_id, state, max_admins FROM transport_drawer_families ORDER BY family_id')).rows;
  const drawers = (await pool.query(`SELECT d.drawer_id, d.family_id, d.chat_id, d.state, d.objects_count::text AS objects, d.bytes_count::text AS bytes,
      coalesce(jsonb_object_agg(m.state, m.n) FILTER (WHERE m.state IS NOT NULL), '{}'::jsonb) AS members
    FROM transport_drawers d LEFT JOIN (SELECT drawer_id, state, count(*)::int AS n FROM transport_drawer_members GROUP BY drawer_id, state) m ON m.drawer_id = d.drawer_id
    GROUP BY d.drawer_id ORDER BY d.family_id, d.drawer_id`)).rows;
  return { families, drawers };
}

/**
 * `openMaster()` → { port, close() }: la sesión MASTER, solo si el comando la necesita. `confirm({ command, target, plan })` → boolean.
 */
function createDrawersCli({ pool, openMaster, confirm, log = () => {}, now, sleep, createOperator = createDrawerOperator }) {
  async function run(argv) {
    const parsed = parseArgs(argv);
    const [command, ...extra] = parsed._;
    if (parsed.flags.help || command === 'help') return { exitCode: 0, result: { help: HELP } };
    if (!command) throw usage('a command is required (status | create-drawer | add-bots | open-drawer | seal-drawer | monitor | admin-log | --help)');
    if (extra.length) throw usage(`unexpected positional arguments: ${extra.join(' ')}`);
    if (command === 'status') return { exitCode: 0, result: { command, mode: 'read-only', ...(await status(pool)) } };
    const spec = COMMANDS[command];
    if (!spec) throw usage(`unknown command "${command}"`);
    const apply = parsed.flags.apply === true;
    const args = spec.args(parsed.flags);
    let session = null;
    try {
      if (spec.telegram[apply ? 1 : 0]) session = await openMaster({ masterId: parsed.flags['master-id'] || 'Master01' });
      const operator = createOperator({ pool, master: session && session.port, log, ...(now ? { now } : {}), ...(sleep ? { sleep } : {}) });
      const plan = await spec.call(operator, { ...args, dryRun: true });
      if (!apply) return { exitCode: 0, result: { command, mode: 'dry-run', plan, apply_hint: 'repeat with --apply to make these changes' } };
      const target = spec.target(args);
      if (!(await confirm({ command, target, plan }))) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was changed: the operator did not confirm "${target}"`);
      return { exitCode: 0, result: { command, mode: 'apply', result: await spec.call(operator, { ...args, dryRun: false }) } };
    } finally {
      if (session) await session.close();
    }
  }
  function describeError(error) {
    if (error instanceof NativeCliError) return { stop: error.stop, code: error.code, message: error.message, detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogQueryError) return { stop: 'STOP-DATA', code: error.code, message: error.message, detail: error.detail || {}, exit_code: 3 };
    return { stop: 'ERROR', code: error && typeof error.code === 'string' ? error.code : 'UNEXPECTED', message: String(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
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

// MASTER acotado de las herramientas de operador (master-storage.js): una conexión, sin reconexión ni espera automática por FLOOD_WAIT.
async function openMasterSession({ masterId }) {
  const { makeMasterClient, connectBoundedMasterClient, closeMasterClient } = require('../master-storage');
  const { MASTER_TIMEOUTS } = require('../master-storage-transport');
  const master = makeMasterClient(true);
  try { await connectBoundedMasterClient(master); } catch (error) { await closeMasterClient(master, MASTER_TIMEOUTS, true, null); throw error; }
  return { port: createMasterPort({ client: master.client, masterId }), close: () => closeMasterClient(master, MASTER_TIMEOUTS, false, true) };
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(`${HELP}\n`);
    return argv.length ? 0 : 2;
  }
  const at = argv.indexOf('--database-url');
  if (at < 0 || !argv[at + 1] || String(argv[at + 1]).startsWith('--')) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url <url> explicitly; inherited environment variables are ignored', exit_code: 2 })}\n`);
    return 2;
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: String(argv[at + 1]), max: 2, application_name: 'beatgaler-drawers-cli' });
  pool.on('error', () => {});
  const log = (event, fields) => process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
  const cli = createDrawersCli({ pool, openMaster: openMasterSession, confirm: confirmOnTerminal, log });
  try {
    const out = await cli.run(argv.filter((_, i) => i !== at && i !== at + 1));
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

module.exports = { createDrawersCli, HELP };
