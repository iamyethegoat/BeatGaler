'use strict';

const { randomBytes } = require('node:crypto');
const { createSessionSecurityRuntime } = require('../../session-security');
const { sha256String } = require('../../auth-helpers');

// Comparte en `req` el resultado que deja el resolvedor real (session-security) para esa credencial.
async function resolveRequest(req, { dataDir, now, sessions }) {
  const security = createSessionSecurityRuntime({ dataDir, ...(now && { now }), ...(sessions && { sessions }) });
  const res = { setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; } };
  await security.requestMiddleware(req, res, () => {});
  return req;
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// Puerto de sesiones e instalaciones en memoria: solo el subconjunto de la interfaz del de PostgreSQL que usan las pruebas
// (resolve/issue/revoke y link/unlink). Las sesiones no tienen vault. `calls` registra cada operación. `before[operación]`
// se espera antes de aplicarla (la respuesta de PG o el COMMIT); si rechaza, no se aplica nada. `after[operación]` se espera
// con la operación ya aplicada: si rechaza, se pierde el acuse. `owners` es instalación → usuario.
function createMemorySessionPort({ userExists = () => true } = {}) {
  const rows = new Map();
  const owners = new Map();
  const calls = [];
  const before = {};
  const after = {};
  async function run(operation, input, apply) {
    calls.push([operation, input]);
    await before[operation]?.(input);
    const result = apply();
    await after[operation]?.(input, result);
    return result;
  }
  const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
  function bind({ installationId }, userId) {
    const ownerId = owners.get(installationId);
    if (ownerId && ownerId !== userId) throw failure('INSTALLATION_CONFLICT');
    owners.set(installationId, userId);
  }
  function requireLive({ userId, sessionHash }) {
    const row = rows.get(sessionHash);
    if (!live(row) || row.user_id !== userId) throw failure('SESSION_INVALID');
    return row;
  }
  const unbind = ({ userId, installationId }) => owners.get(installationId) === userId && owners.delete(installationId);
  const installations = {
    link: input => run('link', input, () => {
      const row = requireLive(input);
      bind(input.installation, input.userId);
      row.installation_id = input.installation.installationId;
    }),
    unlink: input => run('unlink', input, () => {
      if (requireLive(input).installation_id !== input.installationId) throw failure('INSTALLATION_NOT_AUTHORIZED');
      return unbind(input);
    }),
  };
  return {
    rows, owners, calls, before, after, installations,
    count: operation => calls.filter(([name]) => name === operation).length,
    resolve: hash => run('resolve', hash, () => {
      const row = rows.get(hash);
      if (!live(row)) return null;
      const own = row.installation_id && owners.get(row.installation_id) === row.user_id;
      return { ...row, installation_id: row.installation_id ?? null, installation_linked_at: own ? new Date(1000) : null,
        vault_id: null, vault_title: null, vault_created_at: null };
    }),
    issue: input => run('issue', input, () => {
      if (input.installation) bind(input.installation, input.userId);
      const token = randomBytes(32).toString('base64url');
      rows.set(sha256String(token), {
        session_key_hash: sha256String(token), user_id: input.userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
        installation_id: input.installation?.installationId ?? null,
      });
      return token;
    }),
    revoke: input => run('revoke', input, () => {
      const row = rows.get(input.sessionHash);
      if (row?.user_id !== input.userId) return 0;
      if ((row.installation_id ?? input.installationId) === input.installationId) unbind(input);
      return Number(rows.delete(input.sessionHash));
    }),
  };
}

module.exports = { createMemorySessionPort, resolveRequest };
