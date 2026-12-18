'use strict';

// E5 · P8-A. Memory adapter of the `sessions` + `sessions.accounts` port, for tests only. It follows the rules of
// P2-A/P2-B as observable results: one command = one atomic change of the store (a failed command leaves nothing).
// It has NO locks and NO concurrency: it does not prove lock order, waits, timeouts or races (only PostgreSQL does).
// Methods it leaves PENDING (MEMORY_PENDING of identity-account-contract.cjs) fail closed. Errors leave through the same
// contract translation as the PostgreSQL adapter (identity-accounts.contractError).

const { randomBytes } = require('node:crypto');
const { sha256String } = require('../../auth-helpers');
const { failure } = require('../../identity-command');
const { deterministicId } = require('../../identity-primitives');
const { contractError } = require('../../identity-accounts');
const { accountExport } = require('../../account-projection');
const { SESSION_MAX_AGE_MS, SESSION_TTL_MS } = require('../../session-authority');

const REAUTH_TTL_MS = 300_000;
const HASH = /^[0-9a-f]{64}$/;

function emptyStore() {
  return { users: new Map(), tombstones: new Map(), sessions: new Map(), installations: new Map(), vaults: new Map(),
    tokens: new Map(), notices: [], capabilities: new Map() };
}

function createMemoryAccounts({ store, now = Date.now, pending = [] }) {
  // Each command works on a copy and publishes it only if it returns.
  async function command(work) {
    const draft = structuredClone(store.data);
    const result = await work(draft);
    store.data = draft;
    return result;
  }
  // Async like the PostgreSQL port: a refusal is a rejected promise, never a synchronous throw.
  const read = async work => work(store.data);

  const live = (s, userId) => {
    const user = s.users.get(userId);
    return user && user.provisionalId === null && !s.tombstones.has(userId) ? user : null;
  };
  function requireSession(s, { userId, sessionHash }) {
    const session = s.sessions.get(sessionHash);
    if (!live(s, userId) || session?.userId !== userId || session.expiresAt <= now()) throw failure('SESSION_INVALID');
    return session;
  }
  function requireProof(s, proof) {
    const user = live(s, proof?.userId);
    if (!['password', 'provider'].includes(proof?.kind) || !user || String(user.generation) !== proof.generation) {
      throw failure('IDENTITY_PROOF_INVALID');
    }
    return user;
  }
  function revokeCapabilities(s, userId, sessionHash, reason) {
    for (const cap of s.capabilities.values()) {
      if (cap.userId === userId && (sessionHash === null || cap.sessionHash === sessionHash) &&
          ['ACTIVE', 'AUTHORIZED'].includes(cap.status)) Object.assign(cap, { status: 'REVOKED', reason });
    }
  }
  function dropPermits(s, userId, sessionHash = null) {
    for (const [hash, token] of s.tokens) {
      if (token.userId === userId && token.kind === 'reauth' && (sessionHash === null || token.sessionHash === sessionHash)) {
        s.tokens.delete(hash);
      }
    }
  }
  function bump(s, userId) {
    dropPermits(s, userId);
    s.users.get(userId).generation += 1;
  }
  function endSession(s, { userId, sessionHash, replacementHash = null, reason }) {
    dropPermits(s, userId, sessionHash);
    const session = s.sessions.get(sessionHash);
    s.sessions.delete(sessionHash);
    if (replacementHash !== null) {
      if (!session) throw failure('SESSION_INVALID');
      s.sessions.set(replacementHash, { ...session, lastSeenAt: now() });
    }
    revokeCapabilities(s, userId, sessionHash, reason);
    return session ?? null;
  }
  function permitSensitive(s, { userId, sessionHash, permitHash }) {
    const permit = s.tokens.get(permitHash);
    if (permit?.kind !== 'reauth' || permit.userId !== userId || permit.sessionHash !== sessionHash ||
        permit.expiresAt <= now()) throw failure('REAUTH_REQUIRED');
    s.tokens.delete(permitHash);
    return permit.method;
  }
  function addNotice(s, { id, userId, type, details = {} }) {
    if (s.notices.some(notice => notice.id === id)) throw failure('IDENTITY_CONFLICT');
    s.notices.push({ id, userId, type, details: structuredClone(details), createdAt: now() });
  }
  const emailHash = email => (email ? sha256String(String(email).trim().toLowerCase()) : null);
  const uniqueEmail = (s, user) => [...s.users.values()].filter(other =>
    other.email && other.email.trim().toLowerCase() === user.email?.trim().toLowerCase()).length === 1;
  const verified = (s, user) => Boolean(user.email && uniqueEmail(s, user) && user.verifiedEmailHash === emailHash(user.email));

  const sessions = {
    resolve: sessionHash => read(s => {
      const session = s.sessions.get(sessionHash);
      const user = session && live(s, session.userId);
      if (!user || session.expiresAt <= now()) return null;
      const installation = s.installations.get(session.installationId);
      const vault = s.vaults.get(user.id);
      return { user_id: user.id, expires_at: new Date(session.expiresAt), username: user.username,
        username_source: user.usernameSource, email: user.email, installation_id: session.installationId,
        installation_linked_at: installation?.userId === user.id ? new Date(installation.linkedAt) : null,
        vault_id: vault?.id ?? null, vault_title: vault?.title ?? null,
        vault_created_at: vault ? new Date(vault.createdAt) : null };
    }),
    list: userId => read(s => (live(s, userId) ? [...s.sessions.entries()] : [])
      .filter(([, session]) => session.userId === userId && session.expiresAt > now())
      .sort(([, a], [, b]) => b.createdAt - a.createdAt)
      .map(([hash, session]) => ({ session_key_hash: hash, created_at: new Date(session.createdAt),
        expires_at: new Date(session.expiresAt), installation_id: session.installationId,
        client_name: session.clientName ?? null,
        last_seen_at: new Date(session.lastSeenAt) }))),
    // The login links a free installation or keeps its own link; another owner keeps it (§2.1/§2.5).
    issue: ({ userId, proof, installationId = null }) => command(s => {
      if (proof?.userId !== userId || proof.kind !== 'password') throw failure('IDENTITY_PROOF_INVALID');
      requireProof(s, proof);
      if (installationId !== null) {
        const owner = s.installations.get(installationId)?.userId;
        if (owner && owner !== userId) throw failure('INSTALLATION_CONFLICT');
        s.installations.set(installationId, { userId, linkedAt: now() });
      }
      const token = randomBytes(32).toString('base64url');
      const at = now();
      s.sessions.set(sha256String(token), { userId, createdAt: at, lastSeenAt: at, expiresAt: at + SESSION_TTL_MS,
        installationId });
      return token;
    }),
    // A logout (target = the actor's own hash) does not need the session to be alive: it ends it if present.
    // With an installation, it unlinks only if the deleted session was associated with it (or with none).
    revoke: ({ actor, target, installationId = null }) => command(s => {
      if (target !== actor.sessionHash) requireSession(s, actor);
      else if (!live(s, actor.userId)) return 0;
      if (installationId !== null && target !== actor.sessionHash) throw failure('IDENTITY_INPUT_INVALID');
      if (s.sessions.get(target)?.userId !== actor.userId) return 0;
      const ended = endSession(s, { userId: actor.userId, sessionHash: target, reason: 'session_revoke_one' });
      if (installationId !== null && (ended.installationId ?? installationId) === installationId &&
          s.installations.get(installationId)?.userId === actor.userId) s.installations.delete(installationId);
      return 1;
    }),
    link: ({ actor, installationId, clientName = null }) => command(s => {
      requireSession(s, actor);
      const owner = s.installations.get(installationId)?.userId;
      if (owner && owner !== actor.userId) throw failure('INSTALLATION_CONFLICT');
      s.installations.set(installationId, { userId: actor.userId, linkedAt: now() });
      const session = s.sessions.get(actor.sessionHash);
      session.installationId = installationId;
      if (clientName !== null) session.clientName = clientName;
      // In use, the session slides to SESSION_TTL_MS from now, never past SESSION_MAX_AGE_MS from its sign-in.
      session.lastSeenAt = now();
      session.expiresAt = Math.max(session.expiresAt, Math.min(now() + SESSION_TTL_MS, session.createdAt + SESSION_MAX_AGE_MS));
      return true;
    }),
    unlink: ({ actor, installationId }) => command(s => {
      requireSession(s, actor);
      if (s.sessions.get(actor.sessionHash).installationId !== installationId) throw failure('INSTALLATION_NOT_AUTHORIZED');
      const owner = s.installations.get(installationId)?.userId;
      if (owner != null && owner !== actor.userId) throw failure('INSTALLATION_CONFLICT');
      if (owner == null) return false;
      s.installations.delete(installationId);
      return true;
    }),
    revokeAll: ({ actor }) => command(s => {
      requireSession(s, actor);
      let count = 0;
      for (const [hash, session] of s.sessions) if (session.userId === actor.userId) { s.sessions.delete(hash); count += 1; }
      revokeCapabilities(s, actor.userId, null, 'session_revoke_all');
      bump(s, actor.userId);
      return count;
    }),
  };

  const accounts = {
    loginCandidate: email => read(s => {
      const normalized = String(email ?? '').trim().toLowerCase();
      const user = [...s.users.values()].find(item => item.email?.trim().toLowerCase() === normalized);
      if (!user || !live(s, user.id) || !uniqueEmail(s, user) || !user.password) return null;
      return { userId: user.id, generation: String(user.generation), hash: user.password.hash, salt: user.password.salt,
        algorithm: user.password.algorithm, factor_id: null, secret_ciphertext: null, secret_nonce: null,
        secret_key_version: null };
    }),
    profile: actor => read(s => {
      requireSession(s, actor);
      const user = s.users.get(actor.userId);
      const vault = s.vaults.get(user.id);
      return { user: { id: user.id, username: user.username, usernameSource: user.usernameSource, email: user.email,
        createdAt: user.createdAt, hasPassword: Boolean(user.password), mfaEnabled: false, providers: {} },
      vault: vault ? { id: vault.id, title: vault.title } : null,
      // Como el puerto PostgreSQL (identity-accounts.profile): la fecha de la verificación vigente, o null.
      status: { email_verified: verified(s, user),
        email_verified_at: verified(s, user) ? new Date(user.verifiedAt ?? 0).toISOString() : null, mfa_recovery_remaining: 0 } };
    }),
    changePassword: ({ actor, proof, email, password, replacementHash, noticeId }) => command(s => {
      if (!HASH.test(String(replacementHash)) || replacementHash === actor.sessionHash) throw failure('IDENTITY_INPUT_INVALID');
      requireSession(s, actor);
      const user = s.users.get(actor.userId);
      if (user.email?.trim().toLowerCase() !== email || !verified(s, user)) throw failure('EMAIL_VERIFICATION_REQUIRED');
      if (user.password) {
        if (proof?.userId !== actor.userId || proof.kind !== 'password') throw failure('IDENTITY_PROOF_INVALID');
        requireProof(s, proof);
      } else {
        permitSensitive(s, actor);
      }
      bump(s, actor.userId);
      user.password = { hash: password.hash, salt: password.salt, algorithm: password.algorithm };
      const session = endSession(s, { ...actor, replacementHash, reason: 'password_change' });
      addNotice(s, { id: noticeId, userId: actor.userId, type: 'password_changed' });
      return { sessionHash: replacementHash, expiresAt: new Date(session.expiresAt) };
    }),
    issueReauth: ({ actor, proof }) => command(s => {
      requireSession(s, actor);
      if (proof?.userId !== actor.userId || proof.sessionHash !== actor.sessionHash || proof.kind !== 'password' ||
          proof.recoveryHash) throw failure('IDENTITY_PROOF_INVALID');
      requireProof(s, proof);
      const token = `reauth_${randomBytes(32).toString('base64url')}`;
      s.tokens.set(sha256String(token), { userId: actor.userId, kind: 'reauth', sessionHash: actor.sessionHash,
        method: 'password', expiresAt: now() + REAUTH_TTL_MS });
      return { ok: true, reauth_token: token, expires_in_ms: REAUTH_TTL_MS };
    }),
    notices: actor => read(s => {
      requireSession(s, actor);
      return s.notices.filter(notice => notice.userId === actor.userId)
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)).slice(0, 50)
        .map(({ id, type, details, createdAt }) => ({ id, type, details: structuredClone(details),
          created_at: new Date(createdAt).toISOString() }));
    }),
    exportAccount: ({ actor, receiptId }) => command(s => {
      requireSession(s, actor);
      const user = s.users.get(actor.userId);
      permitSensitive(s, actor);
      const exportedAt = now();
      addNotice(s, { id: receiptId, userId: user.id, type: 'account_exported', details: { receipt_id: receiptId } });
      // The same projection as the PostgreSQL port: the list of exported fields lives only there.
      return accountExport({
        user: { username: user.username, email: user.email, createdAt: user.createdAt, mfaEnabled: false, providers: {} },
        status: { email_verified: verified(s, user) }, receiptId, exportedAt,
      });
    }),
    deleteAccount: ({ actor, receiptId, retentionDays }) => command(s => {
      requireSession(s, actor);
      const userId = actor.userId;
      const method = permitSensitive(s, actor);
      const days = ['oauth:google', 'oauth:x'].includes(method) ? 0 : retentionDays;
      if (!Number.isInteger(days) || days < 0) throw failure('ACCOUNT_RETENTION_POLICY_REQUIRED');
      for (const [id, row] of s.installations) if (row.userId === userId) s.installations.delete(id);
      for (const [hash, row] of s.sessions) if (row.userId === userId) s.sessions.delete(hash);
      for (const [hash, row] of s.tokens) if (row.userId === userId) s.tokens.delete(hash);
      s.notices = s.notices.filter(notice => notice.userId !== userId);
      const user = s.users.get(userId);
      Object.assign(user, { password: null, verifiedEmailHash: null });
      const deletedAt = now();
      s.tombstones.set(userId, { receiptId, deletedAt });
      revokeCapabilities(s, userId, null, 'account_delete');
      return { ok: true, deleted: true, receipt: { id: receiptId, deleted_at: new Date(deletedAt).toISOString(),
        purge_at: new Date(deletedAt + days * 86_400_000).toISOString(), retention_days: days,
        provider_cleanup: 'local_credentials_removed' } };
    }),
  };
  for (const name of pending) {
    accounts[name] = async () => { throw failure('SESSION_AUTHORITY_UNAVAILABLE'); };
  }
  // A REAUTH_REQUIRED whose permit belongs to another live session of the same user is REAUTH_SCOPE_DENIED (§10).
  const elsewhere = actor => async () => {
    const permit = store.data.tokens.get(actor?.permitHash);
    return permit?.kind === 'reauth' && permit.userId === actor.userId && permit.sessionHash !== actor.sessionHash &&
      permit.expiresAt > now();
  };
  const translated = group => Object.fromEntries(Object.entries(group).map(([name, method]) => [name,
    input => Promise.resolve().then(() => method(input))
      .catch(error => contractError(error, elsewhere(input?.actor ?? input)))]));
  return { sessions: translated(sessions), accounts: translated(accounts) };
}

