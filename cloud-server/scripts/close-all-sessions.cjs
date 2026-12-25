'use strict';

// Comando de operador (decisión del propietario, 2-12): cierra TODAS las sesiones existentes, porque no hay forma fiable
// de separar las de la app de escritorio. Es el cierre normal de la autoridad PostgreSQL (X80-C/E6: no hay estado local de
// sesiones): una sola transacción borra las sesiones y revoca sus capacidades de Direct; cada Cloud lo ve en su
// siguiente petición, porque resuelve cada sesión en PostgreSQL.
//
// Por defecto SOLO cuenta. Cerrar exige `--execute`, una sola vez en el despliegue final y con autorización. Repetirlo
// no cambia nada. `STATE_FILE_FOUND` solo avisa de un archivo heredado de session-security, que ya nadie lee ni escribe.
// No lee ningún archivo de configuración: solo el entorno del proceso. En producción, con el entorno y el usuario del
// servicio:  sudo -u ec2-user /usr/local/bin/beatgaler-start close-sessions [--execute]   (docs/operations/DEPLOY-AWS.md)
// No se puede deshacer: las sesiones cerradas no vuelven, y cada usuario debe volver a entrar.

const fs = require('node:fs');
const path = require('node:path');

const REASON = 'operator_close_all';
const STATE_FILE = 'session-security-state.json';
// Como lo escribe session-security (atomicWriteJson).
const STATE_FILE_MODE = 0o600;

function fail(message) {
  return Object.assign(new Error(message), { code: 'CLOSE_SESSIONS_STOP' });
}

// El directorio de estado del servicio: debe existir y ser de quien ejecuta, y el archivo de estado, si existe, también,
// con los permisos con que se reescribe. Si no, el servicio podría no leer las revocadas y las sobrescribiría al entrar
// alguien. `uid` es null donde el sistema no tiene dueños POSIX (Windows, en pruebas).
function checkStateDir(dataDir, { uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (!dataDir) throw fail('BEATGALER_STATE_DIR is required: the state directory of the Cloud service.');
  let dir;
  try { dir = fs.statSync(dataDir); } catch { throw fail('BEATGALER_STATE_DIR does not exist.'); }
  if (!dir.isDirectory()) throw fail('BEATGALER_STATE_DIR is not a directory.');
  if (uid !== null && dir.uid !== uid) throw fail('BEATGALER_STATE_DIR belongs to another user: run as the service user.');
  const stateFile = path.join(dataDir, STATE_FILE);
  let file = null;
  try { file = fs.statSync(stateFile); } catch { /* todavía no existe */ }
  if (file && uid !== null && file.uid !== uid) throw fail('The session state file belongs to another user: run as the service user.');
  // Windows no tiene estos permisos.
  if (file && uid !== null && process.platform !== 'win32' && (file.mode & 0o777) !== STATE_FILE_MODE) {
    throw fail('The session state file does not have the permissions it is rewritten with (0600): check it before closing.');
  }
  return { stateFileFound: Boolean(file) };
}

// Devuelve solo recuentos. `execute`: cerrar; si no, solo contar.
async function closeAllSessions(pool, { dataDir, execute = false, uid } = {}) {
  if (!pool?.connect) throw fail('PostgreSQL is required.');
  const { stateFileFound } = checkStateDir(dataDir, uid === undefined ? {} : { uid });
  const found = await pool.query('SELECT session_key_hash FROM auth_sessions ORDER BY session_key_hash');
  const hashes = found.rows.map(row => String(row.session_key_hash));
  const report = {
    DRY_RUN: !execute,
    STATE_FILE_FOUND: stateFileFound,
    SESSIONS_FOUND: hashes.length,
    LOCAL_ALREADY_REVOKED: 0, // retirado con el estado local (E6); se conserva el campo del informe
    SESSIONS_CLOSED: 0,
  };
  if (!execute || !hashes.length) return report;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "UPDATE direct_capabilities SET status='REVOKED', revoked_at=now(), revoke_reason=$2 WHERE auth_session_hash=ANY($1::text[]) AND status IN ('ACTIVE','AUTHORIZED')",
      [hashes, REASON],
    );
    await client.query('DELETE FROM auth_sessions WHERE session_key_hash=ANY($1::text[])', [hashes]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  report.SESSIONS_CLOSED = hashes.length;
  return report;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const unknown = argv.filter(arg => arg !== '--execute' && arg !== '--dry-run');
  if (unknown.length) throw fail(`Unknown argument: ${unknown[0]}`);
  if (argv.includes('--execute') && argv.includes('--dry-run')) throw fail('Use either --execute or --dry-run.');
  const dataDir = String(env.BEATGALER_STATE_DIR || '').trim();
  checkStateDir(dataDir);
  const { createPostgresPool } = require('../postgres-runtime-config');
  if (!String(env.DATABASE_URL || '').trim()) throw fail('PostgreSQL is not configured in this environment.');
  const { Pool } = require('pg');
  const pool = createPostgresPool(Pool, env, { max: 1 });
  try {
    const report = await closeAllSessions(pool, { dataDir, execute: argv.includes('--execute') });
    console.log(JSON.stringify(report));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    // Solo el mensaje propio; de otro error (por ejemplo, de PostgreSQL), solo su código.
    console.error(`[close-all-sessions] ${error?.code === 'CLOSE_SESSIONS_STOP' ? error.message : `failed (${error?.code || 'ERROR'})`}`);
    process.exitCode = 1;
  });
}

module.exports = { closeAllSessions, checkStateDir, main, REASON, STATE_FILE_MODE };
