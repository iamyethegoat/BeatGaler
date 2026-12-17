'use strict';

// E5 · P8-A in the REAL composition (X80-C §3 «puerto memoria por inyección explícita en composición del server.js real»).
// Builds an authority with the shape of identity-authority.createIdentityAuthority over the memory port of
// identity-memory.cjs, plus memory installations/vaults and a memory durable-quota store, and injects it into server.js
// through cloud-authority-boot.injectAccountAuthorityForTests. Tests only: the injection is refused in production.
// Methods the memory port does not implement fail closed (SESSION_AUTHORITY_UNAVAILABLE), like its PENDING list.

const { createMemoryFixture } = require('./identity-memory.cjs');
const { PORT_METHODS, actorOf, assertCompletePort } = require('../../identity-authority');
const { createIdentityAccountMfa } = require('../../identity-account-mfa');
const { createOAuthFlows } = require('../../oauth-flows');
const { proveAccountOAuthCookie } = require('../../account-oauth-routes');
const { failure } = require('../../identity-command');
const { deterministicId } = require('../../identity-primitives');

const EPOCH = '0123456789abcdef0123456789abcdef';

// Durable quota store with the contract of auth-durable-abuse-controls (consume/cleanupExpired), in memory. `deny`
// names scopes (`<path>:ip`, `<path>:target`, …) that answer «not allowed»; `fault` makes every consume fail (503).
function createMemoryQuotaStore() {
  const calls = [];
  const deny = new Set();
  const state = { fault: false };
  return {
    calls, deny, state,
    async consume(scope) {
      calls.push(scope);
      if (state.fault) throw Object.assign(new Error('quota store down'), { code: 'TEST_STORE_DOWN' });
      return { allowed: !deny.has(scope), retryAfterMs: 2500 };
    },
    async cleanupExpired() {},
  };
}

function createMemoryAuthority({ accountOverrides = {}, sessionOverrides = {} } = {}) {
  const probe = createMemoryFixture();
  const pending = PORT_METHODS.accounts.filter(name => typeof probe.port.accounts[name] !== 'function');
  const fixture = createMemoryFixture({ pending });
  const unavailable = async () => { throw failure('SESSION_AUTHORITY_UNAVAILABLE'); };
  const memory = fixture;
  // Installation reservations (OAuth) and vault creation need PostgreSQL: here they fail closed. Vaults seeded by the test
  // are read back with the row shape of identity-vaults.read.
  const installations = Object.freeze({
    owner: unavailable, check: unavailable, list: unavailable, reserve: unavailable, renew: unavailable, release: unavailable,
  });
  const vaultRows = new Map();
  const vaults = Object.freeze({
    read: async userId => vaultRows.get(String(userId)) ?? null,
    create: unavailable,
  });
  const port = assertCompletePort(Object.freeze({
    ...fixture.port.sessions,
    ...sessionOverrides,
    // The memory port holds no pending signups (P4 needs PostgreSQL): no email is ever blocked by one.
    accounts: Object.freeze({ ...fixture.port.accounts, signupGate: async () => ({ blocked: false }), ...accountOverrides }),
    installations, vaults,
  }));
  const mfa = createIdentityAccountMfa({ bump: () => {}, keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 } });
  const oauthFlows = createOAuthFlows({ proveH4: proveAccountOAuthCookie,
    readStart: async () => ({ epoch: EPOCH, snapshot: '14:14:' }) });
  let open = true;
  const authority = Object.freeze({
    port, oauthFlows, epoch: EPOCH, actorOf,
    mfa: Object.freeze({ provePassword: mfa.provePassword, factorProof: mfa.factorProof,
      clearExpiredSetups: mfa.clearExpiredSetups }),
    // D8 needs the P5 evidence and the guard epoch of PostgreSQL: here both fail closed.
    verifyProviderReauth: unavailable,
    completeProviderReauth: unavailable,
    // Ola 3: the public name of an owner (identity-accounts.publicNameOf); the memory port knows none.
    publicName: async () => null,
    isOpen: () => open,
    closedReason: () => (open ? null : 'CLOSED'),
    close() { open = false; oauthFlows.clear(); },
  });
  return {
    authority,
    reopen: memory.reopen,
    seed: {
      ...memory.seed,
      vault(userId, { title = null } = {}) {
        memory.seed.vault(userId, { title });
        vaultRows.set(String(userId), { id: deterministicId('vlt', userId), title, created_at: new Date(0) });
      },
      dropVault(userId) {
        memory.seed.dropVault(userId);
        vaultRows.delete(String(userId));
      },
    },
  };
}

// Injects the memory authority into the next server.js boot. Returns the seeds and the quota store of that boot.
function injectMemoryAuthority({ accountOverrides, sessionOverrides, quotaStore } = {}) {
  const { injectAccountAuthorityForTests } = require('../../cloud-authority-boot');
  const memory = createMemoryAuthority({ accountOverrides, sessionOverrides });
  const quotas = quotaStore ?? createMemoryQuotaStore();
  const boots = [];
  injectAccountAuthorityForTests(async options => {
    boots.push(options);
    return { pool: null, externalWaitPool: null, guard: null, authority: memory.authority, durableStore: quotas };
  }, process.env);
  return { ...memory, quotas, boots };
}

// The environment of a composed test Cloud: postgres authority (the only one server.js accepts), a DATABASE_URL that
// nothing ever opens (the injected boot replaces the pools; pg-port-guard refuses any connection anyway).
function memoryCloudEnv(extra = {}) {
  return {
    BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
    BEATGALER_POSTGRES_ENABLED: 'true',
    DATABASE_URL: 'postgres://injected@127.0.0.1:1/never',
    BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_SIGNUP_PEPPER: 'memory-test-pepper-memory-test-pepper',
    ...extra,
  };
}

// The account composition of server.js (cloud-account-composition) over the memory authority, for tests that prepare the
// cloud boot themselves: returns what prepareCloudBoot needs ({ identity, account }) plus the seeds and quota store.
function composeMemoryAccount({ env = memoryCloudEnv({ NODE_ENV: 'test' }) } = {}) {
  const { createAccountComposition } = require('../../cloud-account-composition');
  const memory = createMemoryAuthority();
  const quotas = createMemoryQuotaStore();
  const unavailable = async () => { throw failure('SESSION_AUTHORITY_UNAVAILABLE'); };
  const account = createAccountComposition({
    identity: memory.authority, express: require('express'), env, durableStore: quotas,
    storage: { ensureAssigned: unavailable }, resolveUserPlan: () => ({ plan: 'free' }), registrationOpen: () => false,
  });
  return { ...memory, quotas, identity: memory.authority, account };
}

module.exports = { EPOCH, composeMemoryAccount, createMemoryAuthority, createMemoryQuotaStore, injectMemoryAuthority,
  memoryCloudEnv };
