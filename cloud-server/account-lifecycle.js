'use strict';

// X80-C U2 · exportación y borrado de la cuenta sobre P2-A/P9-B (E5 §2.4). Sin estado propio: ni archivo de lápidas, ni
// sesiones revocadas, ni filtros. La TX de P2-A gasta el permiso, guarda el aviso, la lápida y revoca sesiones y
// capacidades; `resolve` de P9-B excluye las cuentas con lápida, así que no hace falta otro filtro.

const crypto = require('node:crypto');
const { recentReauth } = require('./account-errors');
const { addRoute, actorWithPermit, permitBody, permitHeader } = require('./account-sensitive-http');

const MAX_RETENTION_DAYS = 3650;
const retentionRequired = [503, 'ACCOUNT_RETENTION_POLICY_REQUIRED',
  'Account deletion retention policy requires an explicit owner/legal decision.'];
const scopeDenied = [401, 'REAUTH_SCOPE_DENIED', recentReauth[2]];
const permitErrors = Object.freeze({ REAUTH_REQUIRED: recentReauth, REAUTH_SCOPE_DENIED: scopeDenied,
  ACCOUNT_RETENTION_POLICY_REQUIRED: retentionRequired });

// `null` = sin política (el borrado con permiso de clave responde 503); D8 inyecta 0.
function retentionPolicy(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETENTION_DAYS) {
    throw new TypeError('createAccountLifecycleRoutes: retentionDays must be null or an integer from 0 to 3650.');
  }
  return value;
}

// deps: los comunes de los routers B (express, ipQuota, sessionGuard, csrfGuard, parseJson, bodyGuards,
// credentialFields, clearSession), `accounts` (P9-B), `retentionDays` y `randomBytes`.
function createAccountLifecycleRoutes(deps) {
  const { express, accounts, randomBytes = size => crypto.randomBytes(size) } = deps;
  if (typeof accounts?.exportAccount !== 'function' || typeof accounts?.deleteAccount !== 'function') {
    throw new TypeError('createAccountLifecycleRoutes: accounts.exportAccount and accounts.deleteAccount are required.');
  }
  const retentionDays = retentionPolicy(deps.retentionDays);
  const router = express.Router();
  const route = (path, handler) => addRoute(router, deps, { path, session: 'required', early: { permitHeader },
    body: { reauthToken: permitBody }, errors: permitErrors }, handler);
  const receipt = prefix => `${prefix}_${randomBytes(12).toString('hex')}`;

  route('/auth/account/export', async (req, res) => res.json(await accounts.exportAccount({
    actor: actorWithPermit(req), receiptId: receipt('export') })));

  route('/auth/account/delete', async (req, res) => {
    const actor = actorWithPermit(req);
    const deleted = await accounts.deleteAccount({ actor, receiptId: receipt('delete'), retentionDays });
    deps.clearSession(req, res);
    const body = deleted.receipt?.retention_days === 0
      ? { ...deleted, receipt: { ...deleted.receipt, recoverable_tombstone: false } } : deleted;
    return res.json(body);
  });
  return router;
}

module.exports = { createAccountLifecycleRoutes, MAX_RETENTION_DAYS };
