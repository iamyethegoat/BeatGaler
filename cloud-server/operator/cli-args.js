'use strict';
// Piezas comunes de las CLI de operador: lectura de argumentos, el error con su STOP y la lectura del manifiesto JSON revisado.
const fs = require('fs');

class OperatorError extends Error {
  constructor(code, stop, message, detail = {}) { super(message); this.name = 'OperatorError'; this.code = code; this.stop = stop; this.detail = detail; }
}
const usage = (message, detail = {}) => new OperatorError('USAGE', 'USAGE', message, detail);
const stop = (kind, code, message, detail = {}) => new OperatorError(code, kind, message, detail);

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PLACEHOLDER_RE = /^(\s*|<.*>|todo.*|tbd.*|placeholder.*|changeme.*|x{3,}|\.{3}|identificador-.*|sha-.*|uuid-.*|hash-.*|evidencia-.*|instruccion-.*|propietario-.*|vault-explicito|entorno-.*|ref-pendiente.*)$/i;
const SECRET_KEY_RE = /(bot_token|api_hash|api_id|password|passwd|secret|database_url|connection_string|authorization)/i;
const FLAG_ONLY = new Set(['apply', 'help']);

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '-h') { out.flags.help = true; continue; }
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const key = arg.slice(2);
    if (FLAG_ONLY.has(key)) { out.flags[key] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith('--')) throw usage(`--${key} requires a value`);
    out.flags[key] = String(value); i += 1;
  }
  return out;
}

function requireText(source, key, { pattern = null, where = 'manifest' } = {}) {
  const value = source?.[key];
  if (typeof value !== 'string' || PLACEHOLDER_RE.test(value)) throw stop('STOP-CONTRACT', 'MANIFEST_FIELD_INVALID',
    `${where} field "${key}" is missing or a placeholder`, { field: key });
  if (pattern && !pattern.test(value)) throw stop('STOP-CONTRACT', 'MANIFEST_FIELD_INVALID', `${where} field "${key}" has an invalid format`,
    { field: key });
  return value;
}
function requireFlag(flags, key, pattern = null) {
  const value = flags[key];
  if (typeof value !== 'string' || !value.trim()) throw usage(`--${key} is required`);
  if (pattern && !pattern.test(value)) throw usage(`--${key} has an invalid format`);
  return value;
}
function assertNoSecrets(value, trail = '$') {
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoSecrets(v, `${trail}[${i}]`)); return; }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) throw stop('STOP-CONTRACT', 'MANIFEST_CONTAINS_SECRETS', `manifest must not carry credentials (${trail}.${k})`,
        { path: `${trail}.${k}` });
      assertNoSecrets(v, `${trail}.${k}`);
    }
    return;
  }
  if (typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(value)) throw stop('STOP-CONTRACT', 'MANIFEST_CONTAINS_SECRETS',
    `manifest must not carry URLs with credentials (${trail})`, { path: trail });
}
function readJsonFile(file, label) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { throw usage(`${label} cannot be read: ${error.code || error.message}`, { file }); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw stop('STOP-CONTRACT', 'MANIFEST_INVALID_JSON', `${label} is not valid JSON`, { file }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw stop('STOP-CONTRACT', 'MANIFEST_INVALID_JSON',
    `${label} must be a JSON object`, { file });
  return parsed;
}
function loadManifest(flags) {
  const file = requireFlag(flags, 'manifest');
  const manifest = readJsonFile(file, 'manifest');
  assertNoSecrets(manifest);
  return manifest;
}

module.exports = { OperatorError, usage, stop, ID_RE, parseArgs, requireText, loadManifest };
