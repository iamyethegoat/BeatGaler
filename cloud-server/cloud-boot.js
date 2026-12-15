'use strict';

const { createGuardContext } = require('./account-route-guards');
const { serverEnv } = require('./runtime-env');
const { assertCompletePort } = require('./identity-authority');

// Explicit handoff from server.js (which prepares the boot) to server-core (which creates the Express app once at load).
let pending;

// Guard entries server.js installs unconditionally before loading server-core. In production (NODE_ENV=production) a
// boot without them fails closed: server-core would otherwise mount guards that let every request through.
const REQUIRED_PRODUCTION_ENTRIES = Object.freeze(['runtime', 'securityHeaders', 'legacyMediaUploadDisable', 'tempAuthBoundary',
  'httpContainment']);

function failClosed(message) {
  throw new Error(`STOP: ${message}; refusing to start (server.js must prepare the boot).`);
}

// `identity` (E5 · P10): the account authority composed by identity-authority.js after the boot contract of
// cloud-authority-boot.js. `account`: the single HTTP composition of A and B over it (cloud-account-composition.js).
// There is no JSON authority and no default: without both, nothing is prepared.
function prepareCloudBoot({ guards, catalog, identity, account } = {}) {
  assertCompletePort(identity?.port);
  if (identity.isOpen?.() !== true) failClosed('cloud boot without an open account authority');
  if (!account || !Array.isArray(account.modules) || !account.security || !account.sessions) {
    failClosed('cloud boot without the account composition');
  }
  pending = { guards: guards || createGuardContext(), catalog, identity, account };
}

// Catalog services are assembled after the boot is prepared: attach them to the pending context.
function prepareCloudCatalog(services) {
  if (!pending) failClosed('catalog prepared without a prepared cloud boot');
  pending = { ...pending, catalog: { services } };
}

// Consumed exactly once. Without a prepared boot (or, in production, without the required guard entries): an error
// thrown while server-core loads, before it can listen.
function takeCloudBoot() {
  const boot = pending;
  pending = undefined;
  if (!boot) failClosed('server-core loaded without a prepared cloud boot');
  if (serverEnv.isProduction()) {
    const missing = REQUIRED_PRODUCTION_ENTRIES.filter(name => !boot.guards?.entries?.[name]);
    if (missing.length) failClosed(`cloud boot without required guard entries (${missing.join(', ')})`);
  }
  if (boot.identity.isOpen?.() !== true) failClosed('cloud boot without an open account authority');
  return { ...boot, sessions: boot.account.sessions };
}

module.exports = { prepareCloudBoot, prepareCloudCatalog, takeCloudBoot, REQUIRED_PRODUCTION_ENTRIES };
