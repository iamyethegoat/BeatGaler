'use strict';
// CLI de operador del catálogo: `allow-bots` amplía la lista de bots de transporte, `readiness` dice si la base admite el historial y
// `migrations`, qué migraciones de esta release le faltan a la base.
// En producción, «beatgaler-start native <comando>». Telegram nunca se consulta ni se escribe desde aquí.
// Toda comprobación corre dentro de la misma transacción que escribe; sin --apply la transacción es READ ONLY.
const crypto = require('crypto');
const { canonicalJson, sha256Hex } = require('../catalog/authority');
const { databaseUrlArg, operatorSsl } = require('./database-url-arg');
const { OperatorError, usage, stop, ID_RE, parseArgs, requireText, loadManifest } = require('./cli-args');
const { historyReadiness } = require('./history-readiness');
const { listMigrations } = require('../postgres-migrations');

const HELP = `catalog-cli — CLI de operador del catálogo PostgreSQL

Uso:
  node cloud-server/operator/catalog-cli.js --database-url <url> <comando> [opciones]
  node cloud-server/operator/catalog-cli.js --database-url-env <NOMBRE> <comando> [opciones]

La URL de PostgreSQL se pasa SIEMPRE de forma explícita; DATABASE_URL nunca se toma por defecto.
Salida: JSON en stdout. Códigos: 0 ok/no-op, 2 uso, 3 STOP-* (detalle en stderr), 4 error SQL.

Comandos:
  readiness [--user <id>]
      Solo lectura. Antes de encender el historial o Cowork, lista puertas COWORK sin permiso, archivos vigentes que fallarían la
      comprobación de historial (BGN04 al editar) y operaciones delegadas en vuelo (state CLEAR | REVIEW | NOT_MIGRATED).
  migrations
      Solo lectura. Las migraciones de esta release que la base no tiene aplicadas (pending). La usa deploy/aws/rollback-release.sh.
  allow-bots --manifest <allow-bots.json> [--apply]
      Amplía la lista de bots de transporte permitidos de la activación existente (catalog_native_activation.transport_bot_ids),
      en una transacción con la tabla bloqueada: exige la activación con el mismo environment_id; cada bot que falta debe
      existir en transport_bots sin cuarentena ni rotación pendiente. Añade solo los que faltan, al final y sin reordenar ni
      quitar los existentes; todos ya presentes → no-op ALREADY_ALLOWED. No cambia manifest_sha256 (sigue identificando el
      manifiesto de activate) y deja constancia en audit_events (event_type catalog_native.allow_bots). Telegram no se consulta.
      Manifiesto: { environment_id, add_bot_ids[], approval_ref }
      Es dry-run por defecto: solo lee y muestra el plan. Aplicar exige --apply y un manifiesto sin placeholders ni secretos.

STOP: STOP-ENV (entorno, activación, rol, bots), STOP-DATA (lista ilegible o cambiada), STOP-CONTRACT (manifiesto inválido).`;

const ACTIVATION_SQL = 'SELECT environment_id, transport_bot_ids, manifest_sha256 FROM catalog_native_activation';

// Lectura estricta: una lista ilegible nunca se trata como vacía (se perderían los bots existentes).
function parseAllowedBotIds(text) {
  let parsed;
  try { parsed = JSON.parse(String(text)); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some((b) => typeof b !== 'string' || !ID_RE.test(b)) ||
    new Set(parsed).size !== parsed.length) return null;
  return parsed;
}
async function requireActivation(client, environmentId) {
  const row = (await client.query(ACTIVATION_SQL)).rows[0];
  if (!row) throw stop('STOP-ENV', 'NOT_ACTIVATED', 'the environment has no native activation');
  if (row.environment_id !== environmentId) {
    throw stop('STOP-ENV', 'ENVIRONMENT_MISMATCH', 'the manifest environment differs from the activated environment',
      { activated: row.environment_id, manifest: environmentId });
  }
  return row;
}

