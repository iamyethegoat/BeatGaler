'use strict';

// SQL of the accounts for the provider sign-in and the signup: users, provider identities, installations and sessions.

const { sha256String } = require('./auth-helpers');
const { createSealedCommand } = require('./identity-admission');
const { failure } = require('./identity-command');
const { attemptOptions, commandBudget } = require('./identity-command-context');
const { pgJson } = require('./identity-input');
const { deterministicId } = require('./identity-primitives');
const { hasSession } = require('./identity-proofs');
const { createSignupStore } = require('./identity-signup-store');
const { NOW_MS, UNIQUE_EMAIL, ms, vaultUse } = require('./identity-sql');
const { requireRowCount } = require('./identity-transaction');
const { SESSION_TTL_MS } = require('./session-authority');

const MAX_SESSIONS_PER_ACCOUNT = 500;
const OAUTH_RESERVATION_MS = 300_000;
const HASH = /^[0-9a-f]{64}$/;

// The store of providers and signups. `tx` null means a detached autocommit read (never an authorization).
function createAccountStore({ pool, transactions, commandOptions = {} }) {
  const q = tx => (tx ? tx.query : (sql, values) => pool.query(sql, values));
  const one = async (tx, sql, values) => (await q(tx)(sql, values)).rows[0] ?? null;
  const userShape = `jsonb_build_object('id', u.id, 'username', u.username, 'usernameSource', u.username_source,
    'email', lower(btrim(u.email)), 'generation', u.auth_generation::text, 'provisionalId', u.provisional_id,
    'deleted', EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id),
    'xSubject', (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = u.id AND p.provider = 'x'))`;

  async function installation(tx, installationId, lock) {
    if (!installationId) return null;
    if (lock) await tx.query('SELECT 1 FROM account_installations WHERE installation_id = $1 FOR NO KEY UPDATE', [installationId]);
    const row = await one(tx, `SELECT installation_id, user_id, reserved_by AS token, ${ms('reserved_until')} AS until
      FROM account_installations WHERE installation_id = $1`, [installationId]);
    return row && { ...row, userId: row.user_id };
  }

  async function nameOwner(tx, name) {
    const row = await one(tx, `SELECT ${userShape} AS owner FROM users u WHERE lower(u.username) = lower($1)`, [name]);
    return row?.owner ?? null;
  }

  return {
    hasSession,
    // A provider command runs without a witness of its own: its result names the user and, when it issues or associates
    // one, the session
    // (ev). FINAL delivery writes nothing, so no seal. A signup brings its own witness.
    async run(work, { beforeCommit = null, witness = null } = {}) {
      const options = attemptOptions(commandOptions);
      const context = commandBudget.getStore();
      // An OAuth flow (its claim) re-reads its evidence in PostgreSQL at the start of the attempt and after the work, so
      // the synchronous beforeCommit compares the claim with what this transaction sees, never with the claim itself.
      const oauth = context?.oauth;
      const body = oauth ? async tx => {
        await oauth.begin(tx.query);
        const value = await work(tx);
        await oauth.settle(tx.query);
        return value;
      } : work;
      const hook = beforeCommit && (oauth ? () => oauth.during(beforeCommit) : beforeCommit);
      if (witness) {
        return transactions.run(async tx => {
          const value = await body(tx);
          hook?.();
          return value;
        }, { ...options, witness });
      }
      // Seal only when the port asked for it: FINAL delivery and reads write nothing. ev = the session
      // only when this command created or moved it (not when linking: that session existed before).
      return createSealedCommand(transactions, options)({ user: value => value?.userId ?? context?.user ?? null,
        seal: context?.seal === true, beforeCommit: hook,
        evidence: (tx, value) => (value?.sessionHash && context?.sessionEvidence !== false ? hasSession(tx, value) : false) },
      body);
    },
    async now(tx) {
      return Number((await one(tx, NOW_MS)).now);
    },
    async readCandidate({ provider, subject, provisionalId, targetId }) {
      const row = await one(null, `SELECT u.id AS "userId", u.auth_generation::text AS generation,
          EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id) AS deleted
        FROM users u WHERE CASE WHEN $4::text IS NOT NULL THEN u.id = $4
          ELSE u.id = COALESCE((SELECT p.user_id FROM provider_identities p WHERE p.provider = $1 AND p.provider_subject = $2),
            (SELECT x.id FROM users x WHERE x.provisional_id = $3)) END`, [provider, subject, provisionalId, targetId]);
      return row;
    },
    // One statement: the whole ownership set, so a re-read after the locks compares like with like.
    async readProviderSet(tx, { provider, subject, provisionalId, targetId, email, name }) {
      return (await tx.query(`SELECT
        (SELECT ${userShape} FROM users u WHERE u.id = $4) AS target,
        (SELECT jsonb_build_object('id', p.user_id) FROM provider_identities p WHERE p.provider = $1 AND p.provider_subject = $2) AS owner,
        (SELECT ${userShape} FROM users u WHERE $6::text IS NOT NULL AND lower(u.username) = lower($6)) AS "nameOwner",
        (SELECT jsonb_build_object('id', u.id) FROM users u WHERE $5::text IS NOT NULL AND lower(btrim(u.email)) = $5
          ORDER BY u.id LIMIT 1) AS "emailOwner",
        (SELECT ${userShape} FROM users u WHERE u.provisional_id = $3) AS provisional,
        (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = $4 AND p.provider = $1) AS "targetSubject",
        ($5::text IS NOT NULL AND EXISTS (SELECT 1 FROM pending_signups s WHERE s.email_normalized = $5
          AND s.archived_at IS NULL AND s.status NOT IN ('ACTIVE', 'EXPIRED', 'CANCELLED'))) AS "pendingSignup",
        (EXISTS (SELECT 1 FROM vaults vv WHERE vv.user_id = $4) AND NOT (${vaultUse('$4')})) AS "vaultReady",
        COALESCE((SELECT ${vaultUse('u.id')} FROM users u WHERE u.provisional_id = $3), false) AS "vaultConflict"`,
      [provider, subject, provisionalId, targetId ?? null, email ?? null, name ?? null])).rows[0];
    },
    nameOwner,
    lockInstallation: (tx, installationId) => installation(tx, installationId, true),
    async insertProvisional(tx, user) {
      const provisionalId = user.provisionalId ?? user.provisional_id;
      requireRowCount(await tx.query(`INSERT INTO users (id, provisional_id, created_at, updated_at)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp())`, [user.id, provisionalId]), 1);
      return { id: user.id, provisionalId, generation: '1', deleted: false };
    },
    async renewReservation(tx, { flow, userId }) {
      await tx.query(`UPDATE account_installations SET reserved_until = clock_timestamp() + interval '1 millisecond' * $3
        WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2 AND reserved_until > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM account_installations o WHERE o.installation_id = $1 AND o.user_id = $4)`,
      [flow.installationId, `oauth:${flow.id}`, OAUTH_RESERVATION_MS, userId]);
    },
    async writeName(tx, userId, username, source) {
      requireRowCount(await tx.query(`UPDATE users SET username = $2, username_source = $3, updated_at = statement_timestamp()
        WHERE id = $1`, [userId, username, source]), 1);
    },
    async completeIdentity(tx, userId, { email, username, usernameSource, clearProvisional }) {
      requireRowCount(await tx.query(`UPDATE users SET email = COALESCE($2, email), username = COALESCE($3, username),
        username_source = COALESCE($4, username_source),
        provisional_id = CASE WHEN $5 THEN NULL ELSE provisional_id END, updated_at = statement_timestamp() WHERE id = $1`,
      [userId, email, username, usernameSource, clearProvisional === true]), 1);
    },
    async clearEmailProofs(tx, userId) {
      await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind IN ('password_reset', 'email_verification')",
        [userId]);
    },
    async writeProvider(tx, { userId, provider, subject, profile, tokenExpiresAt }) {
      requireRowCount(await tx.query(`INSERT INTO provider_identities (id, user_id, provider, provider_subject, profile,
          token_expires_at, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, statement_timestamp(), statement_timestamp())
        ON CONFLICT (provider, provider_subject) DO UPDATE SET profile = EXCLUDED.profile,
          token_expires_at = EXCLUDED.token_expires_at, updated_at = statement_timestamp()
        WHERE provider_identities.user_id = EXCLUDED.user_id`, [deterministicId('prv', userId, provider, subject), userId,
        provider, subject, JSON.stringify(pgJson(profile, { max: 4096, field: 'provider.profile' })),
        tokenExpiresAt == null ? null : new Date(tokenExpiresAt)]), 1);
    },
    async removeProvider(tx, { userId, provider, subject }) {
      requireRowCount(await tx.query(`DELETE FROM provider_identities WHERE user_id = $1 AND provider = $2
        AND provider_subject = $3`, [userId, provider, subject]), 1);
    },
    async bindInstallation(tx, { installationId, userId, token }) {
      const { rowCount } = await tx.query(`UPDATE account_installations SET user_id = $2, linked_at = statement_timestamp(),
          reserved_by = NULL, reserved_until = NULL
        WHERE installation_id = $1 AND (user_id = $2 OR (user_id IS NULL AND reserved_by = $3))`,
      [installationId, userId, token ?? '']);
      if (rowCount !== 1) throw failure('INSTALLATION_RESERVATION_LOST');
    },
    async associateSession(tx, { userId, sessionHash, installationId }) {
      const { rowCount } = await tx.query(`UPDATE auth_sessions SET installation_id = $3, last_seen_at = statement_timestamp()
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
      [userId, sessionHash, installationId]);
      if (rowCount !== 1) throw failure('SESSION_INVALID');
    },
    async insertSession(tx, { userId, sessionHash, installationId = null, expiresAt = null, clientKind = 'web' }) {
      if (!HASH.test(String(sessionHash))) throw failure('IDENTITY_INPUT_INVALID');
      // S1 (main 7acbd44): before a new session, the account's expired ones and those beyond the newest
      // MAX_SESSIONS_PER_ACCOUNT - 1 close with their capabilities. Every caller holds the user lock U.
      await tx.query(`WITH old AS (
        SELECT session_key_hash FROM auth_sessions WHERE user_id=$1 AND expires_at <= statement_timestamp()
        UNION ALL
        (SELECT session_key_hash FROM auth_sessions WHERE user_id=$1 AND expires_at > statement_timestamp()
         ORDER BY created_at DESC, session_key_hash DESC OFFSET $2)
      ), closed AS (
        DELETE FROM auth_sessions s USING old WHERE s.session_key_hash=old.session_key_hash
        RETURNING s.session_key_hash
      )
      UPDATE direct_capabilities c SET status='REVOKED', revoked_at=now(), revoke_reason='session_limit'
      FROM closed WHERE c.auth_session_hash=closed.session_key_hash AND c.user_id=$1 AND c.status IN ('ACTIVE', 'AUTHORIZED')`,
      [userId, MAX_SESSIONS_PER_ACCOUNT - 1]);
      requireRowCount(await tx.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at,
          installation_id, client_kind, last_seen_at)
        VALUES ($1, $2, statement_timestamp(), COALESCE(to_timestamp($3::float8 / 1000),
          statement_timestamp() + interval '1 millisecond' * $4), $5, $6, statement_timestamp())`,
      [sessionHash, userId, expiresAt, SESSION_TTL_MS, installationId, clientKind]), 1);
    },
    async generation(tx, userId) {
      return (await one(tx, 'SELECT auth_generation::text AS generation FROM users WHERE id = $1', [userId]))?.generation;
    },
    async readDisconnectSet(tx, userId, provider) {
      return (await tx.query(`SELECT p.provider_subject AS subject, u.username, u.username_source AS "usernameSource",
          EXISTS (SELECT 1 FROM provider_identities o WHERE o.user_id = u.id AND o.provider <> $2) AS "otherProvider",
          u.password_hash IS NOT NULL AS "passwordUsable", ver.email_hash AS "emailHash", lower(btrim(u.email)) AS email,
          ${UNIQUE_EMAIL} AS "uniqueEmail"
        FROM users u LEFT JOIN provider_identities p ON p.user_id = u.id AND p.provider = $2
        LEFT JOIN user_email_verifications ver ON ver.user_id = u.id WHERE u.id = $1`, [userId, provider])).rows
        .map(({ emailHash, email, uniqueEmail, ...row }) => ({ ...row,
          emailVerified: Boolean(email && uniqueEmail && emailHash === sha256String(email)) }))[0] ?? null;
    },
    ...createSignupStore(one),
  };
}

module.exports = { createAccountStore };
