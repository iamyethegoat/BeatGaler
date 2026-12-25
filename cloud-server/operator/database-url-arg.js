'use strict';
// La URL de PostgreSQL de las CLI de operador llega siempre de forma explícita: --database-url <url>, o --database-url-env <NOMBRE> para
// leerla de esa variable (en producción así no aparece en la lista de procesos). DATABASE_URL nunca se toma por defecto.
const { getRuntimeEnv } = require('../runtime-env');

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** → { url, rest } (argv sin la opción) o null si falta o está vacía. */
function databaseUrlArg(argv, env = getRuntimeEnv()) {
  for (const [flag, read] of [['--database-url', (v) => v], ['--database-url-env', (v) => (ENV_NAME_RE.test(v) ? env[v] : '')]]) {
    const at = argv.indexOf(flag);
    if (at < 0) continue;
    const value = argv[at + 1];
    if (!value || String(value).startsWith('--')) return null;
    const url = String(read(String(value)) || '').trim();
    return url ? { url, rest: argv.filter((_, i) => i !== at && i !== at + 1) } : null;
  }
  return null;
}

/** TLS como el Cloud (postgres-runtime-config.js): solo con BEATGALER_POSTGRES_SSL_MODE=require, que fija beatgaler-start en producción
 *  (RDS rechaza conexiones sin cifrar). Sin la variable, sin TLS: el laboratorio y la CI usan PostgreSQL local. */
function operatorSsl(env = getRuntimeEnv()) {
  return String(env.BEATGALER_POSTGRES_SSL_MODE || '').toLowerCase() === 'require' ? { rejectUnauthorized: true } : false;
}

module.exports = { databaseUrlArg, operatorSsl };
