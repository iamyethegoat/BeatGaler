'use strict';

// The sessions of an account: resolve, list, open after a proven password, link to an installation and close.

const { randomBytes } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { lockActor } = require('./identity-account-commands');
const { revokeCapabilities } = require('./identity-account-writes');
const { failure } = require('./identity-command');
const { bindInstallation, lockInstallation: lockInstallationRow, unbindInstallation, viaInstallations } = require('./identity-installations');
const { hasSession, lockUser, requireProof, requireSession, spendRecoveryCode } = require('./identity-proofs');
const { LIVE_USER } = require('./identity-sql');
const { SESSION_MAX_AGE_MS, SESSION_TTL_MS } = require('./session-authority');

const LIVE_SESSION = `FROM auth_sessions s JOIN users u ON u.id = s.user_id
  LEFT JOIN account_installations i ON i.installation_id = s.installation_id AND i.user_id = s.user_id
  LEFT JOIN vaults v ON v.user_id = s.user_id
  WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER}`;

function createSessionCommands({ command, read, store, accountAuth }) {
  return {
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
        if (!await lockUser(tx, userId)) throw failure('IDENTITY_PROOF_INVALID');
        await requireProof(tx, proof);
        if (installationId !== null) {
          await viaInstallations(tx, async query => {
            await lockInstallationRow(query, installationId);
            await bindInstallation(query, { installationId, userId, token: reservationToken });
          });
        }
        if (proof.recoveryHash) await spendRecoveryCode(tx, userId, proof.recoveryHash);
        await store.insertSession(tx, { userId, sessionHash, installationId, clientKind });
        return token;
      });
    },
    // Actor and target (§2.1): another session needs a live actor; a logout ends its own hash if it is still there.
    // A logout may name its installation: U → installation → session, and it unlinks only if it deleted the session
    // associated with that installation (or one without any), so a repeated logout never undoes another sign-in.
    revoke({ actor, target, installationId = null }) {
      return command(actor?.userId, {}, async tx => {
        if (!await lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
        if (target !== actor.sessionHash) await requireSession(tx, actor);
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
    revokeAll({ actor }) {
      return command(actor?.userId, {}, async tx => {
        await lockActor(tx, actor);
        await accountAuth.bump(tx, actor.userId);
        const { rowCount } = await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', [actor.userId]);
        await revokeCapabilities(tx, actor.userId, null, 'session_revoke_all');
        return rowCount;
      }, actor);
    },
  };
}

module.exports = { createSessionCommands };
