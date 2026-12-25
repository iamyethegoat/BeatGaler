'use strict';

const { randomUUID } = require('node:crypto');
const { normalizeEmail, sha256String } = require('./auth-helpers');
const { decodeProviderIdentity } = require('./identity-input');
const { failure } = require('./identity-command');
const { addNotice } = require('./identity-account-writes');
const { lockUser, requireProof, requireSession, permitSensitive, requireOAuthEpoch,
  requirePublicOAuthProof } = require('./identity-proofs');
const { emailKey, nameKey, providerKey, provisionalKey, lockIdentityKeys,
  compareIdentitySet, retryIdentityCommand } = require('./identity-keys');

function temporaryName(handle, userId, offset) {
  const base = /^[a-z0-9_]{3,15}$/.test(handle) ? handle : 'user';
  const seed = Number.parseInt(sha256String(`x-recycle\0${userId}`).slice(0, 8), 16);
  return `${base}#${String((seed + offset) % 10_000).padStart(4, '0')}`;
}

// A new account from Google gets a BeatGaler handle as in main (server-core uniqueUsername): the email's local part (or
// the name), lowercased, [a-z0-9._] up to 20; `google.<hex>` when shorter than 3. The suffix is stable per user and
// `offset` moves it past a taken name.
function googleName(identity, userId, offset) {
  const preferred = identity?.email ? String(identity.email).split('@')[0] : identity?.name;
  let base = String(preferred || '').trim().replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9._]/g, '').slice(0, 20);
  if (base.length < 3) base = `google.${sha256String(`google-base\0${userId}`).slice(0, 6)}`;
  const seed = Number.parseInt(sha256String(`google-name\0${userId}`).slice(0, 8), 16);
  return `${base}#${String((seed + offset) % 10_000).padStart(4, '0')}`;
}

function requireWebFlow(flow, provider) {
  if (flow?.clientKind !== 'web' || flow.provider !== provider ||
      !['login', 'link'].includes(flow.purpose) || !flow.id || !flow.installationId) {
    throw failure('OAUTH_FLOW_INVALID');
  }
  flow.assertCurrent();
}

