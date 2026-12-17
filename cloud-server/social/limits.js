'use strict';
// Ola 5 · social limits (ADR-0006 draft, §4; owner, 16-dec: the same for every plan). Counters are durable (auth_rate_limit_buckets,
// scopes `social:*`, keys stored as hashes) so a restart does not reset them. A refused call → 429 RATE_LIMITED with retryAfterMs, which
// the HTTP layer sends as Retry-After.

const { CatalogQueryError } = require('../catalog/cursor');
const { createDurableRateLimitStore } = require('../auth-durable-abuse-controls');

const DAY_MS = 86_400_000;
const rate = (max, windowMs) => Object.freeze({ max, windowMs });

const SOCIAL_LIMITS = Object.freeze({
  maxFriends: 1000,
  recipientsPerSend: 10,
  friendRequest: rate(20, DAY_MS),
  send: rate(50, DAY_MS),
  peopleSearch: rate(60, 60_000),
});
const RATED = new Set(['friendRequest', 'send', 'peopleSearch']);

function createSocialLimits({ pool, store = createDurableRateLimitStore(pool) } = {}) {
  // Counts one `action` of `userId`; throws 429 once the window is used up.
  async function consume(action, userId) {
    if (!RATED.has(action)) throw new TypeError(`unknown social limit: ${action}`);
    const { max, windowMs } = SOCIAL_LIMITS[action];
    let result;
    try { result = await store.consume(`social:${action}`, `user:${userId}`, max, windowMs); } catch {
      throw new CatalogQueryError('CATALOG_UNAVAILABLE', 503, 'social limits are unavailable', { reason: 'RATE_LIMIT_STORE' });
    }
    if (!result.allowed) throw new CatalogQueryError('RATE_LIMITED', 429, 'too many requests', { retryAfterMs: result.retryAfterMs });
  }
  return Object.freeze({ consume });
}

module.exports = { SOCIAL_LIMITS, createSocialLimits };
