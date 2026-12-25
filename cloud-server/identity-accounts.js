'use strict';

// E5 · P9-B. PostgreSQL adapter of the `sessions` + `sessions.accounts` port (contract §10, P8-A suite). It composes P2-A
// (identity-account-auth), P2-B (identity-account-mfa), P2-C (identity-account-delivery), P3 (identity-account-providers
// with identity-keys), P4 (identity-signups) and the P5 engine (oauth-flows, injected) on real transactions
// (identity-transaction). It lives beside the current API and is NOT connected before P10.
//
// One port command = one client and one transaction, sealed on `users.identity_command_id`, with the evidence (`ev`) of
// §2 deciding a lost COMMIT when there is one. KDF, network and mail stay outside; reads before a command never authorize.
// Errors leave the port with the contract names (§10): module codes are translated here, once (see contractError).

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomBytes, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { normalizeEmail, sha256String } = require('./auth-helpers');
const { PASSWORD_HASH_ALGORITHM, hashPassword } = require('./password-kdf');
const { pgJson, pgText } = require('./identity-input');
const { failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { ACTIVE_PENDING_STATES, deterministicId, digest, stableUserId } = require('./identity-primitives');
const { formatManualCode, normalizeManualCode, randomManualCode } = require('./pending-signup-runtime');
const { decryptSecretFromStorage, encryptSecretForStorage } = require('./secret-envelope');
const { normalizeSecretKeyring } = require('./secret-keyring');
const auth = require('./identity-account-auth');
const { createIdentityAccountMfa } = require('./identity-account-mfa');
const { createDeliveryPreparer, createDeliveryProcessor } = require('./identity-account-delivery');
const { createIdentityAccountProviders } = require('./identity-account-providers');
const { createIdentitySignups } = require('./identity-signups');
const { emailKey, lockIdentityKeys } = require('./identity-keys');
const { createSealedCommand } = require('./identity-admission');
const { bindInstallation, lockInstallation: lockInstallationRow, readOwner, unbindInstallation } = require('./identity-installations');
const { SESSION_MAX_AGE_MS, SESSION_TTL_MS } = require('./session-authority');

const RESET_CODE_LIMIT = 5;
const MAX_SESSIONS_PER_ACCOUNT = 500;
const OAUTH_RESERVATION_MS = 300_000;
const HASH = /^[0-9a-f]{64}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const LIVE_USER = `u.provisional_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`;
const UNIQUE_EMAIL = `NOT EXISTS (SELECT 1 FROM users other
  WHERE other.id <> u.id AND lower(btrim(other.email)) = lower(btrim(u.email)))`;
const LIVE_SESSION = `FROM auth_sessions s JOIN users u ON u.id = s.user_id
  LEFT JOIN account_installations i ON i.installation_id = s.installation_id AND i.user_id = s.user_id
  LEFT JOIN vaults v ON v.user_id = s.user_id
  WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER}`;
const ms = column => `(extract(epoch from ${column}) * 1000)::float8`;
const NOW_MS = `SELECT ${ms('clock_timestamp()')} AS now`;

// pending_signups: the P4 store speaks database milliseconds; PostgreSQL keeps timestamptz.
const SIGNUP_TIMES = new Set(['challenge_expires_at', 'last_requested_at', 'last_sent_at', 'verified_at', 'expires_at',
  'created_at', 'updated_at', 'activation_until', 'archived_at']);
const SIGNUP_COLUMNS = ['id', 'email_normalized', 'username_base', 'password_hash', 'password_salt', 'installation_id',
  'continuation_hash', 'link_token_hash', 'manual_code_hash', 'challenge_expires_at', 'challenge_failures', 'resend_count',
  'last_requested_at', 'last_sent_at', 'status', 'verified_at', 'activated_user_id', 'expires_at', 'created_at',
  'updated_at', 'activation_id', 'activation_until', 'archived_at', 'activation_error'];
const SIGNUP_WRITABLE = new Set(SIGNUP_COLUMNS.filter(column => !['created_at', 'updated_at'].includes(column)));
const SIGNUP_SELECT = SIGNUP_COLUMNS.map(column => SIGNUP_TIMES.has(column) ? `${ms(column)} AS ${column}`
  : column === 'activation_id' ? 'activation_id::text AS activation_id' : column).join(', ');

function signupValues(row) {
  const columns = Object.keys(row);
  if (!columns.length || columns.some(column => !SIGNUP_WRITABLE.has(column))) throw failure('IDENTITY_TX_ABORTED');
  return { columns, values: columns.map(column => row[column]),
    cast: (column, n) => (SIGNUP_TIMES.has(column) ? `to_timestamp($${n}::float8 / 1000)`
      : column === 'activation_id' ? `$${n}::uuid` : `$${n}`) };
}

function mapDelivery(row) {
  return row && { id: row.id, kind: row.kind, userId: row.user_id, signupId: row.signup_id, subjectRef: row.subject_ref,
    expiresAt: row.expires_at, state: row.state, attempts: row.attempt_count, claimId: row.claim_id,
    claimUntil: row.claim_until, secret: { ciphertext: row.secret_ciphertext, nonce: row.secret_nonce,
      keyVersion: row.secret_key_version } };
}
const DELIVERY_COLUMNS = `id, kind, user_id, signup_id, subject_ref, expires_at, state, attempt_count, claim_id, claim_until,
  secret_ciphertext, secret_nonce, secret_key_version`;
const DELIVERY_FIELDS = { state: 'state', claimId: 'claim_id', claimUntil: 'claim_until', attempts: 'attempt_count',
  errorCode: 'last_error_code', availableAt: 'available_at', sentAt: 'sent_at' };

// One deadline and one attempt counter per port command (§3.2). P3/P4 retry through retryIdentityCommand, so each of
// their transactions runs once (maxAttempts: 1) on what is left of the command's deadline.
const commandBudget = new AsyncLocalStorage();
const MAX_COMMAND_ATTEMPTS = 3;

// Opens the command context of one port call: its seal target, its deadline and its attempt counter.
function inCommand({ seal = false, user = null, timeoutMs = 5000, sessionEvidence = true } = {}, start) {
  return commandBudget.run({ attempts: 0, seal, user, timeoutMs, sessionEvidence,
    deadlineAt: performance.now() + timeoutMs },
    () => Promise.resolve().then(start));
}

function attemptOptions(commandOptions) {
  const context = commandBudget.getStore();
  if (!context) return { ...commandOptions, maxAttempts: 1 };
  context.attempts += 1;
  if (context.attempts > MAX_COMMAND_ATTEMPTS) throw failure('IDENTITY_TX_UNAVAILABLE');
  const remaining = Math.floor(context.deadlineAt - performance.now());
  if (remaining < 1) throw failure('IDENTITY_TX_TIMEOUT');
  return { ...commandOptions, maxAttempts: 1, timeoutMs: Math.min(context.timeoutMs, remaining) };
}

// P3 ↔ P5 (§3.3). P5 (oauth-flows) decides with assertActive/verified/claimCompletion/finish/consume and evidence that
// only PostgreSQL gives: the epoch of the live guard holder, G, the live session, the provider subject and whether the
// last bump is visible in the start snapshot. Nothing here copies a value from the claim into the evidence.
const GUARD_EPOCH = `SELECT substring(a.application_name from '^beatgaler-single-cloud-guard:([0-9a-f]{32})$') AS epoch
  FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
  WHERE NOT pg_is_in_recovery() AND l.locktype = 'advisory'
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid = (x'42475343'::bigint)::oid AND l.objid = (x'4c4f5544'::bigint)::oid
    AND l.objsubid = 1 AND l.mode = 'ExclusiveLock' AND l.granted
    AND a.application_name LIKE 'beatgaler-single-cloud-guard:%'`;

async function guardEpoch(query) {
  await query('SELECT pg_stat_clear_snapshot()');
  const epochs = (await query(GUARD_EPOCH)).rows.map(row => row.epoch).filter(Boolean);
  return epochs.length === 1 ? epochs[0] : null;
}

// `target` = { userId, subject }: the user whose row is read, and the subject the candidate claims. A provisional user
// proves that subject only if its provisional_id is exactly oauth:<provider>:<sha256(subject)>, compared in SQL.
async function readFlowEvidence(query, claim, target) {
  const evidence = { epoch: await guardEpoch(query), userId: null, g: null, sessionHash: null, providerSubject: null,
    snapshotVisible: false, provisional: false, bumpedHere: false };
  const { userId = null, subject = null } = target ?? {};
  if (typeof userId !== 'string' || !userId) return evidence;
  const row = (await query(`SELECT u.id, u.auth_generation::text AS g, u.provisional_id IS NOT NULL AS provisional,
      CASE WHEN u.provisional_id IS NOT NULL THEN
          CASE WHEN $5::text IS NOT NULL AND u.provisional_id = 'oauth:' || $2 || ':' || encode(sha256(convert_to($5, 'UTF8')), 'hex')
            THEN $5 END
        ELSE (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = u.id AND p.provider = $2) END AS subject,
      (SELECT s.session_key_hash FROM auth_sessions s WHERE s.user_id = u.id AND s.session_key_hash = $3
        AND s.expires_at > statement_timestamp()) AS session,
      ($4::text IS NOT NULL AND (u.auth_bump_xid IS NULL OR pg_visible_in_snapshot(u.auth_bump_xid, $4::pg_snapshot)))
        AS visible,
      COALESCE(u.auth_bump_xid = pg_current_xact_id_if_assigned(), false) AS bumped_here
    FROM users u WHERE u.id = $1 AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`,
  [userId, claim.provider, claim.expected?.sessionHash ?? null, claim.snapshot ?? null, subject])).rows[0];
  if (!row) return evidence;
  return { ...evidence, userId: row.id, g: row.g, sessionHash: row.session, providerSubject: row.subject,
    snapshotVisible: row.visible === true, provisional: row.provisional === true, bumpedHere: row.bumped_here === true };
}

// The P3 flow of one P5 claim. `user()` (required) names the target whose evidence is read. In a transaction the
// evidence is read at the start of the attempt (`begin`); after the work it stands only if the epoch is the same and G
// moved by nothing but this transaction's own bump (`settle`). The final admission (admit: true) happens only inside
// the synchronous beforeCommit of the completing command (`during`).
function createOAuthFlow({ flows, claim, user, registrationOpen = false }) {
  if (!claim || typeof claim.flowId !== 'string' || typeof user !== 'function' ||
      typeof flows?.assertActive !== 'function') throw failure('OAUTH_FLOW_INVALID');
  let evidence = null;
  let start = null;
  let hook = false;
  let completing = false;
  const check = () => {
    if (!evidence || flows.assertActive(claim, evidence, { admit: hook && completing }) !== true) {
      throw failure('OAUTH_FLOW_INVALID');
    }
  };
  const flow = Object.freeze({
    id: claim.flowId, provider: claim.provider, purpose: claim.purpose, installationId: claim.installationId,
    clientKind: 'web', registrationOpen, authorityEpoch: claim.epoch, startSnapshot: claim.snapshot ?? undefined,
    userId: claim.expected?.userId ?? null, generation: claim.expected?.g ?? null,
    sessionHash: claim.expected?.sessionHash ?? null,
    assertCurrent: check,
    // Delivery goes through reservePoll/consume (confirmProviderDelivery of the port), never through P3.
    assertDeliverable: () => { throw failure('OAUTH_FLOW_INVALID'); },
  });
  return {
    flow,
    async refresh(query) {
      evidence = await readFlowEvidence(query, claim, user());
      return evidence;
    },
    async begin(query) {
      start = await this.refresh(query);
    },
    async settle(query) {
      const after = await readFlowEvidence(query, claim, user());
      const moved = start?.g == null ? null : String(BigInt(start.g) + (after.bumpedHere ? 1n : 0n));
      evidence = start && after.epoch === start.epoch && after.userId === start.userId && after.g === moved ? start : null;
    },
    during(fn) {
      hook = true;
      try {
        return fn();
      } finally {
        hook = false;
      }
    },
    complete() {
      if (!evidence || !flows.claimCompletion(claim, evidence)) throw failure('OAUTH_FLOW_INVALID');
      completing = true;
    },
  };
}

// FINAL delivery (consume) needs the session, its installation and the link, read under U FOR SHARE.
async function readDeliveryEvidence(query, ticket) {
  const epoch = await guardEpoch(query);
  const row = (await query(`SELECT u.id, u.auth_generation::text AS g, s.session_key_hash AS session,
      s.installation_id AS installation, (i.user_id = u.id AND s.installation_id = i.installation_id) AS associated
    FROM users u LEFT JOIN auth_sessions s ON s.user_id = u.id AND s.session_key_hash = $2
      AND s.expires_at > statement_timestamp()
    LEFT JOIN account_installations i ON i.installation_id = $3
    WHERE u.id = $1 AND ${LIVE_USER}`, [ticket.userId, ticket.sessionHash, ticket.installationId])).rows[0];
  return { epoch, userId: row?.id ?? null, g: row?.g ?? null, sessionHash: row?.session ?? null,
    sessionLive: Boolean(row?.session), installationId: row?.installation ?? null, associated: row?.associated === true };
}

// identity-installations turns an unexpected SQL error into INSTALLATION_AUTHORITY_UNAVAILABLE without its SQLSTATE.
// The port keeps the raw error of the call and rethrows it, so 55P03 is IDENTITY_TX_UNAVAILABLE and the rest alerts.
async function viaInstallations(tx, call) {
  let raw = null;
  const query = (sql, values) => tx.query(sql, values).catch(error => {
    raw = error;
    throw error;
  });
  try {
    return await call(query);
  } catch (error) {
    if (error?.code === 'INSTALLATION_AUTHORITY_UNAVAILABLE' && raw) throw raw;
    throw error;
  }
}

async function hasSession(tx, { userId, sessionHash, installationId }) {
  const { rowCount } = await tx.query(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp() AND ${LIVE_USER}
      AND ($3::text IS NULL OR (s.installation_id = $3 AND EXISTS (SELECT 1 FROM account_installations i
        WHERE i.installation_id = $3 AND i.user_id = s.user_id)))`, [userId, sessionHash, installationId ?? null]);
  return rowCount === 1;
}

function revokeCapabilities(tx, userId, reason) {
  return tx.query(`UPDATE direct_capabilities SET status = 'REVOKED', revoked_at = statement_timestamp(), revoke_reason = $2
    WHERE user_id = $1 AND status IN ('ACTIVE', 'AUTHORIZED')`, [userId, reason]);
}

// The store of P3 and P4. `tx` null means a detached autocommit read (never an authorization).
function createAccountStore({ pool, transactions, commandOptions = {} }) {
  const q = tx => (tx ? tx.query : (sql, values) => pool.query(sql, values));
  const one = async (tx, sql, values) => (await q(tx)(sql, values)).rows[0] ?? null;
  const userShape = `jsonb_build_object('id', u.id, 'username', u.username, 'usernameSource', u.username_source,
    'email', lower(btrim(u.email)), 'generation', u.auth_generation::text, 'provisionalId', u.provisional_id,
    'deleted', EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id),
    'xSubject', (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = u.id AND p.provider = 'x'))`;
  // A vault is ready for a provisional while nothing has used the account yet (Ola 2: a vault has no chat to share).
  const vaultUse = user => `EXISTS (SELECT 1 FROM vaults vv WHERE vv.user_id = ${user}) AND (
    EXISTS (SELECT 1 FROM catalog_libraries x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM library_beats x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM entitlements x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM billing_customers x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM billing_checkout_requests x WHERE x.user_id = ${user}))`;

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
    // P3 runs without a witness of its own: its result names the user and, when it issues or associates one, the session
    // (ev). FINAL delivery writes nothing, so no seal. P4 brings its own witness.
    async run(work, { beforeCommit = null, witness = null } = {}) {
      const options = attemptOptions(commandOptions);
      const context = commandBudget.getStore();
      // An OAuth flow (P5 claim) re-reads its evidence in PostgreSQL at the start of the attempt and after the work, so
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
      // Seal (§2.3, §4.2) only when the port asked for it: FINAL delivery and reads write nothing. ev = the session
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

    // P4 (identity-signups): rows in database milliseconds.
    readSignup: (tx, id) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups WHERE id = $1`, [id]),
    readSignupByEmail: (tx, email) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups
      WHERE email_normalized = $1 AND archived_at IS NULL`, [email]),
    async lockSignup(tx, id) {
      await tx.query('SELECT 1 FROM pending_signups WHERE id = $1 FOR UPDATE', [id]);
    },
    async updateSignup(tx, id, patch) {
      const { columns, values, cast } = signupValues(patch);
      requireRowCount(await tx.query(`UPDATE pending_signups SET ${columns.map((column, i) => `${column} = ${cast(column, i + 2)}`)
        .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...values]), 1);
    },
    async insertSignup(tx, row) {
      const { columns, values, cast } = signupValues(row);
      requireRowCount(await tx.query(`INSERT INTO pending_signups (${columns.join(', ')}, created_at, updated_at)
        VALUES (${columns.map((column, i) => cast(column, i + 1)).join(', ')}, statement_timestamp(), statement_timestamp())`,
      values), 1);
    },
    async emailOwner(tx, email) {
      return one(tx, 'SELECT id FROM users WHERE lower(btrim(email)) = $1 ORDER BY id LIMIT 1', [email]);
    },
    async readEvidence(tx, { signupId, userId, installationId }) {
      const row = await one(tx, `SELECT
        (SELECT to_jsonb(x) FROM (SELECT id, provisional_id, email, username, username_source, password_hash, password_salt,
          password_hash_algorithm FROM users WHERE id = $2) x) AS "user",
        EXISTS (SELECT 1 FROM account_tombstones WHERE user_id = $2) AS tombstone,
        (SELECT jsonb_build_object('user_id', v.user_id, 'telegram_chat_id', v.telegram_chat_id, 'used', ${vaultUse('$2')})
          FROM vaults v WHERE v.user_id = $2) AS vault,
        (SELECT jsonb_build_object('installation_id', i.installation_id, 'user_id', i.user_id, 'token', i.reserved_by)
          FROM account_installations i WHERE i.installation_id = $3) AS installation,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('step', l.step, 'state', l.state, 'attempt_count', l.attempt_count,
          'started_at', l.started_at, 'completed_at', l.completed_at, 'last_error_code', l.last_error_code,
          'idempotency_key', l.idempotency_key, 'external_ref', l.external_ref) ORDER BY l.step)
          FROM auth_provisioning_ledger l WHERE l.signup_id = $1), '[]'::jsonb) AS ledger,
        (EXISTS (SELECT 1 FROM auth_sessions WHERE user_id = $2) OR EXISTS (SELECT 1 FROM provider_identities WHERE user_id = $2)
          OR EXISTS (SELECT 1 FROM account_tokens WHERE user_id = $2)) AS "otherEffects"`,
      [signupId, userId, installationId ?? null]);
      return { ...row, user: row.user ?? null, vault: row.vault ?? null, installation: row.installation ?? null };
    },
    async codeFailures(tx, { scope, email, windowMs }) {
      const row = await one(tx, `SELECT request_count FROM auth_rate_limit_buckets WHERE scope = $1 AND key_hash = $2
        AND window_started_at > clock_timestamp() - interval '1 millisecond' * $3`, [scope, sha256String(email), windowMs]);
      return Number(row?.request_count ?? 0);
    },
    // The durable bucket of auth-durable-abuse-controls, inside the command and on the PostgreSQL clock.
    async consumeCodeFailure(tx, { scope, email, limit, windowMs }) {
      const window = "interval '1 millisecond' * $3";
      const reset = `b.window_started_at <= clock_timestamp() - ${window}`; // the target is aliased: b, not the table name
      const row = await one(tx, `INSERT INTO auth_rate_limit_buckets AS b (scope, key_hash, window_started_at, request_count,
          expires_at, updated_at)
        VALUES ($1, $2, clock_timestamp(), 1, clock_timestamp() + ${window}, clock_timestamp())
        ON CONFLICT (scope, key_hash) DO UPDATE SET
          window_started_at = CASE WHEN ${reset} THEN clock_timestamp() ELSE b.window_started_at END,
          request_count = CASE WHEN ${reset} THEN 1 ELSE b.request_count + 1 END,
          expires_at = CASE WHEN ${reset} THEN clock_timestamp() + ${window} ELSE b.window_started_at + ${window} END,
          updated_at = clock_timestamp()
        RETURNING request_count`, [scope, sha256String(email), windowMs]);
      return { allowed: Number(row.request_count) <= limit };
    },
    // §4.2 fence: a live reservation of another token is never overwritten (0 rows → INSTALLATION_CLAIM_BUSY).
    async reserveInstallation(tx, { installationId, token, until }) {
      const { rowCount } = await tx.query(`INSERT INTO account_installations AS i (installation_id, reserved_by, reserved_until)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (installation_id) DO UPDATE SET reserved_by = EXCLUDED.reserved_by,
          reserved_until = EXCLUDED.reserved_until
        WHERE i.user_id IS NULL AND (i.reserved_by IS NULL OR i.reserved_until <= clock_timestamp() OR i.reserved_by = $2)`,
      [installationId, token, until]);
      if (rowCount !== 1) throw failure('INSTALLATION_CLAIM_BUSY');
    },
    async releaseReservation(tx, installationId, token) {
      await tx.query('DELETE FROM account_installations WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2',
        [installationId, token]);
    },
    async finishUser(tx, { userId, username, email, hash, salt }) {
      requireRowCount(await tx.query(`UPDATE users SET username = $2, username_source = 'beatgaler', email = $3,
          password_hash = $4, password_salt = $5, password_hash_algorithm = $6, provisional_id = NULL,
          updated_at = statement_timestamp()
        WHERE id = $1 AND provisional_id IS NOT NULL`, [userId, username, email, hash, salt, PASSWORD_HASH_ALGORITHM]), 1);
    },
    async writeVerification(tx, { userId, emailHash, verifiedAt }) {
      requireRowCount(await tx.query(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (user_id) DO UPDATE SET email_hash = EXCLUDED.email_hash, verified_at = EXCLUDED.verified_at`,
      [userId, emailHash, verifiedAt]), 1);
    },
    async stampFailure(tx, userId) {
      requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1', [userId, tx.commandId]), 1);
    },
  };
}

// Module codes stay inside; the port answers with the contract names of §10 and a closed list of current codes.
const CONTRACT_CODES = Object.freeze({
  IDENTITY_PROOF_INVALID: 'ACCOUNT_PROOF_STALE', // stale G or S-bound proof; HTTP keeps each route's credential rejection
  EMAIL_VERIFICATION_REQUIRED: 'PASSWORD_VERIFIED_EMAIL_REQUIRED',
  SIGNUP_ACTIVATION_INVALID: 'SIGNUP_CONCESSION_LOST',
  '40P01': 'IDENTITY_TX_UNAVAILABLE', '40001': 'IDENTITY_TX_UNAVAILABLE', '55P03': 'IDENTITY_TX_UNAVAILABLE',
  '57014': 'IDENTITY_TX_UNAVAILABLE', // §15.2: only the executor's own statement_timeout can cancel these statements
  IDENTITY_SET_CHANGED: 'IDENTITY_TX_UNAVAILABLE',
  IDENTITY_ACCOUNT_RESTART: 'IDENTITY_TX_UNAVAILABLE',
});
// What may leave the port as it is. Anything else (driver codes, ERR_*, other SQLSTATE, internal codes) becomes
// SESSION_AUTHORITY_UNAVAILABLE and raises an alert with the SQLSTATE and the constraint name only.
const PASS_CODES = new Set(['ACCOUNT_PROOF_STALE', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_RETENTION_POLICY_REQUIRED',
  'IDENTITY_CONFLICT', 'IDENTITY_INPUT_INVALID', 'IDENTITY_TX_UNAVAILABLE', 'IDENTITY_TX_TIMEOUT',
  'IDENTITY_COMMIT_INDETERMINATE', 'LAST_SIGNIN_METHOD_REQUIRED', 'PASSWORD_VERIFIED_EMAIL_REQUIRED', 'PASSWORD_POLICY',
  'PUBLIC_REGISTRATION_CLOSED', 'REAUTH_REQUIRED', 'REAUTH_SCOPE_DENIED', 'SESSION_AUTHORITY_UNAVAILABLE',
  'SESSION_INVALID', 'EMAIL_INVALID', 'USERNAME_BASE_INVALID', 'X_HANDLE_NOT_RECLAIMABLE']);
// Passes with its name but still alerts: identity-installations hides the SQLSTATE (the port rethrows it when it can).
const ALERTED_CODES = new Set(['INSTALLATION_AUTHORITY_UNAVAILABLE']);
const PASS_PREFIX = /^(?:INSTALLATION|SIGNUP|EMAIL_CHANGE|OAUTH|GOOGLE|PROVIDER|MFA)_[A-Z0-9_]+$/;
// 23505 → IDENTITY_CONFLICT with the field of the natural key (§2 rule 3 and §10).
const CONFLICT_FIELDS = [[/email/, 'email'], [/username|name/, 'name'], [/provider/, 'provider']];

async function contractError(error, permitElsewhere = async () => false, alert = () => {}) {
  const code = typeof error?.code === 'string' ? error.code : null;
  let next = CONTRACT_CODES[code] ?? code;
  let field;
  if (code === 'REAUTH_REQUIRED' && await permitElsewhere().catch(() => false) === true) next = 'REAUTH_SCOPE_DENIED';
  else if (code === '23505') {
    next = 'IDENTITY_CONFLICT';
    field = CONFLICT_FIELDS.find(([pattern]) => pattern.test(String(error.constraint ?? '')))?.[1];
  } else if (ALERTED_CODES.has(next) || (!PASS_CODES.has(next) && !PASS_PREFIX.test(next ?? ''))) {
    if (!ALERTED_CODES.has(next)) next = 'SESSION_AUTHORITY_UNAVAILABLE';
    if (code !== 'SESSION_AUTHORITY_UNAVAILABLE') {
      try {
        const sqlState = [code, error?.sqlState].find(value => SQLSTATE.test(value ?? '')) ?? null; // COMMIT rejections
        alert({ event: 'IDENTITY_PORT_UNEXPECTED', sqlState,
          constraint: typeof error?.constraint === 'string' ? error.constraint : null });
      } catch { /* an alert never changes the answer */ }
    }
  }
  const translated = failure(next);
  translated.cause = error; // for the error log only (error-log.js); the answer never carries it
  if (field) translated.field = field;
  // The executor wraps work errors (cause = the module error): keep the module's retry hint.
  const retryAfterMs = error?.retryAfterMs ?? (code && error?.cause?.code === code ? error.cause.retryAfterMs : undefined);
  if (retryAfterMs !== undefined) translated.retryAfterMs = retryAfterMs;
  throw translated;
}

function createPostgresAccounts({ pool, transactions, keyring: keyringConfig, signupPepper, commandOptions = {},
  derivePassword = hashPassword, staleMs, resetTtlMs = 15 * 60_000, verificationTtlMs = 24 * 60 * 60_000,
  emailChangeTtlMs = 15 * 60_000, reauthTtlMs, alert = () => {}, oauthFlows = null, providerRegistrationOpen = false }) {
  const keyring = normalizeSecretKeyring(keyringConfig);
  const store = createAccountStore({ pool, transactions, commandOptions });
  const sealed = createSealedCommand(transactions, commandOptions);
  const detached = (sql, values) => pool.query(sql, values);
  // Reads leave through the same translation as commands.
  const read = work => Promise.resolve().then(() => work(detached)).catch(error => contractError(error, undefined, alert));
  // Expiries come from the PostgreSQL clock, like every check that later compares them.
  const clock = () => read(() => store.now(null));
  const prepareDelivery = createDeliveryPreparer({ createId: () => `dlv_${randomUUID()}`,
    encrypt: (text, { aad }) => encryptSecretForStorage(text, { key: keyring.encryptKey,
      keyVersion: keyring.activeKeyVersion, aad }) });
  const decrypt = (secret, { aad }) => JSON.parse(decryptSecretFromStorage({ ciphertext: Buffer.from(secret.ciphertext, 'base64'),
    nonce: Buffer.from(secret.nonce, 'base64'), keyVersion: Number(secret.keyVersion) }, { resolveKey: keyring.resolveKey, aad }));

  async function enqueue(tx, delivery) {
    requireRowCount(await tx.query(`INSERT INTO auth_delivery_outbox (id, idempotency_key, signup_id, user_id, kind,
        subject_ref, destination_hash, public_payload, secret_ciphertext, secret_nonce, secret_key_version, state, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, 'PENDING', $12)`, [delivery.id,
      `${delivery.kind}:${delivery.subjectRef ?? delivery.id}`, delivery.signupId, delivery.userId, delivery.kind, delivery.subjectRef,
      delivery.destinationHash, JSON.stringify(pgJson(delivery.publicPayload, { max: 1024, field: 'delivery.public' })),
      delivery.secret.ciphertext, delivery.secret.nonce, delivery.secret.keyVersion,
      delivery.expiresAt == null ? null : new Date(delivery.expiresAt)]), 1);
    return { id: delivery.id };
  }
  async function cancelDeliveries(tx, { userId = null, signupId = null, kind = null, subjectRef = null }) {
    if ((userId == null) === (signupId == null)) throw failure('IDENTITY_TX_ABORTED');
    const { rowCount } = await tx.query(`UPDATE auth_delivery_outbox SET state = 'CANCELLED', claim_id = NULL,
        claim_until = NULL, updated_at = statement_timestamp()
      WHERE (CASE WHEN $1::text IS NOT NULL THEN user_id = $1 ELSE signup_id = $2 END)
        AND state IN ('PENDING', 'SENDING', 'RETRYABLE') AND ($3::text IS NULL OR kind = $3)
        AND ($4::text IS NULL OR subject_ref = $4)`, [userId, signupId, kind, subjectRef]);
    return rowCount;
  }
  const accountAuth = auth.createIdentityAccountAuth({ prepareDelivery, enqueue, cancelDeliveries,
    lockEmail: (tx, email) => lockIdentityKeys(tx, [emailKey(email)]) });
  // P2-A prepares every account mail ({ email, token }, read by P2-C and the worker).
  const prepareMail = input => accountAuth.prepareMail(input);
  const bump = (tx, userId, consumeProof) => accountAuth.bump(tx, userId, consumeProof);
  const mfa = createIdentityAccountMfa({ bump, keyring, reauthTtlMs, derivePassword });
  const providers = createIdentityAccountProviders({ store, bump });
  const signups = createIdentitySignups({ store, prepareDelivery, enqueue, cancelDeliveries, bump, pepper: signupPepper,
    derivePassword, staleMs });
  const processor = createDeliveryProcessor({ decrypt, signupPepper, createClaimId: randomUUID, alert,
    send: () => { throw failure('IDENTITY_TX_ABORTED'); },
    store: {
      transact: work => transactions.run(work, commandOptions),
      now: store.now,
      async lockNext(tx) {
        return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox
          WHERE (state IN ('PENDING', 'RETRYABLE') AND available_at <= clock_timestamp())
            OR (state = 'SENDING' AND (claim_until IS NULL OR claim_until <= clock_timestamp()))
          ORDER BY available_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]);
      },
      async lockById(tx, id) {
        return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox WHERE id = $1 FOR UPDATE`,
          [id])).rows[0]);
      },
      async update(tx, id, fields) {
        const entries = Object.entries(fields).map(([key, value]) => {
          if (!DELIVERY_FIELDS[key]) throw failure('IDENTITY_TX_ABORTED');
          return [DELIVERY_FIELDS[key], typeof value === 'number' && key !== 'attempts' ? new Date(value) : value];
        });
        requireRowCount(await tx.query(`UPDATE auth_delivery_outbox SET ${entries.map(([column], i) => `${column} = $${i + 2}`)
          .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...entries.map(([, value]) => value)]), 1);
      },
      async readCurrent(tx, row) {
        const now = await store.now(tx);
        if (row.kind === 'signup_verification') {
          const current = (await tx.query(`SELECT id AS "signupId", status, email_normalized AS email, expires_at AS "expiresAt",
              challenge_expires_at AS "challengeExpiresAt", link_token_hash AS "linkHash", manual_code_hash AS "codeHash",
              false AS deleted FROM pending_signups WHERE id = $1 AND archived_at IS NULL`, [row.signupId])).rows[0] ?? null;
          return { current, now };
        }
        const { rows: [current = null] } = await tx.query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS "accountEmail",
            EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id) AS deleted,
            t.token_hash AS "tokenRef", t.expires_at AS "tokenExpiresAt",
            c.request_id AS "changeRef", c.expires_at AS "changeExpiresAt", c.state AS "changeState", c.new_email AS "changeEmail"
          FROM users u LEFT JOIN account_tokens t ON t.user_id = u.id AND t.token_hash = $2 AND t.kind = $3
          LEFT JOIN auth_email_changes c ON c.user_id = u.id AND c.request_id = $2
          WHERE u.id = $1 AND u.provisional_id IS NULL`, [row.userId, row.subjectRef, row.kind]);
        if (!current) return { current: null, now };
        const base = { userId: current.userId, deleted: current.deleted, accountEmail: current.accountEmail };
        if (row.kind === 'email_change_confirmation') {
          return { now, current: { ...base, subjectRef: current.changeRef, expiresAt: current.changeExpiresAt,
            status: current.changeState, email: current.changeEmail } };
        }
        return { now, current: { ...base, subjectRef: current.tokenRef, expiresAt: current.tokenExpiresAt,
          consumed: current.tokenRef === null, email: current.accountEmail } };
      },
      async markSignupSent({ signupId, proof }) {
        await pool.query(`UPDATE pending_signups SET status = 'CODE_SENT', last_sent_at = clock_timestamp(),
            updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'DELIVERY_PENDING' AND link_token_hash = $2 AND manual_code_hash = $3`,
        [signupId, proof?.linkHash, proof?.codeHash]);
      },
    },
  });

  async function permitElsewhere(actor) {
    if (!actor?.permitHash) return false;
    const { rowCount } = await pool.query(`SELECT 1 FROM account_tokens WHERE user_id = $1 AND token_hash = $2
      AND kind = 'reauth' AND session_key_hash <> $3 AND consumed_at IS NULL AND expires_at > statement_timestamp()`,
    [actor.userId, actor.permitHash, actor.sessionHash]);
    return rowCount === 1;
  }
  // Each port call is one command: one deadline and at most 3 transactions, shared by the retries of P3/P4 (§3.2).
  // `seal` and `user` tell store.run which user carries the seal when the module's result does not name one.
  const guard = (actor, start, options) => inCommand({ timeoutMs: commandOptions.timeoutMs, ...options }, start)
    .catch(error => contractError(error, () => permitElsewhere(actor), alert));
  // A sealed account command on the actor's (or target's) user.
  const command = (userId, options, work, actor = null) => guard(actor, () => (async () => {
    if (typeof userId !== 'string' || !userId) throw failure('SESSION_INVALID');
    return sealed({ user: userId, ...options }, work);
  })());
  // Saved rejections (counter, EXPIRED, FAILED, CONFLICT) commit first and are thrown after the COMMIT.
  const settle = value => {
    if (value?.code) throw Object.assign(failure(value.code), value.retryAfterMs ? { retryAfterMs: value.retryAfterMs } : {});
    if (value && typeof value === 'object' && 'evidence' in value) {
      const { evidence, ...rest } = value;
      return rest;
    }
    return value;
  };
  const exists = (sql, values) => async tx => (await tx.query(sql, values)).rowCount === 1;
  const changeEvidence = (userId, requestId) => async (tx, value) => {
    const evidence = value?.evidence;
    if (evidence) {
      // A saved rejection also needs this command's seal: two wrong codes at once must not count as one.
      const sealed = await tx.query('SELECT 1 FROM users WHERE id = $1 AND identity_command_id = $2', [userId, tx.commandId]);
      return sealed.rowCount === 1 && (await tx.query(`SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2 AND token_hash = $3
        AND state = $4${'attempts' in evidence ? ' AND attempt_count = $5' : ''}`, [userId, evidence.requestId,
        evidence.tokenHash, evidence.state ?? 'CONFIRMED', ...('attempts' in evidence ? [evidence.attempts] : [])]))
        .rowCount === 1;
    }
    return exists('SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2', [userId, requestId])(tx);
  };
  const codesEvidence = userId => async (tx, value) => {
    const { rows } = await tx.query('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1 ORDER BY code_hash', [userId]);
    return Array.isArray(value?.recovery_codes) && rows.length === value.recovery_codes.length &&
      rows.map(row => row.code_hash).join() === value.recovery_codes.map(sha256String).sort().join();
  };
  // One bridge per P5 claim; `target` is set only from a candidate that P5 then verifies against PostgreSQL.
  const bridges = new WeakMap();
  function bridgeFor(claim) {
    if (!oauthFlows) throw failure('OAUTH_FLOW_INVALID');
    let state = bridges.get(claim);
    if (!state) {
      state = { target: claim?.expected ? { userId: claim.expected.userId, subject: null } : null, verified: false };
      state.bridge = createOAuthFlow({ flows: oauthFlows, claim, registrationOpen: providerRegistrationOpen,
        user: () => state.target });
      bridges.set(claim, state);
    }
    return state;
  }
  function providerCommand(claim, options, work) {
    return guard(null, async () => {
      const state = bridgeFor(claim);
      commandBudget.getStore().oauth = state.bridge;
      return work(state, state.bridge.flow);
    }, options);
  }
  async function verify(claim, state, { userId, generation, subject }) {
    state.target = { userId, subject };
    const evidence = await state.bridge.refresh(detached);
    if (!oauthFlows.verified(claim, { userId, g: generation, providerSubject: subject, provisional: evidence.provisional },
      evidence)) throw failure('OAUTH_FLOW_INVALID');
    state.verified = true;
  }
  const newToken = prefix => `${prefix}_${randomBytes(32).toString('base64url')}`;
  // E2: reset and email-change codes are short (NNN-NNN, like the signup code). They are stored only as a keyed HMAC
  // bound to the account (and to the request for an email change), compared in constant time, single use, short lived
  // and invalidated after RESET_CODE_LIMIT / EMAIL_CHANGE_LIMIT wrong attempts.
  const codeHash = (label, ...parts) => {
    if (typeof signupPepper !== 'string' || !signupPepper) throw failure('IDENTITY_TX_ABORTED');
    return digest(signupPepper, label, parts.join('\0'));
  };
  const typedCode = value => normalizeManualCode(pgText(value ?? '', { max: 64, field: 'token' }));
  const changeCode = (userId, requestId) => {
    const code = randomManualCode();
    return { token: formatManualCode(code), tokenHash: codeHash('email-change-code', userId, requestId, code) };
  };
  const noticeOf = noticeId => noticeId ?? `ntc_${randomUUID()}`;

  async function lockActor(tx, actor) {
    if (!await auth.lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
    return auth.requireSession(tx, actor);
  }

  async function requestVerification({ actor = null, email, noticeId, timeoutMs }, kind = 'email_verification') {
    const ttlMs = kind === 'password_reset' ? resetTtlMs : verificationTtlMs;
    const address = pgText(email, { max: 254, field: 'email' });
    const deadline = timeoutMs === undefined ? null : performance.now() + Math.min(timeoutMs, 1200);
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (!(ms > 0)) throw failure('IDENTITY_TX_TIMEOUT');
      return ms;
    };
    async function lookup(query) {
      const candidate = await auth.emailCandidate(query, address);
      if (!candidate || (actor && actor.userId !== candidate.userId)) return null;
      const now = Number((await query(NOW_MS)).rows[0].now);
      return { ...candidate, now };
    }
    async function boundedLookup() {
      const lookupTimeout = remaining();
      let timer;
      let expired = false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(failure('IDENTITY_TX_TIMEOUT'));
        }, lookupTimeout);
      });
      const lookupOnClient = async () => {
        const client = await pool.connect();
        let discard = false;
        try {
          return await lookup(async (sql, values) => {
            if (expired) throw failure('IDENTITY_TX_TIMEOUT');
            const queryTimeout = remaining();
            try { return await client.query({ text: sql, values, query_timeout: queryTimeout }); }
            catch (error) { discard = true; throw error; }
          });
        } finally {
          client.release(discard);
        }
      };
      try { return await Promise.race([lookupOnClient(), timeout]); }
      finally { clearTimeout(timer); }
    }
    const candidate = await read(deadline === null ? lookup : boundedLookup);
    if (!candidate) return { queued: false };
    const code = kind === 'password_reset' ? randomManualCode() : null;
    const token = code ? formatManualCode(code) : newToken('evt');
    const tokenHash = code ? codeHash('password-reset-code', candidate.userId, code) : sha256String(token);
    const delivery = prepareMail({ kind, userId: candidate.userId, subjectRef: tokenHash, email: candidate.email, token,
      expiresAt: new Date(candidate.now + ttlMs) });
    const evidence = exists('SELECT 1 FROM account_tokens WHERE token_hash = $1', [tokenHash]);
    const work = tx => accountAuth.requestToken(tx, { actor, userId: candidate.userId, email: candidate.email,
      kind, tokenHash, delivery, noticeId: noticeOf(noticeId) });
    const result = deadline === null ? await command(candidate.userId, { evidence }, work, actor)
      : await createSealedCommand(transactions, {
        ...commandOptions, timeoutMs: remaining(), maxAttempts: 1,
      })({ user: candidate.userId, evidence }, work).catch(error => contractError(error, undefined, alert));
    return { queued: result !== null };
  }

  async function tokenOwner(kind, token) {
    const tokenHash = sha256String(pgText(token, { max: 512, field: 'token' }));
    const candidate = await read(query => auth.tokenCandidate(query, kind, tokenHash));
    if (!candidate) throw failure('ACCOUNT_TOKEN_INVALID');
    return { ...candidate, tokenHash };
  }

  // E2: the reset form sends the account's email with the code. A wrong code is a saved rejection on that account's
  // live code; the KDF runs only after a match.
  async function resetOwner(email, token) {
    const address = pgText(email ?? '', { max: 254, field: 'email' });
    const code = typedCode(token);
    const candidate = await read(query => auth.resetCandidate(query, address));
    if (!candidate) throw failure('ACCOUNT_TOKEN_INVALID');
    const tokenHash = code === null ? null : codeHash('password-reset-code', candidate.userId, code);
    if (tokenHash !== null && auth.sameHash(candidate.tokenHash, tokenHash)) return { ...candidate, tokenHash };
    settle(await command(candidate.userId, {}, tx => accountAuth.rejectResetCode(tx, { userId: candidate.userId,
      tokenHash: candidate.tokenHash, limit: RESET_CODE_LIMIT, windowMs: resetTtlMs })));
    throw failure('ACCOUNT_TOKEN_INVALID');
  }

  async function pendingChange(actor) {
    const prior = await read(query => accountAuth.emailChangeCandidate(query, actor.userId));
    if (!prior) throw failure('EMAIL_CHANGE_NOT_PENDING');
    return prior;
  }

  const sessions = {
    resolve: sessionHash => read(async query => (await query(`SELECT s.user_id, s.expires_at, u.username, u.username_source,
        u.email, s.installation_id, i.linked_at AS installation_linked_at, v.id AS vault_id,
        v.title AS vault_title, v.created_at AS vault_created_at ${LIVE_SESSION} AND s.session_key_hash = $1`,
    [sessionHash])).rows[0] ?? null),
    list: userId => read(async query => (await query(`SELECT s.session_key_hash, s.created_at, s.expires_at,
        s.installation_id, s.client_name, COALESCE(s.last_seen_at, s.created_at) AS last_seen_at
      ${LIVE_SESSION} AND s.user_id = $1 ORDER BY s.created_at DESC, s.session_key_hash`, [userId])).rows),
    // `issue` exists only for a known proof (§1.3): password login, after the KDF and the second factor. Order (§2.1):
    // U NKU and G → installation → recovery code → session. The login links a free installation, renews its own link,
    // or turns its own reservation (token) into the link; another live owner keeps it (INSTALLATION_CONFLICT).
    issue({ userId, proof, installationId = null, reservationToken = null, clientKind = 'web' }) {
      const token = randomBytes(32).toString('base64url');
      const sessionHash = sha256String(token);
      return command(userId, { evidence: tx => hasSession(tx, { userId, sessionHash, installationId }) }, async tx => {
        if (proof?.userId !== userId || proof.kind !== 'password') throw failure('IDENTITY_PROOF_INVALID');
        if (!await auth.lockUser(tx, userId)) throw failure('IDENTITY_PROOF_INVALID');
        await auth.requireProof(tx, proof);
        if (installationId !== null) {
          await viaInstallations(tx, async query => {
            await lockInstallationRow(query, installationId);
            await bindInstallation(query, { installationId, userId, token: reservationToken });
          });
        }
        if (proof.recoveryHash) await auth.spendRecoveryCode(tx, userId, proof.recoveryHash);
        await store.insertSession(tx, { userId, sessionHash, installationId, clientKind });
        return token;
      });
    },
    // Actor and target (§2.1): another session needs a live actor; a logout ends its own hash if it is still there.
    // A logout may name its installation: U → installation → session, and it unlinks only if it deleted the session
    // associated with that installation (or one without any), so a repeated logout never undoes another sign-in.
    revoke({ actor, target, installationId = null }) {
      return command(actor?.userId, {}, async tx => {
        if (!await auth.lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
        if (target !== actor.sessionHash) await auth.requireSession(tx, actor);
        if (installationId !== null) {
          if (target !== actor.sessionHash) throw failure('IDENTITY_INPUT_INVALID');
          await viaInstallations(tx, query => lockInstallationRow(query, installationId));
        }
        const owned = await tx.query(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.user_id = $1 AND s.session_key_hash = $2 AND ${LIVE_USER}`, [actor.userId, target]);
        if (owned.rowCount !== 1) return 0;
        const ended = await accountAuth.endSession(tx, { userId: actor.userId, sessionHash: target, reason: 'session_revoke_one' });
        if (installationId !== null && ended && (ended.installation_id ?? installationId) === installationId) {
          await viaInstallations(tx, query => unbindInstallation(query, { installationId, userId: actor.userId }));
        }
        return 1;
      }, actor);
    },
    // /auth/session: links the installation (free, own, or own reservation) to the actor's live session, and notes the
    // browser's name when the request gave one. A session in use slides its expiry to SESSION_TTL_MS from now, never
    // past SESSION_MAX_AGE_MS from its sign-in (created_at: rotation keeps the row) and never shorter. Seal only:
    // the session existed before, so it is no evidence of this command.
    link({ actor, installationId, reservationToken = null, clientName = null }) {
      return command(actor?.userId, {}, async tx => {
        await lockActor(tx, actor);
        await viaInstallations(tx, async query => {
          await lockInstallationRow(query, installationId);
          await bindInstallation(query, { installationId, userId: actor.userId, token: reservationToken });
        });
        const { rowCount } = await tx.query(`UPDATE auth_sessions SET installation_id = $3, client_name = COALESCE($4, client_name),
            last_seen_at = statement_timestamp(),
            expires_at = GREATEST(expires_at, LEAST(statement_timestamp() + interval '1 millisecond' * $5,
              created_at + interval '1 millisecond' * $6))
          WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
        [actor.userId, actor.sessionHash, installationId, clientName, SESSION_TTL_MS, SESSION_MAX_AGE_MS]);
        if (rowCount !== 1) throw failure('SESSION_INVALID');
        return true;
      }, actor);
    },
    // /telegram/disconnect: unlinks the installation of the actor's own session. False if it was no longer linked;
    // INSTALLATION_CONFLICT if another account holds it.
    unlink({ actor, installationId }) {
      return command(actor?.userId, {}, async tx => {
        await lockActor(tx, actor);
        await viaInstallations(tx, query => lockInstallationRow(query, installationId));
        const { rows } = await tx.query(`SELECT installation_id FROM auth_sessions WHERE user_id = $1 AND session_key_hash = $2
          AND expires_at > statement_timestamp() FOR NO KEY UPDATE`, [actor.userId, actor.sessionHash]);
        if (rows.length !== 1) throw failure('SESSION_INVALID');
        if (rows[0].installation_id !== installationId) throw failure('INSTALLATION_NOT_AUTHORIZED');
        if (await viaInstallations(tx, query => unbindInstallation(query, { installationId, userId: actor.userId }))) return true;
        // E5 (/telegram/disconnect): another account holds it now (403); false if it was no longer linked at all.
        const owner = await viaInstallations(tx, query => readOwner(query, installationId));
        if (owner != null && owner !== actor.userId) throw failure('INSTALLATION_CONFLICT');
        return false;
      }, actor);
    },
    revokeAll({ actor }) {
      return command(actor?.userId, {}, async tx => {
        await lockActor(tx, actor);
        await bump(tx, actor.userId);
        const { rowCount } = await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', [actor.userId]);
        await revokeCapabilities(tx, actor.userId, 'session_revoke_all');
        return rowCount;
      }, actor);
    },
  };

  const accounts = {
    loginCandidate: email => read(query => auth.loginCandidate(query, email)),
    profile: actor => read(async query => {
      const { rows } = await query(`SELECT u.id, u.username, u.username_source, u.email, ${ms('u.created_at')} AS created_at,
          u.password_hash IS NOT NULL AS has_password, ${UNIQUE_EMAIL} AS unique_email, ver.email_hash, ver.verified_at,
          EXISTS (SELECT 1 FROM mfa_factors m WHERE m.user_id = u.id AND m.enabled) AS mfa_enabled,
          (SELECT count(*)::int FROM mfa_recovery_codes c WHERE c.user_id = u.id) AS recovery_remaining,
          v.id AS vault_id, v.title,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', p.provider, 'id', p.provider_subject, 'profile', p.profile,
            'tokenExpiresAt', ${ms('p.token_expires_at')}) ORDER BY p.provider) FROM provider_identities p
            WHERE p.user_id = u.id), '[]'::jsonb) AS providers
        FROM auth_sessions s JOIN users u ON u.id = s.user_id
        LEFT JOIN vaults v ON v.user_id = s.user_id LEFT JOIN user_email_verifications ver ON ver.user_id = u.id
        WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER} AND s.user_id = $1 AND s.session_key_hash = $2`,
      [actor?.userId, actor?.sessionHash]);
      if (rows.length !== 1) throw failure('SESSION_INVALID');
      const [row] = rows;
      const providers = {};
      for (const item of row.providers) {
        const profile = item.profile ?? {};
        providers[item.provider] = { id: item.id, email: profile.email ?? null, name: profile.name ?? null,
          username: profile.username ?? null, profileSyncedAt: profile.profileSyncedAt ?? null,
          tokenExpiresAt: item.tokenExpiresAt ?? null };
      }
      const verified = Boolean(row.email && row.unique_email && row.email_hash === sha256String(normalizeEmail(row.email)));
      return { user: { id: row.id, username: row.username, usernameSource: row.username_source, email: row.email,
        createdAt: row.created_at, hasPassword: row.has_password, mfaEnabled: row.mfa_enabled, providers },
      vault: row.vault_id == null ? null : { id: row.vault_id, title: row.title },
      status: { email_verified: verified, email_verified_at: verified ? new Date(row.verified_at).toISOString() : null,
        mfa_recovery_remaining: row.recovery_remaining } };
    }),

    // OAuth takes the P5 claim of the injected engine (`oauthFlows`); every decision of P5 uses evidence read here.
    // Order: providerCandidate (existing user → verified) → prepareProvider (new user → provisional → verified) →
    // completeProvider (claimCompletion → effect with admit in beforeCommit → finish) → reservePoll (route) →
    // confirmProviderDelivery (consume).
    providerCandidate: ({ claim, raw } = {}) => providerCommand(claim, {}, async (state, flow) => {
      await state.bridge.refresh(detached);
      const candidate = await providers.providerCandidate({ provider: claim.provider, raw, flow });
      if (candidate.userId !== null) await verify(claim, state, candidate);
      return candidate;
    }),
    prepareProvider: ({ claim, candidate } = {}) => providerCommand(claim, { seal: true }, async (state, flow) => {
      await state.bridge.refresh(detached);
      const prepared = await providers.prepareProvider({ candidate, flow });
      if (!state.verified) await verify(claim, state, prepared);
      return prepared;
    }),
    // §2.3: seal on the user; ev = the new session with its installation (login), seal only when linking.
    completeProvider: ({ claim, candidate, tokenExpiresAt = null } = {}) => providerCommand(claim,
      { seal: true, sessionEvidence: claim?.purpose === 'login' }, async (state, flow) => {
        if (!state.verified || state.target?.userId !== candidate?.userId || state.target?.subject !== candidate?.subject) {
          throw failure('OAUTH_FLOW_INVALID');
        }
        await state.bridge.refresh(detached);
        state.bridge.complete();
        const token = claim.purpose === 'login' ? randomBytes(32).toString('base64url') : null;
        let result;
        try {
          result = await providers.completeProvider({ candidate, flow, tokenExpiresAt,
            ...(token ? { sessionHash: sha256String(token) } : {}) });
        } catch (error) {
          oauthFlows.finish(claim, { ok: false });
          throw error;
        }
        if (!oauthFlows.finish(claim, { ok: true, g: result.generation, sessionHash: result.sessionHash,
          ...(token ? { sessionToken: token } : {}) })) throw failure('OAUTH_FLOW_INVALID');
        return result;
      }),
    // FINAL delivery writes nothing: U FOR SHARE, the installation, fresh reads, then consume before the COMMIT.
    confirmProviderDelivery: ({ ticket } = {}) => guard(null, async () => {
      if (!oauthFlows || typeof ticket?.flowId !== 'string') throw failure('OAUTH_FLOW_INVALID');
      // §5.1: a failed flow (finish ok:false) has no user; P5 answers its final RESTART without evidence.
      if (typeof ticket.userId !== 'string') return oauthFlows.consume(ticket, {});
      try {
        return await transactions.run(async tx => {
          await tx.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [ticket.userId]);
          await viaInstallations(tx, query => lockInstallationRow(query, ticket.installationId));
          const evidence = await readDeliveryEvidence(tx.query, ticket);
          return oauthFlows.consume(ticket, evidence);
        }, { ...commandOptions, maxAttempts: 1 });
      } catch (error) {
        // The ticket goes back: the next poll may try again instead of waiting for a ticket nobody holds.
        oauthFlows.releasePoll(ticket);
        throw error;
      }
    }),
    disconnectProvider: ({ provider, actor, receiptId }) => guard(actor, () => providers.disconnect({ provider, actor,
      receiptId: noticeOf(receiptId) }), { seal: true, user: actor?.userId }),
    permitProviderLink: ({ actor, epoch }) => command(actor?.userId, {},
      tx => accountAuth.permitProviderLink(tx, actor, epoch), actor),

    changePassword: input => command(input?.actor?.userId, {
      evidence: tx => hasSession(tx, { userId: input.actor.userId, sessionHash: input.replacementHash }),
    }, tx => accountAuth.changePassword(tx, { ...input, noticeId: noticeOf(input.noticeId) }), input?.actor),
    requestReset: input => requestVerification({ ...input, actor: null }, 'password_reset'),
    // `password` may be the derived credential or `async ({ userId }) => credential`: then the KDF runs only for a live
    // token, and the caller learns whose password it is.
    async resetPassword({ email, token, password: supplied, noticeId }) {
      const owner = await resetOwner(email, token);
      const password = typeof supplied === 'function' ? await supplied({ userId: owner.userId }) : supplied;
      return command(owner.userId, { evidence: exists(`SELECT 1 FROM users WHERE id = $1 AND password_hash = $2
        AND password_salt = $3`, [owner.userId, password?.hash, password?.salt]) },
      tx => accountAuth.resetPassword(tx, { userId: owner.userId, email: owner.email, tokenHash: owner.tokenHash, password,
        noticeId: noticeOf(noticeId) }));
    },
    requestVerification: input => requestVerification(input),
    async verifyEmail({ token, noticeId }) {
      const owner = await tokenOwner('email_verification', token);
      await command(owner.userId, {}, tx => accountAuth.verifyEmail(tx, { userId: owner.userId, email: owner.email,
        tokenHash: owner.tokenHash, noticeId: noticeOf(noticeId) }));
      return { ok: true };
    },
    async startEmailChange({ actor, newEmail }) {
      const current = await read(async query => (await query('SELECT email FROM users WHERE id = $1', [actor?.userId])).rows[0]);
      if (!current) throw failure('SESSION_INVALID');
      const next = normalizeEmail(pgText(newEmail, { max: 254, field: 'email' }));
      const requestId = `emc_${randomUUID()}`;
      const { token, tokenHash } = changeCode(actor.userId, requestId);
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: next, token, expiresAt: new Date(await clock() + emailChangeTtlMs) });
      return command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.startEmailChange(tx, { actor, oldEmail: current.email ? normalizeEmail(current.email) : null,
          newEmail: next, requestId, tokenHash, delivery }), actor);
    },
    async resendEmailChange({ actor }) {
      const prior = await pendingChange(actor);
      const requestId = `emc_${randomUUID()}`;
      const { token, tokenHash } = changeCode(actor.userId, requestId);
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: prior.new_email, token, expiresAt: new Date(await clock() + emailChangeTtlMs) });
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.resendEmailChange(tx, { actor, prior, requestId, tokenHash, delivery }), actor));
    },
    async confirmEmailChange({ actor, token, password = null }) {
      const prior = await pendingChange(actor);
      const oldEmailNotice = prior.old_email ? prepareMail({ kind: 'email_changed_notice', userId: actor.userId,
        subjectRef: prior.request_id, email: prior.old_email, now: await clock() }) : null;
      // A malformed code is still a wrong attempt: it gets a hash no code can match and counts like one.
      const code = typedCode(token);
      const tokenHash = codeHash('email-change-code', actor.userId, prior.request_id, code ?? `\0invalid:${randomUUID()}`);
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, prior.request_id) },
        tx => accountAuth.confirmEmailChange(tx, { actor, prior, tokenHash, oldEmailNotice, password }), actor));
    },

    issueReauth: ({ actor, proof, epoch }) => command(actor?.userId, {
      evidence: (tx, value) => exists(`SELECT 1 FROM account_tokens WHERE token_hash = $1 AND kind = 'reauth'`,
        [sha256String(String(value?.reauth_token))])(tx),
    }, tx => mfa.issueReauth(tx, { actor, proof, epoch }), actor),
    setupMfa: actor => guard(actor, () => read(query => mfa.setupMfa(query, actor))),
    inspectMfa: actor => guard(actor, () => read(query => mfa.inspectMfa(query, actor))),
    // The TOTP setup leaves RAM only after the COMMIT is acknowledged or witnessed.
    async enableMfa({ actor, code, noticeId }) {
      const enabled = await command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
        tx => mfa.enableMfa(tx, { actor, code, noticeId: noticeOf(noticeId) }), actor);
      mfa.forgetSetup(actor);
      return enabled;
    },
    disableMfa: ({ actor, proof, noticeId }) => command(actor?.userId, {},
      tx => mfa.disableMfa(tx, { actor, proof, noticeId: noticeOf(noticeId) }), actor),
    regenerateRecovery: ({ actor, noticeId }) => command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
      tx => mfa.regenerateRecovery(tx, { actor, noticeId: noticeOf(noticeId) }), actor),
    // A read: the live session in the same statement order as listNotices, without U.
    notices: actor => read(query => auth.listNotices({ query }, actor)),
    exportAccount: ({ actor, receiptId }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_notices WHERE id = $1 AND user_id = $2', [receiptId, actor?.userId]),
    }, tx => accountAuth.exportAccount(tx, { actor, receiptId }), actor),
    deleteAccount: ({ actor, receiptId, retentionDays }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_tombstones WHERE user_id = $1 AND receipt_id = $2', [actor?.userId, receiptId]),
    }, tx => accountAuth.deleteAccount(tx, { actor, receiptId, retentionDays }), actor),

    async register(input) {
      let remaining = commandOptions.timeoutMs ?? 5000;
      try {
        return await signups.register(input, async work => {
          const started = performance.now();
          try { return await inCommand({ timeoutMs: remaining }, work); }
          finally { remaining -= Math.ceil(performance.now() - started); }
        });
      } catch (error) {
        return contractError(error, undefined, alert);
      }
    },
    // Login gate (§4.1): only the live, non-archived signup of that email counts.
    signupGate: email => read(async query => {
      const row = (await query(`SELECT id, status FROM pending_signups WHERE email_normalized = $1 AND archived_at IS NULL`,
        [normalizeEmail(pgText(email ?? '', { max: 254, field: 'email' }))])).rows[0];
      if (!row) return { blocked: false };
      return ACTIVE_PENDING_STATES.has(row.status) ? { blocked: true, status: row.status, signupId: row.id }
        : { blocked: false, status: row.status };
    }),
    verifySignup: input => guard(null, () => signups.verify(input)),
    resendSignup: input => guard(null, () => signups.resend(input)),
    signupStatus: input => guard(null, () => signups.status(input)),
    claimSignup: input => guard(null, () => signups.claimSignup(input)),
    finishSignup: input => guard(null, () => signups.finishSignup(input)),
    // §4.2: failSignup leaves the UUID null, so its witness is the provisional's seal (stampFailure writes it).
    failSignup: input => guard(null, () => signups.failSignup(input), { seal: true,
      user: typeof input?.signupId === 'string' && input.signupId ? stableUserId(input.signupId) : null }),

    claimDelivery: () => guard(null, () => processor.claim()),
    completeDelivery: (claimed, outcome) => guard(null, () => processor.complete(claimed, outcome)),
    // §2.4: at most 100 expired tokens or receipts per call, SKIP LOCKED, and only account_tokens.
    cleanup: () => guard(null, () => transactions.run(async tx => (await tx.query(`DELETE FROM account_tokens WHERE token_hash IN (
        SELECT token_hash FROM account_tokens WHERE expires_at <= clock_timestamp() ORDER BY expires_at
        LIMIT 100 FOR UPDATE SKIP LOCKED)`)).rowCount, commandOptions)),
  };

  // D8 (B inventory, oauth/poll `ready`): the callback verified the provider subject of a reauth flow; the poll of the
  // session that started it now completes it in ONE transaction: U of the actor → its live session → the provider
  // identity of that subject at the live epoch → the permit (account_tokens) → P5 admits the flow in the synchronous
  // beforeCommit with evidence read in this same transaction (epoch, G, session, subject). P5 keeps the permit
  // (finish ok:true) only after the COMMIT is acknowledged or witnessed; a refusal before that finishes the flow ok:false.
  async function completeProviderReauth({ ticket, actor } = {}) {
    if (!oauthFlows || ticket?.purpose !== 'reauth' || typeof ticket.flowId !== 'string' || typeof ticket.provider !== 'string'
        || typeof actor?.userId !== 'string' || actor.userId !== ticket.userId || actor.sessionHash !== ticket.sessionHash) {
      throw failure('OAUTH_FLOW_INVALID');
    }
    const probe = { provider: ticket.provider, expected: { sessionHash: ticket.sessionHash } };
    const before = await read(query => readFlowEvidence(query, probe, { userId: ticket.userId }));
    const completion = oauthFlows.claimCompletion(ticket, before);
    if (!completion) throw failure('OAUTH_FLOW_INVALID');
    const { claim, candidate } = completion;
    let evidence = null;
    let issued;
    try {
      issued = await command(actor.userId, {
        evidence: (tx, value) => exists(`SELECT 1 FROM account_tokens WHERE token_hash = $1 AND kind = 'reauth'`,
          [sha256String(String(value?.reauth_token))])(tx),
        beforeCommit: () => {
          if (!evidence || oauthFlows.assertActive(claim, evidence, { admit: true }) !== true) throw failure('OAUTH_FLOW_INVALID');
        },
      }, async tx => {
        evidence = null;
        const permit = await mfa.issueReauth(tx, { actor, epoch: claim.epoch, proof: { kind: 'provider',
          provider: claim.provider, subject: candidate.providerSubject, userId: candidate.userId,
          sessionHash: actor.sessionHash, generation: candidate.g } });
        evidence = await readFlowEvidence(tx.query, claim, { userId: candidate.userId });
        return permit;
      }, actor);
    } catch (error) {
      oauthFlows.finish(claim, { ok: false });
      throw error;
    }
    if (!oauthFlows.finish(claim, { ok: true, g: candidate.g, sessionHash: actor.sessionHash,
      permission: issued.reauth_token, permissionTtlMs: issued.expires_in_ms })) throw failure('OAUTH_FLOW_INVALID');
    return { ok: true };
  }

  // P2-B proofs of this same instance (keyring, KDF, setups in RAM): the composition hands them to A and B (E5 §10).
  const proofs = Object.freeze({ provePassword: mfa.provePassword, factorProof: mfa.factorProof,
    clearExpiredSetups: mfa.clearExpiredSetups });
  const publicName = userId => read(query => publicNameOf(query, userId));
  return { sessions, accounts, mfa: proofs, completeProviderReauth, publicName };
}

// Ola 3: the public name of a live user (today users.username; Ola 4 swaps it for the @ of the public profile), or null.
// No session: the public page of a pack or link shows it. Only that column leaves; never the id, the email or anything private.
async function publicNameOf(query, userId) {
  if (typeof userId !== 'string' || !userId) return null;
  const { rows } = await query(`SELECT u.username FROM users u WHERE u.id = $1 AND ${LIVE_USER}`, [userId]);
  const name = rows[0]?.username;
  return typeof name === 'string' && name ? name : null;
}

// P5's readStart: the epoch (checked as the live guard holder) and the exact autocommit snapshot, before any flow exists.
function createOAuthStart(pool, epoch) {
  return async () => ({ epoch, snapshot: await auth.oauthSnapshot((sql, values) => pool.query(sql, values), epoch) });
}

module.exports = { CONTRACT_CODES, MAX_COMMAND_ATTEMPTS, contractError, createAccountStore, createOAuthFlow,
  createOAuthStart, guardEpoch, createPostgresAccounts, inCommand, publicNameOf, readDeliveryEvidence, readFlowEvidence };
