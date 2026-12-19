'use strict';
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');
// Ola 8 · fase 1 · CLI del dueño para la foto de perfil (DISENO-OLA8): cargar el catálogo de piezas (looks/catalog.json), poner al día las
// cuentas que ya existían, regalar una pieza y crear códigos. Como moderation-cli: simulación por defecto (corre todo en una transacción
// y la deshace); con --apply enseña el plan y pide escribir la palabra de confirmación. Proceso aparte: nunca corre dentro del Cloud.
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogQueryError } = require('../catalog/cursor');
const { loadCatalog, CATALOG_FILE } = require('../looks/catalog');
const { createLooks, syncCatalogInTx, backfillInTx } = require('../looks/looks');
const { createInbox } = require('../social/inbox');
const { countLaunch, launchInTx } = require('../looks/launch');

const HELP = `looks-cli — piezas de la foto de perfil (Ola 8)

Uso:
  node cloud-server/operator/looks-cli.js --database-url <url> | --database-url-env <NOMBRE> <comando> [opciones] [--apply [--confirm <palabra>]]
  (en producción: beatgaler-start looks <comando> [opciones] [--apply --confirm <palabra>])

La URL de PostgreSQL se pasa SIEMPRE con --database-url o --database-url-env; DATABASE_URL nunca se toma por defecto. Sin --apply todo es simulación (se hace y se deshace).
Con --apply se muestra el plan y hay que escribir la palabra que se pide (o pasarla con --confirm, por SSM). Salida: JSON en stdout. Códigos: 0 ok, 2 uso, 3 rechazo,
4 error inesperado.

Comandos:
  items                                          Piezas del catálogo en la base, con cuántas cuentas tienen cada una (solo lectura).
  sync [--file <catalog.json>]                   Deja las piezas, la paleta de inicio y las metas como dice el archivo. Una pieza que
                                                 ya no está queda retirada (quien la tiene la conserva). Confirmar: sync
  backfill                                       Cuentas que ya existían: piezas de bienvenida (Beta Hat) a quien ya creó su perfil y
                                                 metas ya cumplidas (primer beat → audífonos). No crea la foto de nadie: cada
                                                 persona la sortea al tocar «Create profile». Confirmar: backfill
  gift <userId> <itemId> [--note "…"]            Regala una pieza y avisa en su Inbox. Confirmar: el userId
  code <itemId> --uses <n> [--expires <fecha ISO>] [--note "…"]
                                                 Crea un código para una pieza; el código se muestra una sola vez. Confirmar: el itemId
  launch                                         Lanzamiento (solo con el sí del dueño): sin --apply SOLO CUENTA (no escribe nada) perfiles
                                                 públicos, carpetas y beats públicos. Con --apply, en una transacción, las carpetas y beats
                                                 públicos de las cuentas sin perfil creado pasan a privados (cada cuenta los vuelve a
                                                 publicar tras «Create profile»). Los perfiles públicos no se borran: su página queda oculta
                                                 hasta «Create profile». Ver docs/operations/looks-launch.md. Confirmar: launch`;

const usage = (message) => new NativeCliError('USAGE', 'USAGE', message);
const stop = (kind, code, message, detail = {}) => new NativeCliError(code, kind, message, detail);