// Fixture for identity-account-contract.cjs. `reopen` gives a new port over the same stored data (restart, or a second
// writer when both are kept). `seed` writes what the port has no command for yet (P4 creates users).
function createMemoryFixture({ pending = [] } = {}) {
  let clock = Date.UTC(2026, 11, 2);
  const now = () => clock;
  const store = { data: emptyStore() };
  let ids = 0;
  const open = () => createMemoryAccounts({ store, now, pending });
  const seed = {
    user({ username, email, password = null, verified = true }) {
      const id = `mem-user-${++ids}`;
      store.data.users.set(id, { id, username, usernameSource: 'manual', email, createdAt: clock, password,
        generation: 1, provisionalId: null, verifiedEmailHash: verified && email ? sha256String(email.trim().toLowerCase()) : null,
        verifiedAt: verified && email ? clock : null });
      return id;
    },
    installation(userId, installationId) {
      store.data.installations.set(installationId, { userId, linkedAt: clock });
    },
    vault(userId, { title = null } = {}) {
      store.data.vaults.set(userId, { id: deterministicId('vlt', userId), title, createdAt: clock });
    },
    dropVault(userId) {
      store.data.vaults.delete(userId);
    },
    capability(userId, sessionHash) {
      const id = `mem-cap-${++ids}`;
      store.data.capabilities.set(id, { userId, sessionHash, status: 'ACTIVE', reason: null });
      return id;
    },
  };
  return {
    locks: false,
    port: open(),
    reopen: open,
    seed,
    capabilityStatus: id => store.data.capabilities.get(id)?.status ?? null,
    ageSession: async (sessionHash, { startedMsAgo, expiresInMs }) => {
      const session = store.data.sessions.get(sessionHash);
      session.createdAt = clock - startedMsAgo;
      session.expiresAt = clock + expiresInMs;
    },
    advance: ms => { clock += ms; },
  };
}

module.exports = { createMemoryAccounts, createMemoryFixture };
