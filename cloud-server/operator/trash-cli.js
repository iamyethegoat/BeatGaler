'use strict';
// Vaciar la papelera de una biblioteca desde el servidor, con la misma purga que «Delete forever» de la app (catalog/purge.js): los beats
// de la papelera pasan a PURGED en la fase de catálogo, aquí mismo; la limpieza física de Telegram queda en el job PURGE del worker y
// sigue sus propias reglas (hoy apagada: sin journal ningún mensaje se borra). Uso del dueño, p. ej. antes de repetir la mudanza a cajones
// (move-to-drawers no mueve beats de la papelera y una biblioteca no se cierra mientras quede alguno). Proceso aparte, nunca en el Cloud.
const crypto = require('crypto');
const { parseArgs, NativeCliError } = require('../catalog/native-cli');
const { CatalogAuthorityError, createCatalogAuthority } = require('../catalog/authority');
const { CatalogQueryError } = require('../catalog/cursor');
const { createCatalogPurge } = require('../catalog/purge');
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');

const HELP = `trash-cli — vaciar la papelera de una biblioteca (como «Delete forever» de la app)

Uso:
  node cloud-server/operator/trash-cli.js --database-url-env <NOMBRE> <comando> [opciones] [--apply [--confirm <userId>]]
  (en producción: beatgaler-start trash <comando> …)

Comandos:
  list                        Bibliotecas con beats en la papelera y cuántos (solo lectura).
  purge <userId>              Sin --apply: los beats que se eliminarían (solo lectura). Con --apply: los elimina definitivamente de la
                              biblioteca (PURGED), con la misma purga durable que la app. Confirmar: el userId.

Salida: JSON en stdout. Códigos: 0 ok, 2 uso, 3 rechazo, 4 error inesperado.`;

// Como move-to-drawers: el catálogo nativo es la autoridad; el operador no pasa por el control-plane del Cloud.
const NATIVE = Object.freeze({ nativeEnabled: true, accountDeletionRequested: false });
// Un lote de enumeración son ≤50 beats; este tope solo corta un bucle que no avanzara.
const ENUMERATE_STEPS_MAX = 1000;

const usage = (message) => new NativeCliError('USAGE', 'USAGE', message);
const stop = (kind, code, message, detail = {}) => new NativeCliError(code, kind, message, detail);

const TRASH_SQL = `SELECT b.user_id, b.beat_id, b.updated_at FROM catalog_beats b JOIN catalog_libraries l ON l.user_id = b.user_id AND l.active_generation_id = b.generation_id
  WHERE b.state = 'TRASH' AND ($1::text IS NULL OR b.user_id = $1) ORDER BY b.user_id, b.beat_id COLLATE "C"`;