function createCatalogCli({ pool, randomUUID = () => crypto.randomUUID() } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogCli requires a pg pool');

  async function withTx(apply, fn) {
    const client = await pool.connect();
    try {
      await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async function readiness(flags) {
    const report = await withTx(false, (client) => historyReadiness(client, { userId: flags.user ?? null }));
    return { exitCode: 0, result: { command: 'readiness', user: flags.user ?? null, ...report } };
  }

  async function migrations() {
    const applied = await withTx(false, async (client) => new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version)));
    const pending = listMigrations().filter((m) => !applied.has(m.version)).map((m) => m.name);
    return { exitCode: 0, result: { command: 'migrations', applied: applied.size, pending } };
  }

  // manifest_sha256 no cambia: identifica el manifiesto con el que se activó el entorno; la ampliación queda en audit_events.
  async function allowBots(flags) {
    const apply = flags.apply === true;
    const manifest = loadManifest(flags);
    const environmentId = requireText(manifest, 'environment_id', { pattern: ID_RE });
    const approvalRef = requireText(manifest, 'approval_ref');
    const add = manifest.add_bot_ids;
    if (!Array.isArray(add) || !add.length || add.some((b) => typeof b !== 'string' || !ID_RE.test(b))) throw stop('STOP-CONTRACT',
      'MANIFEST_FIELD_INVALID', 'add_bot_ids must be a non-empty list of bot ids', { field: 'add_bot_ids' });
    if (new Set(add).size !== add.length) throw stop('STOP-CONTRACT', 'MANIFEST_FIELD_INVALID', 'add_bot_ids must not repeat a bot id',
      { field: 'add_bot_ids' });
    const manifestSha = sha256Hex(canonicalJson(manifest));

    return withTx(apply, async (client) => {
      if (apply) await client.query('LOCK TABLE catalog_native_activation IN SHARE ROW EXCLUSIVE MODE');
      const activation = await requireActivation(client, environmentId);
      const current = parseAllowedBotIds(activation.transport_bot_ids);
      if (!current) throw stop('STOP-DATA', 'ACTIVATION_BOTS_INVALID',
        'the activation transport_bot_ids is not a valid list of bot ids; it is never rewritten from an unreadable value');
      const missing = add.filter((b) => !current.includes(b));
      const mode = apply ? 'apply' : 'dry-run';
      if (!missing.length) return { exitCode: 0, result: { command: 'allow-bots', mode, outcome: 'ALREADY_ALLOWED', environment_id: environmentId,
        transport_bot_ids: current, writes: 0 } };
      const botRows = (await client.query('SELECT id, quarantined, rotation_pending FROM transport_bots WHERE id = ANY($1::text[])', [missing])).rows;
      for (const bot of missing) {
        const row = botRows.find((b) => String(b.id) === bot);
        if (!row) throw stop('STOP-ENV', 'TRANSPORT_BOT_UNKNOWN',
          `transport bot ${bot} is not registered in transport_bots (an operator registers it there; the Cloud does not at startup)`, { bot });
        if (row.quarantined === true || row.rotation_pending === true) throw stop('STOP-ENV', 'TRANSPORT_BOT_NOT_READY',
          `transport bot ${bot} is quarantined or has a rotation pending`, { bot });
      }
      const privileges = (await client.query(`SELECT has_table_privilege(current_user, 'catalog_native_activation', 'UPDATE') AS can_update,
          has_table_privilege(current_user, 'audit_events', 'INSERT') AS can_audit`)).rows[0];
      if (privileges.can_update !== true || privileges.can_audit !== true) throw stop('STOP-ENV', 'ROLE_CANNOT_ALLOW_BOTS',
        'the role must be able to UPDATE catalog_native_activation and INSERT audit_events (the change is never made without its audit record)',
        { can_update: privileges.can_update === true, can_audit: privileges.can_audit === true });
      const next = [...current, ...missing];
      const plan = {
        environment_id: environmentId, current, adding: missing, already_allowed: add.filter((b) => current.includes(b)), result: next,
        manifest_sha256: manifestSha, activation_manifest_sha256: activation.manifest_sha256, approval_ref: approvalRef,
        writes: ['catalog_native_activation.transport_bot_ids', 'audit_events catalog_native.allow_bots'],
      };
      if (!apply) return { exitCode: 0, result: { command: 'allow-bots', mode, outcome: 'WOULD_ALLOW', plan, writes: 0,
        apply_hint: 'repeat with --apply and the same manifest' } };
      const updated = await client.query(
        'UPDATE catalog_native_activation SET transport_bot_ids = $1 WHERE environment_id = $2 AND transport_bot_ids = $3',
        [JSON.stringify(next), environmentId, activation.transport_bot_ids]);
      if (updated.rowCount !== 1) throw stop('STOP-DATA', 'ACTIVATION_CHANGED', 'the activation bot list changed during the transaction',
        { rows: updated.rowCount });
      const auditId = `catalog-allow-bots-${randomUUID()}`;
      await client.query(`INSERT INTO audit_events(id, actor_user_id, event_type, subject_type, subject_id, details)
        VALUES ($1, NULL, 'catalog_native.allow_bots', 'catalog_native_activation', $2, $3::jsonb)`,
        [auditId, environmentId, JSON.stringify({ previous: current, added: missing, result: next, manifest_sha256: manifestSha,
          approval_ref: approvalRef })]);
      return { exitCode: 0, result: { command: 'allow-bots', mode, outcome: 'ALLOWED', plan,
        transport_bot_ids: next, audit_event_id: auditId, writes: 2 } };
    });
  }

  async function run(argv) {
    const parsed = parseArgs(argv);
    const command = parsed._[0];
    if (parsed.flags.help || command === 'help') return { exitCode: 0, result: { help: HELP } };
    if (!command) throw usage('a command is required (readiness | migrations | allow-bots | --help)');
    if (parsed._.length > 1) throw usage(`unexpected positional arguments: ${parsed._.slice(1).join(' ')}`);
    if (command === 'readiness') return readiness(parsed.flags);
    if (command === 'migrations') return migrations();
    if (command === 'allow-bots') return allowBots(parsed.flags);
    throw usage(`unknown command "${command}"`);
  }

  function describeError(error) {
    if (error instanceof OperatorError) return { stop: error.stop, code: error.code, message: error.message, detail: error.detail,
      exit_code: error.stop === 'USAGE' ? 2 : 3 };
    return { stop: 'ERROR', code: error && error.code ? String(error.code) : 'UNEXPECTED', message: String(error &&
      error.message ? error.message : error), detail: {}, exit_code: 4 };
  }

  return Object.freeze({ run, describeError });
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(`${HELP}\n`);
    return argv.length ? 0 : 2;
  }
  const db = databaseUrlArg(argv);
  if (!db) {
    process.stderr.write(JSON.stringify({ stop: 'STOP-ENV', code: 'DATABASE_URL_REQUIRED',
      message: 'pass --database-url <url> or --database-url-env <NAME> explicitly; DATABASE_URL is never taken by default', exit_code: 2 }) + '\n');
    return 2;
  }
  const { url, rest } = db;
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: operatorSsl(), max: 2, application_name: 'beatgaler-catalog-cli' });
  pool.on('error', () => {});
  const cli = createCatalogCli({ pool });
  try {
    const out = await cli.run(rest);
    process.stdout.write(`${typeof out.result.help === 'string' ? out.result.help : JSON.stringify(out.result, null, 2)}\n`);
    return out.exitCode;
  } catch (error) {
    const described = cli.describeError(error);
    process.stderr.write(`${JSON.stringify(described)}\n`); // nunca incluye la URL
    return described.exit_code;
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    const message = String(error && error.message ? error.message : error);
    process.stderr.write(`${JSON.stringify({ stop: 'ERROR', code: 'UNEXPECTED', message, exit_code: 4 })}\n`);
    process.exit(4);
  });
}

module.exports = { createCatalogCli, HELP };
