'use strict';
// Comprobaciones de entrada que comparten los servicios del catálogo.

const { CatalogQueryError, inputInvalid } = require('./cursor');

const HASH_RE = /^[0-9a-f]{64}$/;
// Versión de una fila (beat, carpeta, puerta, permiso): decimal sin ceros delante.
const VERSION_RE = /^[1-9][0-9]{0,17}$/;
// Tamaño de un token de puerta tal como llega; si existe lo dice SQL, por su sha256.
const DOOR_TOKEN_MIN = 16;
const DOOR_TOKEN_MAX = 512;

const isText = (v, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDoorToken = (v) => isText(v, DOOR_TOKEN_MAX) && v.length >= DOOR_TOKEN_MIN;
const iso = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());

// Texto con la forma `pattern`, o 400 INPUT_INVALID con ese motivo.
function requireMatch(value, pattern, reason) {
  if (typeof value !== 'string' || !pattern.test(value)) throw inputInvalid(reason);
  return value;
}
// La versión que leyó el cliente (If-Match o el cuerpo): sin ella, 428.
function versionOf(expectedVersion) {
  if (expectedVersion === null || expectedVersion === undefined)
    throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'expectedVersion (or If-Match) is required', {});
  return requireMatch(String(expectedVersion), VERSION_RE, 'EXPECTED_VERSION');
}

module.exports = { HASH_RE, VERSION_RE, isText, isDoorToken, iso, requireMatch, versionOf };
