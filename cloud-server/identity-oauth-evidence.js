'use strict';

// What PostgreSQL says about an OAuth flow kept in memory by oauth-flows: the epoch of the only Cloud process, the user
// and its generation, the live session and the provider subject.

const { failure } = require('./identity-command');
const { oauthSnapshot } = require('./identity-proofs');
const { LIVE_USER } = require('./identity-sql');

// Between the provider module and the flow engine. The engine (oauth-flows) decides, with
// assertActive/verified/claimCompletion/finish/consume, over evidence that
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

// The provider module's flow over one claim of the engine. `user()` (required) names the target whose evidence is read. In a transaction the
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
    // Delivery goes through reservePoll/consume (confirmProviderDelivery of the port), never through the provider module.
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

// The engine's readStart: the epoch (checked as the live guard holder) and the exact autocommit snapshot, before any flow exists.
function createOAuthStart(pool, epoch) {
  return async () => ({ epoch, snapshot: await oauthSnapshot((sql, values) => pool.query(sql, values), epoch) });
}

module.exports = { createOAuthFlow, createOAuthStart, guardEpoch, readDeliveryEvidence, readFlowEvidence };