// Una transacción que se confirma solo si apply; si no, se deshace (simulación con los mismos efectos).
async function inTx(pool, apply, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

/** `confirm({ command, target, plan })` → boolean. */
function createLooksCli({ pool, confirm }) {
  const looks = createLooks({ pool, inbox: createInbox({ pool }) });

  const COMMANDS = Object.freeze({
    sync: {
      n: 0,
      target: () => 'sync',
      run: (client, _rest, flags) => syncCatalogInTx(client, loadCatalog(typeof flags.file === 'string' ? flags.file : CATALOG_FILE)),
    },
    backfill: { n: 0, target: () => 'backfill', run: (client) => backfillInTx(client) },
    gift: {
      n: 2,
      target: ([userId]) => userId,
      run: async (client, [userId, itemId], flags) => {
        if (!(await client.query('SELECT 1 FROM users WHERE id = $1 AND provisional_id IS NULL', [userId])).rows[0]) throw stop('STOP-DATA', 'USER_NOT_FOUND', 'no finished account with that id');
        return { userId, itemId, ...(await looks.giftInTx(client, { userId, itemId, note: typeof flags.note === 'string' ? flags.note.slice(0, 128) : null })) };
      },
    },
    code: {
      n: 1,
      target: ([itemId]) => itemId,
      run: async (client, [itemId], flags) => {
        const maxUses = Number(flags.uses);
        if (!Number.isInteger(maxUses) || maxUses < 1) throw usage('--uses <n> is required (1 or more)');
        const expiresAt = typeof flags.expires === 'string' ? flags.expires : null;
        const { code } = await looks.createCodeInTx(client, { itemId, maxUses, expiresAt, note: typeof flags.note === 'string' ? flags.note.slice(0, 200) : null });
        return { itemId, maxUses, expiresAt, code };
      },
    },
  });

  async function run(argv) {
    const parsed = parseArgs(argv);
    const [command, ...rest] = parsed._;
    if (parsed.flags.help || command === 'help') return { exitCode: 0, result: { help: HELP } };
    if (!command) throw usage('a command is required (items | sync | backfill | gift | code | launch | --help)');
    if (command === 'items') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      const items = (await pool.query(`SELECT i.id, i.slot, i.name, i.state, i.starter, i.welcome,
        (SELECT count(*)::int FROM look_user_items u WHERE u.item_id = i.id) AS owners FROM look_items i ORDER BY i.slot, i.sort, i.id`)).rows;
      return { exitCode: 0, result: { command, mode: 'read-only', items } };
    }
    // launch: la simulación solo cuenta (SELECT, sin tocar filas); --apply cambia todo en una transacción tras confirmar.
    if (command === 'launch') {
      if (rest.length) throw usage(`unexpected positional arguments: ${rest.join(' ')}`);
      const plan = await countLaunch(pool);
      if (parsed.flags.apply !== true) return { exitCode: 0, result: { command, mode: 'dry-run', plan, apply_hint: 'repeat with --apply to make public beats and folders private' } };
      if (!(await confirm({ command, target: 'launch', plan }))) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', 'nothing was changed: the operator did not confirm "launch"');
      return { exitCode: 0, result: { command, mode: 'apply', result: await inTx(pool, true, (client) => launchInTx(client)) } };
    }
    const spec = COMMANDS[command];
    if (!spec) throw usage(`unknown command "${command}"`);
    if (rest.length !== spec.n) throw usage(`${command} needs ${spec.n} positional argument${spec.n === 1 ? '' : 's'}`);
    // El código de un dry-run no sirve (se deshace), así que no se muestra.
    const plan = await inTx(pool, false, (client) => spec.run(client, rest, parsed.flags));
    if (command === 'code') delete plan.code;
    if (parsed.flags.apply !== true) return { exitCode: 0, result: { command, mode: 'dry-run', plan, apply_hint: 'repeat with --apply to make this change' } };
    const target = spec.target(rest);
    if (!(await confirm({ command, target, plan }))) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was changed: the operator did not confirm "${target}"`);
    const result = await inTx(pool, true, (client) => spec.run(client, rest, parsed.flags));
    return { exitCode: 0, result: { command, mode: 'apply', result } };
  }
  function describeError(error) {
    if (error instanceof NativeCliError) return { stop: error.stop, code: error.code, message: error.message, detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogQueryError) return { stop: 'STOP-DATA', code: error.code, message: error.message, detail: error.detail || {}, exit_code: 3 };
    if (error instanceof TypeError && /^looks catalog:/.test(error.message)) return { stop: 'STOP-DATA', code: 'CATALOG_INVALID', message: error.message, detail: {}, exit_code: 3 };
    return { stop: 'ERROR', code: error && typeof error.code === 'string' ? error.code : 'UNEXPECTED', message: String(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
  }
  return Object.freeze({ run, describeError });
}

async function confirmOnTerminal({ command, target, plan }) {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = require('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
    return (await rl.question(`Escribe "${target}" para aplicar ${command}: `)).trim() === target;
  } finally { rl.close(); }
}

// La confirmación en producción: por SSM no hay terminal, así que --confirm <palabra> hace sus veces (como drawers-cli); en una terminal, se
// escribe. → confirm({ command, target, plan }) → boolean.
function confirmWith(word) {
  return async ({ command, target, plan }) => {
    if (word !== null) {
      process.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
      return word === target;
    }
    return confirmOnTerminal({ command, target, plan });
  };
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(`${HELP}\n`);
    return argv.length ? 0 : 2;
  }
  // --database-url <url> o --database-url-env <NOMBRE> (producción: «beatgaler-start looks …»); DATABASE_URL nunca por defecto.
  const db = databaseUrlArg(argv);
  if (!db) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url <url> or --database-url-env <NAME> explicitly; DATABASE_URL is never taken by default', exit_code: 2 })}\n`);
    return 2;
  }
  let rest = db.rest;
  const at = rest.indexOf('--confirm');
  let word = null;
  if (at >= 0) {
    word = rest[at + 1] && !String(rest[at + 1]).startsWith('--') ? String(rest[at + 1]) : '';
    rest = rest.filter((_, i) => i !== at && i !== at + 1);
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: operatorSsl(), max: 2, application_name: 'beatgaler-looks-cli' });
  pool.on('error', () => {});
  const cli = createLooksCli({ pool, confirm: confirmWith(word) });
  try {
    const out = await cli.run(rest);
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

module.exports = { createLooksCli, HELP };