// The store reads each ownership set in one statement (stable ordering, including
// tombstones for uniqueness). run is one transaction with a synchronous beforeCommit
// admission hook. Profile, installation and session writes use that same transaction.
function createIdentityAccountProviders({ store, bump, createUserId = () => `usr_${randomUUID()}` }) {
  const provisionalFor = (provider, subject) => `oauth:${provider}:${sha256String(subject)}`;

  async function providerCandidate({ provider, raw, flow }) {
    requireWebFlow(flow, provider);
    const identity = decodeProviderIdentity(provider, raw);
    if (provider === 'google' && identity.email_verified !== true) throw failure('GOOGLE_EMAIL_NOT_VERIFIED');
    const subject = identity.id;
    const provisionalId = provisionalFor(provider, subject);
    const row = await store.readCandidate({ provider, subject, provisionalId,
      targetId: flow.purpose === 'link' ? flow.userId : null });
    requireWebFlow(flow, provider);
    if (row?.deleted) throw failure('IDENTITY_PROOF_INVALID');
    return Object.freeze({ kind: 'provider', provider, subject, identity: Object.freeze(identity), provisionalId,
      userId: row?.userId ?? null, generation: row?.generation ?? null, flowId: flow.id });
  }

  async function withProviderSet(candidate, flow, work, lockProvisional) {
    if (candidate.flowId !== flow.id) throw failure('OAUTH_FLOW_INVALID');
    const { provider, subject, identity, provisionalId } = candidate;
    const linking = flow.purpose === 'link';
    const input = { provider, subject, provisionalId,
      targetId: linking ? flow.userId : candidate.userId,
      email: provider === 'google' ? normalizeEmail(identity.email) : null,
      name: provider === 'x' ? identity.username.toLowerCase() : null };
    let offset = 0;
    return retryIdentityCommand(run => store.run(run, { beforeCommit: () => requireWebFlow(flow, provider) }), async tx => {
      requireWebFlow(flow, provider);
      const before = await store.readProviderSet(tx, input);
      const displaced = before.nameOwner && before.nameOwner.id !== before.target?.id ? before.nameOwner : null;
      const temporary = displaced ? temporaryName(input.name, displaced.id, offset) : null;
      const previousTemporary = temporary ? await store.nameOwner(tx, temporary) : null;
      const keys = [providerKey(provider, subject), provisionalKey(provisionalId)];
      if (input.email) keys.push(emailKey(input.email));
      if (input.name) keys.push(nameKey(input.name));
      if (before.target?.username) keys.push(nameKey(before.target.username));
      if (temporary) keys.push(nameKey(temporary));
      // Only the completion of a new Google account (its provisional target) names it; X brings its own handle.
      const generatedName = provider === 'google' && !linking && before.target?.provisionalId
        ? googleName(identity, before.target.id, offset) : null;
      if (generatedName) keys.push(nameKey(generatedName));
      await lockIdentityKeys(tx, keys);
      const fixesEmail = !!input.email && !before.target?.email && !before.emailOwner;
      const userIds = [before.target?.id, before.owner?.id, before.nameOwner?.id,
        before.emailOwner?.id, before.provisional?.id, previousTemporary?.id].filter(Boolean);
      for (const id of [...new Set(userIds)].sort()) {
        if (!await lockUser(tx, id, fixesEmail && id === before.target?.id)) throw failure('IDENTITY_SET_CHANGED');
      }
      const current = await store.readProviderSet(tx, input);
      compareIdentitySet(before, current);
      if (temporary) {
        const owner = await store.nameOwner(tx, temporary);
        compareIdentitySet(previousTemporary, owner);
        if (owner) {
          offset++;
          throw failure('IDENTITY_SET_CHANGED');
        }
        if (displaced.deleted || displaced.provisionalId || displaced.usernameSource !== 'x' || !displaced.xSubject) {
          throw failure('X_HANDLE_NOT_RECLAIMABLE');
        }
      }
      if (generatedName && await store.nameOwner(tx, generatedName)) {
        offset++;
        throw failure('IDENTITY_SET_CHANGED');
      }
      const provisional = lockProvisional ? await lockProvisional(tx, current) : null;
      const installation = await store.lockInstallation(tx, flow.installationId);
      await requireOAuthEpoch(tx.query.bind(tx), flow.authorityEpoch);
      requireWebFlow(flow, provider);
      return work(tx, { input, current, fixesEmail, displaced, temporary, installation, linking, provisional, generatedName });
    });
  }

  function requireReservation(installation, flow, userId, now) {
    if (installation?.userId === userId && userId != null) return;
    if (installation?.userId != null || installation?.token !== `oauth:${flow.id}` || !(installation.until > now)) {
      throw failure('OAUTH_INSTALLATION_INVALID');
    }
  }

  async function prepareProvider({ candidate, flow }) {
    if (flow.purpose !== 'login' || !flow.registrationOpen) {
      throw failure('PUBLIC_REGISTRATION_CLOSED');
    }
    return withProviderSet(candidate, flow, async (tx, { installation, provisional }) => {
      requireReservation(installation, flow, provisional.id, await store.now(tx));
      await store.renewReservation(tx, { flow, userId: provisional.id });
      return Object.freeze({ ...candidate, userId: provisional.id, generation: provisional.generation });
    }, async (tx, current) => {
      if (current.owner || current.pendingSignup || current.emailOwner) throw failure('PROVIDER_REGISTRATION_CONFLICT');
      const previous = current.provisional;
      if (previous && (previous.deleted || previous.provisionalId !== candidate.provisionalId ||
          previous.id !== candidate.userId || previous.generation !== candidate.generation ||
          current.vaultConflict !== false)) throw failure('IDENTITY_PROOF_INVALID');
      if (!previous && candidate.userId !== null) throw failure('IDENTITY_PROOF_INVALID');
      if (previous) return previous;
      await requireOAuthEpoch(tx.query.bind(tx), flow.authorityEpoch);
      requireWebFlow(flow, candidate.provider);
      return store.insertProvisional(tx, { id: createUserId(), provisionalId: candidate.provisionalId });
    });
  }

  async function completeProvider({ candidate, flow, sessionHash, tokenExpiresAt = null }) {
    return withProviderSet(candidate, flow, async (tx, plan) => {
      const { input, current, fixesEmail, displaced, temporary, installation, linking, generatedName } = plan;
      const { target, owner } = current;
      if (!target || target.id !== candidate.userId || target.generation !== candidate.generation || target.deleted) {
        throw failure('IDENTITY_PROOF_INVALID');
      }
      const provisional = target.provisionalId !== null;
      if (provisional) {
        if (linking || owner || target.provisionalId !== candidate.provisionalId ||
            current.emailOwner || current.pendingSignup || current.vaultReady !== true) {
          throw failure('PROVIDER_REGISTRATION_CONFLICT');
        }
      } else if (linking) {
        if (flow.generation !== candidate.generation || owner && owner.id !== target.id ||
            current.targetSubject && current.targetSubject !== candidate.subject) throw failure('IDENTITY_PROOF_INVALID');
        await requireProof(tx, candidate);
        await requireSession(tx, { userId: target.id, sessionHash: flow.sessionHash });
      } else {
        if (owner?.id !== target.id) throw failure('IDENTITY_PROOF_INVALID');
        await requirePublicOAuthProof(tx, candidate, flow.startSnapshot);
      }
      if (candidate.provider === 'google' && !owner && current.emailOwner && current.emailOwner.id !== target.id) {
        throw failure('GOOGLE_EMAIL_CONFLICT');
      }
      requireReservation(installation, flow, target.id, await store.now(tx));
      if (fixesEmail || provisional) await bump(tx, target.id);
      if (fixesEmail) await store.clearEmailProofs(tx, target.id);
      if (temporary) await store.writeName(tx, displaced.id, temporary, 'beatgaler');
      await store.completeIdentity(tx, target.id, {
        email: fixesEmail ? input.email : null,
        username: input.name ?? (provisional ? generatedName : null),
        usernameSource: input.name ? 'x' : (provisional && generatedName ? 'beatgaler' : null),
        clearProvisional: provisional,
      });
      const now = await store.now(tx);
      await store.writeProvider(tx, { userId: target.id, provider: input.provider, subject: input.subject,
        profile: { ...candidate.identity, profileSyncedAt: now }, tokenExpiresAt });
      const hash = linking ? flow.sessionHash : sessionHash;
      await store.bindInstallation(tx, { installationId: flow.installationId, userId: target.id, token: `oauth:${flow.id}` });
      if (linking) await store.associateSession(tx, { userId: target.id, sessionHash: hash, installationId: flow.installationId });
      else await store.insertSession(tx, { userId: target.id, sessionHash: hash, installationId: flow.installationId, clientKind: 'web' });
      return { userId: target.id, generation: await store.generation(tx, target.id), sessionHash: hash, flowId: flow.id,
        installationId: flow.installationId };
    });
  }

  async function disconnect({ provider, actor, receiptId }) {
    if (!['x', 'google'].includes(provider)) throw failure('OAUTH_PROVIDER_UNSUPPORTED');
    let offset = 0;
    return retryIdentityCommand(store.run.bind(store), async tx => {
      const { userId } = actor;
      const before = await store.readDisconnectSet(tx, userId, provider);
      const temporary = provider === 'x' && before?.subject && before.usernameSource === 'x'
        ? temporaryName(before.username, userId, offset) : null;
      const previousTemporary = temporary ? await store.nameOwner(tx, temporary) : null;
      if (temporary) await lockIdentityKeys(tx, [nameKey(before.username), nameKey(temporary)]);
      if (!await lockUser(tx, userId)) throw failure('SESSION_INVALID');
      const current = await store.readDisconnectSet(tx, userId, provider);
      compareIdentitySet(before, current);
      if (temporary) {
        const owner = await store.nameOwner(tx, temporary);
        compareIdentitySet(previousTemporary, owner);
        if (owner) {
          offset++;
          throw failure('IDENTITY_SET_CHANGED');
        }
      }
      await requireSession(tx, actor);
      if (current.subject && !current.otherProvider && !(current.passwordUsable && current.emailVerified)) {
        throw failure('LAST_SIGNIN_METHOD_REQUIRED');
      }
      if (!current.subject) {
        await permitSensitive(tx, actor);
        return { ok: true, connected: false };
      }
      await bump(tx, userId, () => permitSensitive(tx, actor));
      if (temporary) await store.writeName(tx, userId, temporary, 'beatgaler');
      await store.removeProvider(tx, { userId, provider, subject: current.subject });
      await addNotice(tx, { id: receiptId, userId, type: 'provider_disconnected', details: { provider } });
      return { ok: true, connected: true };
    });
  }

  return { providerCandidate, prepareProvider, completeProvider, disconnect };
}

module.exports = { createIdentityAccountProviders };
