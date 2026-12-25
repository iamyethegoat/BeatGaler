'use strict';

// Sign-in, link and recent reauthentication with Google or X. `oauthFlows` keeps each flow in memory and decides;
// here every decision uses evidence read in PostgreSQL, and the effect of a flow is one command.

const { randomBytes } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { exists, noticeOf } = require('./identity-account-commands');
const { failure } = require('./identity-command');
const { commandBudget } = require('./identity-command-context');
const { lockInstallation: lockInstallationRow, viaInstallations } = require('./identity-installations');
const { createOAuthFlow, readDeliveryEvidence, readFlowEvidence } = require('./identity-oauth-evidence');

function createProviderCommands({ command, detached, guard, read, transactions, commandOptions, oauthFlows, providers, accountAuth,
  mfa, providerRegistrationOpen }) {
  // One bridge per claim of the flow engine; `target` is set only from a candidate that the engine then verifies against PostgreSQL.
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

  // Reauthentication (oauth/poll `ready`): the callback verified the provider subject of a reauth flow; the poll of the
  // session that started it now completes it in ONE transaction: U of the actor → its live session → the provider
  // identity of that subject at the live epoch → the permit (account_tokens) → the engine admits the flow in the synchronous
  // beforeCommit with evidence read in this same transaction (epoch, generation, session, subject). The engine keeps the permit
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

  return {
    completeProviderReauth,
    commands: {
      // OAuth takes a claim of the injected engine (`oauthFlows`); every decision of the engine uses evidence read here.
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
      // Seal on the user; ev = the new session with its installation (login), seal only when linking.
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
        // A failed flow (finish ok:false) has no user; the engine answers its final RESTART without evidence.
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
    },
  };
}

module.exports = { createProviderCommands };