/** `confirm({ target, plan })` → boolean. */
function createTrashCli({ pool, confirm, randomUUID = () => crypto.randomUUID() }) {
  const trashOf = async (userId) => (await pool.query(TRASH_SQL, [userId])).rows;

  async function list() {
    const byUser = new Map();
    for (const row of await trashOf(null)) byUser.set(row.user_id, (byUser.get(row.user_id) || 0) + 1);
    return { exitCode: 0, result: { command: 'list', libraries: [...byUser].map(([userId, beats]) => ({ userId, beats })) } };
  }

  async function purge(userId, flags) {
    const beats = (await trashOf(userId)).map((row) => row.beat_id);
    const plan = { userId, beats: beats.length, beatIds: beats };
    if (flags.apply !== true) return { exitCode: 0, result: { command: 'purge', mode: 'dry-run', ...plan, apply_hint: beats.length ? 'repeat with --apply to delete them for good' : 'the trash is empty' } };
    if (!beats.length) return { exitCode: 0, result: { command: 'purge', mode: 'apply', ...plan, purged: 0 } };
    const given = flags.confirm;
    if (!(given === undefined ? await confirm({ target: userId, plan }) : given === userId)) throw stop('STOP-APPROVAL', 'NOT_CONFIRMED', `nothing was deleted: the operator did not confirm "${userId}"`);
    const lib = (await pool.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [userId])).rows[0];
    if (!lib) throw stop('STOP-DATA', 'LIBRARY_NOT_FOUND', 'this user has no catalog library', { userId });
    const purger = createCatalogPurge({ pool, authority: createCatalogAuthority({ pool, catalogConfig: NATIVE, controlPlaneAuthority: 'postgres' }) });
    const requested = await purger.requestPurge({ userId, era: lib.era, epoch: lib.epoch, idempotencyKey: `operator-trash:${randomUUID()}`, scope: 'ALL_TRASH' });
    // La fase de catálogo aquí mismo, para que el resultado sea el final; el worker solo hace lo físico (o nada, si ya estaba hecho).
    let step = { done: requested.status !== 'ENUMERATING' };
    for (let n = 0; !step.done && n < ENUMERATE_STEPS_MAX; n++) step = await purger.enumerateStep({ userId, purgeId: requested.purgeId });
    const final = await purger.getPurge({ userId, purgeId: requested.purgeId });
    const left = (await trashOf(userId)).length;
    return { exitCode: final.status === 'ENUMERATING' || left ? 3 : 0,
      result: { command: 'purge', mode: 'apply', userId, purgeId: final.purgeId, status: final.status, purged: final.progress.purged, blocked: final.progress.blocked, leftInTrash: left, cleanup: final.cleanup } };
  }

  async function run(argv) {
    const { _: positional, flags } = parseArgs(argv);
    if (flags.help) return { exitCode: 0, result: { help: HELP } };
    const unknown = Object.keys(flags).find((k) => !['apply', 'confirm'].includes(k));
    if (unknown) throw usage(`unknown option --${unknown}`);
    const [command, userId, ...rest] = positional;
    if (rest.length) throw usage(`unexpected arguments: ${rest.join(' ')}`);
    if (command === 'list') { if (userId || flags.apply !== undefined) throw usage('list takes no arguments'); return list(); }
    if (command === 'purge') {
      if (typeof userId !== 'string' || !userId.trim() || userId.length > 256) throw usage('purge needs the userId');
      return purge(userId.trim(), flags);
    }
    throw usage('command must be list or purge');
  }

  function describeError(error) {
    if (error instanceof NativeCliError) return { stop: error.stop, code: error.code, message: error.message, detail: error.detail, exit_code: error.stop === 'USAGE' ? 2 : 3 };
    if (error instanceof CatalogAuthorityError || error instanceof CatalogQueryError) return { stop: 'STOP-DATA', code: error.code, message: error.message, detail: error.detail || {}, exit_code: 3 };
    return { stop: 'ERROR', code: (error && error.code) || 'UNEXPECTED', message: String(error && error.message ? error.message : error), detail: {}, exit_code: 4 };
  }
  return Object.freeze({ run, describeError });
}

async function confirmOnTerminal({ target, plan }) {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = require('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
    return (await rl.question(`Escribe "${target}" para vaciar su papelera para siempre: `)).trim() === target;
  } finally { rl.close(); }
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { process.stdout.write(`${HELP}\n`); return argv.length ? 0 : 2; }
  const db = argv.includes('--database-url') ? null : databaseUrlArg(argv);
  if (!db) {
    process.stderr.write(`${JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED', message: 'pass --database-url-env <NAME> explicitly; DATABASE_URL is never taken by default', exit_code: 2 })}\n`);
    return 2;
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: operatorSsl(), max: 2, application_name: 'beatgaler-trash-cli' });
  pool.on('error', () => {});
  const encodedUrl = JSON.stringify(db.url).slice(1, -1);
  const serialize = (value, indent) => JSON.stringify(value, null, indent).replaceAll(encodedUrl, '<redacted>');
  const cli = createTrashCli({ pool, confirm: confirmOnTerminal });
  try {
    const out = await cli.run(db.rest);
    process.stdout.write(`${typeof out.result.help === 'string' ? out.result.help : serialize(out.result, 2)}\n`);
    return out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${serialize(described)}\n`);
    return described.exit_code;
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), () => {
    process.stderr.write(`${JSON.stringify({ stop: 'ERROR', code: 'UNEXPECTED', message: 'unexpected CLI failure', exit_code: 4 })}\n`);
    process.exit(4);
  });
}

module.exports = { createTrashCli };
