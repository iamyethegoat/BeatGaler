'use strict';

const { randomBytes: systemRandom } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { types } = require('node:util');
const { randomSecret, secretHash, sameHash } = require('./oauth-flow-primitives');

const FLOW_MS = 600_000;
const CLAIM_MS = 180_000;
const MAX_FLOWS = 10_000;
const MAX_PER_SCOPE = 20;
const PENDING = Object.freeze({ status: 'pending' });
const RESTART = Object.freeze({ status: 'final', ok: false });

function error(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function nonempty(value) {
  return typeof value === 'string' && value.length > 0;
}

function generation(value) {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
}

function validSnapshot(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= 8192
    && /^[0-9]+:[0-9]+:(?:[0-9]+(?:,[0-9]+)*)?$/.test(value);
}

// readStart obtains an authoritative epoch and, for login, the exact autocommit snapshot.
// Evidence for effects and delivery is server-side, read under the required locks on the
// same connection. Call assertActive(claim, evidence, { admit: true }) before the last COMMIT.
// Call consume synchronously under the delivery guard. reservePoll exposes no result secret.
function createOAuthFlows({ proveCookie, readStart, now = () => performance.now(), randomBytes = systemRandom } = {}) {
  if (typeof proveCookie !== 'function' || typeof readStart !== 'function') {
    throw new TypeError('OAuth requires the cookie proof and start authority');
  }
  const flows = new Map();
  const counts = new Map();
  let nextExpiry = Infinity;
  let lifetime = 0;

  function remove(flow) {
    flows.delete(flow.id);
    const count = counts.get(flow.scope);
    if (count === 1) counts.delete(flow.scope);
    else counts.set(flow.scope, count - 1);
    flow.result = null;
  }

  function retainedUntil(flow) {
    return flow.admitted ? flow.hardUntil : flow.until;
  }

  function find(id) {
    const flow = flows.get(id);
    if (flow && now() >= retainedUntil(flow)) {
      remove(flow);
      return null;
    }
    return flow;
  }

  function cleanup() {
    const at = now();
    let removed = 0;
    nextExpiry = Infinity;
    for (const flow of flows.values()) {
      const until = retainedUntil(flow);
      if (at >= until) {
        remove(flow);
        removed += 1;
      } else nextExpiry = Math.min(nextExpiry, until);
    }
    return removed;
  }

  function clear() {
    for (const flow of flows.values()) flow.result = null;
    flows.clear();
    counts.clear();
    nextExpiry = Infinity;
    lifetime += 1;
  }

  async function start({
    type = 'web', loopback, desktop, provider, purpose, installationId, userId, g, sessionHash, providerSubject,
  } = {}) {
    if (type !== 'web' || loopback !== undefined || desktop !== undefined || !['google', 'x'].includes(provider)
        || !['login', 'link', 'reauth'].includes(purpose) || !nonempty(installationId)) {
      throw error(400, 'OAUTH_START_INVALID');
    }
    const bound = purpose !== 'login';
    if ((bound && (!nonempty(userId) || !generation(g) || !nonempty(sessionHash)))
        || (purpose === 'reauth' && !nonempty(providerSubject))) throw error(400, 'OAUTH_START_INVALID');
    const startedDuring = lifetime;
    const scope = purpose === 'reauth' ? `session:${sessionHash}` : `installation:${installationId}`;
    const full = () => flows.size >= MAX_FLOWS || (counts.get(scope) ?? 0) >= MAX_PER_SCOPE;
    function requireCapacity() {
      if (full() && now() >= nextExpiry) cleanup();
      if (full()) throw error(503, 'OAUTH_CAPACITY');
    }
    requireCapacity();
    let authority;
    try {
      authority = await readStart({ purpose, provider, installationId, ...(bound ? { userId, g, sessionHash } : {}) });
    } catch {
      throw error(503, 'OAUTH_AUTHORITY');
    }
    if (startedDuring !== lifetime || typeof authority?.epoch !== 'string' || !/^[0-9a-f]{32}$/.test(authority.epoch)
        || (!bound && !validSnapshot(authority.snapshot))) throw error(503, 'OAUTH_AUTHORITY');
    requireCapacity();
    const id = randomSecret(randomBytes);
    if (flows.has(id)) throw error(503, 'OAUTH_ID_COLLISION');
    const state = `${id}.${randomSecret(randomBytes)}`;
    const pkceVerifier = randomSecret(randomBytes);
    const cookie = randomSecret(randomBytes);
    const hardUntil = now() + FLOW_MS;
    flows.set(id, {
      id, state, provider, purpose, scope, installationId, pkceVerifier, cookieHash: secretHash(cookie),
      epoch: authority.epoch, snapshot: bound ? null : authority.snapshot,
      expected: bound ? { userId, g, sessionHash, providerSubject } : null,
      hardUntil, until: hardUntil, phase: 'PENDIENTE',
    });
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
    nextExpiry = Math.min(nextExpiry, hardUntil);
    return { flowId: id, state, pkceChallenge: Buffer.from(secretHash(pkceVerifier), 'hex').toString('base64url'), cookie };
  }

  // The proof must verify the cookie for this flow synchronously. A Promise is not proof.
  function proves(flow, proof) {
    if (!nonempty(proof)) return false;
    try {
      const valid = proveCookie({ flowId: flow.id, expectedHash: flow.cookieHash, proof });
      if (types.isPromise(valid)) void valid.catch(() => {});
      return valid === true;
    } catch { return false; }
  }

  function claimCallback({ state, provider, proof } = {}) {
    if (typeof state !== 'string' || state.length !== 87) return null;
    const flow = find(state.slice(0, 43));
    // Constant-time: both sides hashed to 32 bytes before comparing.
    if (flow?.phase !== 'PENDIENTE' || !sameHash(secretHash(flow.state), secretHash(state)) ||
        flow.provider !== provider || !proves(flow, proof)) return null;
    const at = now();
    if (at >= flow.hardUntil) return null;
    flow.phase = 'RECLAMADO';
    flow.until = Math.min(flow.hardUntil, at + CLAIM_MS);
    nextExpiry = Math.min(nextExpiry, flow.until);
    const claim = Object.freeze({
      flowId: flow.id, provider, purpose: flow.purpose, installationId: flow.installationId,
      pkceVerifier: flow.pkceVerifier, snapshot: flow.snapshot, epoch: flow.epoch,
      expected: flow.expected && Object.freeze({ ...flow.expected }),
    });
    flow.claim = claim;
    flow.state = null;
    flow.pkceVerifier = null;
    return claim;
  }

  function checkEpoch(flow, evidence) {
    if (evidence?.epoch === flow.epoch) return true;
    remove(flow);
    return false;
  }

  function active(claim, evidence) {
    const flow = find(claim?.flowId);
    if (!flow || flow.phase !== 'RECLAMADO' || flow.claim !== claim || now() >= flow.until) return null;
    if (!checkEpoch(flow, evidence)) return null;
    const expected = flow.candidate ?? flow.expected;
    if (expected && (evidence.userId !== expected.userId || evidence.g !== expected.g)) return null;
    if (flow.expected && evidence.sessionHash !== flow.expected.sessionHash) return null;
    if ((flow.purpose === 'reauth' || flow.candidate?.provisional) && evidence.providerSubject !== expected.providerSubject) return null;
    if (flow.purpose === 'login' && flow.candidate && !flow.candidate.provisional && evidence.snapshotVisible !== true) return null;
    return flow;
  }

  function assertActive(claim, evidence, { admit = false } = {}) {
    const flow = active(claim, evidence);
    if (!flow) return false;
    if (admit) {
      if (!flow.completing || flow.admitted) return false;
      flow.admitted = true;
    }
    return true;
  }

  function verified(claim, { userId, g, providerSubject, provisional = false } = {}, evidence) {
    const flow = active(claim, evidence);
    if (!flow || flow.candidate || !nonempty(userId) || !generation(g) || !nonempty(providerSubject)
        || typeof provisional !== 'boolean' || (provisional && flow.purpose !== 'login')
        || evidence.userId !== userId || evidence.g !== g) return false;
    if (flow.purpose === 'reauth' && providerSubject !== flow.expected.providerSubject) return false;
    flow.candidate = Object.freeze({ userId, g, providerSubject, provisional });
    return true;
  }

  function claimCompletion(handle, evidence) {
    const flow = find(handle?.flowId);
    if (!flow?.candidate || flow.completing) return null;
    const allowed = flow.purpose === 'reauth' ? flow.ticket === handle : flow.claim === handle;
    if (!allowed || !active(flow.claim, evidence)) return null;
    flow.completing = true;
    flow.ticket = null;
    return { claim: flow.claim, candidate: flow.candidate };
  }

  function finish(claim, { ok, g, sessionHash, sessionToken, permission, permissionTtlMs } = {}) {
    const flow = find(claim?.flowId);
    if (!flow || flow.phase !== 'RECLAMADO' || flow.claim !== claim || typeof ok !== 'boolean') return false;
    if (ok) {
      if (!flow.admitted || !generation(g) || !nonempty(sessionHash)
          || (flow.expected && sessionHash !== flow.expected.sessionHash)
          || (flow.purpose === 'login' && !nonempty(sessionToken))
          || (flow.purpose === 'reauth' && (!nonempty(permission) || !Number.isFinite(permissionTtlMs)
            || permissionTtlMs <= 0 || permissionTtlMs > 900_000))) return false;
      flow.result = {
        ok, g, sessionHash, userId: flow.candidate.userId,
        ...(flow.purpose === 'login' ? { sessionToken } : {}),
        ...(flow.purpose === 'reauth' ? { permission, permissionUntil: now() + permissionTtlMs } : {}),
      };
    } else flow.result = RESTART;
    flow.phase = 'FINAL';
    flow.until = now() + FLOW_MS;
    flow.admitted = false;
    flow.claim = null;
    flow.candidate = null;
    flow.ticket = null;
    nextExpiry = Math.min(nextExpiry, flow.until);
    return true;
  }

  function reservePoll({ flowId, installationId, sessionHash, proof } = {}) {
    const flow = find(flowId);
    if (!flow || flow.ticket || flow.installationId !== installationId
        || (flow.expected && flow.expected.sessionHash !== sessionHash) || !proves(flow, proof)) return PENDING;
    const ready = flow.phase === 'RECLAMADO' && flow.purpose === 'reauth' && flow.candidate && !flow.completing;
    if (flow.phase !== 'FINAL' && !ready) return PENDING;
    const ticket = Object.freeze({
      flowId, epoch: flow.epoch, installationId: flow.installationId, purpose: flow.purpose, provider: flow.provider,
      userId: flow.result?.userId ?? flow.candidate?.userId,
      g: flow.result?.g ?? flow.candidate?.g,
      sessionHash: flow.result?.sessionHash ?? flow.expected?.sessionHash,
    });
    flow.ticket = ticket;
    return { status: ready ? 'ready' : 'reserved', ticket };
  }

  // Whether this browser's cookie proves a live flow (any phase). Reserves nothing; the poll limiter of the routes uses it
  // to count an owned poll per flow instead of in the durable quotas.
  function owns({ flowId, proof } = {}) {
    const flow = typeof flowId === 'string' ? find(flowId) : null;
    return Boolean(flow) && proves(flow, proof);
  }

  // Ends a flow that was started but never sent to the provider (its start failed after the reservation).
  function cancel(flowId) {
    const flow = typeof flowId === 'string' ? find(flowId) : null;
    if (!flow || flow.phase !== 'PENDIENTE') return false;
    remove(flow);
    return true;
  }

  function releasePoll(ticket) {
    const flow = find(ticket?.flowId);
    if (!flow || flow.ticket !== ticket) return false;
    flow.ticket = null;
    return true;
  }

  function consume(ticket, evidence) {
    const flow = find(ticket?.flowId);
    if (!flow || flow.phase !== 'FINAL' || flow.ticket !== ticket) return PENDING;
    if (!checkEpoch(flow, evidence)) return RESTART;
    const result = flow.result;
    remove(flow);
    if (!result.ok || evidence.g !== result.g || evidence.userId !== result.userId
        || evidence.sessionHash !== result.sessionHash || evidence.sessionLive !== true
        || evidence.installationId !== flow.installationId || evidence.associated !== true) return RESTART;
    const { sessionToken, permission } = result;
    const expiresInMs = Math.floor(result.permissionUntil - now());
    if (permission && expiresInMs <= 0) return RESTART;
    return {
      status: 'final', ok: true, installationId: flow.installationId,
      ...(sessionToken ? { sessionToken } : {}),
      ...(permission ? { permission, expiresInMs, provider: flow.provider } : {}),
    };
  }

  return {
    start, claimCallback, verified, claimCompletion, assertActive, finish,
    reservePoll, releasePoll, consume, cleanup, clear, owns, cancel,
  };
}

module.exports = { createOAuthFlows };
