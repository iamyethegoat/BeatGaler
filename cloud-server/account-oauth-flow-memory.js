'use strict';

// What the OAuth routes remember of each flow, in this process: where its callback returns and how often its own browser
// has polled it. A restart forgets it, and the flows with it.

const { flowCookies } = require('./account-request-credentials');

// Longer than the flow and its result, which last ten minutes each.
const FLOW_TTL_MS = 25 * 60 * 1000;
// The client collects every 0.9 s for up to ten minutes (667 times). A poll that proves its flow cookie counts here, per
// flow and in memory, instead of in the durable quotas (which would stop it after about 18 s): this many plus one per
// second. Polls without a valid flow keep the strict durable quotas.
const POLL_BURST = 200;
const MAX_TRACKED_FLOWS = 30_000;

// Flow ID → its entry, oldest first. Adding one drops the expired ones, and the oldest past MAX_TRACKED_FLOWS.
function trackFlows(now) {
  const flows = new Map();
  return {
    get: id => flows.get(id),
    delete: id => flows.delete(id),
    add(id, fields) {
      for (const [old, entry] of flows) {
        if (entry.until > now() && flows.size < MAX_TRACKED_FLOWS) break;
        flows.delete(old);
      }
      const entry = { ...fields, until: now() + FLOW_TTL_MS };
      flows.set(id, entry);
      return entry;
    },
  };
}

// The quotas of the poll route. Before the IP quota (and so before the parser) only the cookies can say which flow this
// browser owns; the body's flowId is checked against it once parsed, and a poll for another flow pays the strict quotas then.
function createPollQuota({ oauthFlows, now, strict }) {
  const polls = trackFlows(now);
  function ownedFlow(req) {
    for (const [id, proof] of flowCookies(req.get('cookie'))) {
      if (proof && oauthFlows.owns({ flowId: id, proof })) return id;
    }
    return null;
  }
  function pollWait(id) {
    const entry = polls.get(id) ?? polls.add(id, { startedAt: now(), polls: 0 });
    const wait = entry.startedAt + (entry.polls - POLL_BURST + 1) * 1000 - now();
    if (wait > 0) return wait;
    entry.polls += 1;
    return 0;
  }
  return {
    forget: polls.delete,
    ipQuota: path => {
      const strictIp = strict.ipQuota(path);
      return (req, res, next) => {
        const id = ownedFlow(req);
        if (!id) return strictIp(req, res, next);
        const wait = pollWait(id);
        if (wait) {
          res.set('Retry-After', String(Math.max(1, Math.ceil(wait / 1000))));
          return res.status(429).json({ error: 'Too many authentication attempts. Please retry later.', code: 'AUTH_RATE_LIMITED' });
        }
        req.accountOwnedPoll = id;
        return next();
      };
    },
    bodyGuards: path => {
      const strictIp = strict.ipQuota(path);
      const strictTarget = strict.bodyGuards(path);
      return (req, res, next) => {
        if (!req.accountOwnedPoll) return strictTarget(req, res, next);
        if (req.body?.flowId === req.accountOwnedPoll) return next();
        return strictIp(req, res, error => (error ? next(error) : strictTarget(req, res, next)));
      };
    },
  };
}

module.exports = { createPollQuota, trackFlows };
