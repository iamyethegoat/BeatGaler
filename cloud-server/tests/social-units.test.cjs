'use strict';
// Ola 5 · S2/S3 without a database: the notice kinds match their seed (0081), the merge rule of grouped notices, the social limits
// (owner, 16-dec: the same for every plan) and their 429 with Retry-After. PostgreSQL behaviour: social-graph/social-inbox.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { listMigrations } = require('../postgres-migrations');
const { NOTIFICATION_KINDS, notificationKind, mergeSubject } = require('../social/notification-kinds');
const { SOCIAL_LIMITS, createSocialLimits } = require('../social/limits');

test('the migrations seed social_notification_kinds with exactly the rows of NOTIFICATION_KINDS', () => {
  const literal = (v) => (v === 'true' ? true : v === 'false' ? false : /^'.*'$/.test(v) ? v.slice(1, -1) : Number(v));
  const seeded = {};
  for (const { sql } of listMigrations()) {
    for (const [, columnList, values] of sql.matchAll(/INSERT INTO social_notification_kinds\s*\(([^)]*)\)\s*VALUES([^;]*);/g)) {
      const columns = columnList.split(',').map((c) => c.trim());
      for (const [, tuple] of values.matchAll(/\(([^)]*)\)/g)) {
        const row = Object.fromEntries(tuple.split(',').map((v, i) => [columns[i], literal(v.trim())]));
        assert.ok(!Object.hasOwn(seeded, row.kind), `kind ${row.kind} is seeded once`);
        seeded[row.kind] = { retentionDays: row.retention_days, grouped: row.grouped };
      }
    }
  }
  assert.deepEqual(seeded, JSON.parse(JSON.stringify(NOTIFICATION_KINDS)));
  assert.equal(Object.hasOwn(seeded, 'FOLLOWED'), false, 'no followers (owner, 16-dec)');
});

test('an unknown notice kind is a caller bug', () => {
  assert.throws(() => notificationKind('FOLLOWED'), TypeError);
  assert.throws(() => notificationKind('__proto__'), TypeError);
  assert.equal(notificationKind('COPY_SAVED').grouped, true);
});

test('grouped notices add up their numbers, keep the 3 newest distinct actors and take other values from the new event', () => {
  let s = mergeSubject({}, { packName: 'Night', opens: 1 }, 'u1');
  assert.deepEqual(s, { packName: 'Night', opens: 1, actorIds: ['u1'] });
  s = mergeSubject(s, { packName: 'Night pack', opens: 2, downloads: 1 }, 'u2');
  s = mergeSubject(s, { opens: 1 }, 'u1');
  s = mergeSubject(s, { opens: 1 }, 'u3');
  s = mergeSubject(s, { opens: 1 }, 'u4');
  assert.deepEqual(s, { packName: 'Night pack', opens: 6, downloads: 1, actorIds: ['u4', 'u3', 'u1'] });
  assert.deepEqual(mergeSubject(s, { opens: 1, actorIds: ['forged'] }, null).actorIds, ['u4', 'u3', 'u1'], 'actors only come from actorUserId');
});

test('the social limits are the ones the owner set, equal for every plan', () => {
  assert.equal(SOCIAL_LIMITS.maxFriends, 1000);
  assert.equal(SOCIAL_LIMITS.recipientsPerSend, 10);
  assert.deepEqual({ ...SOCIAL_LIMITS.friendRequest }, { max: 20, windowMs: 86_400_000 });
  assert.deepEqual({ ...SOCIAL_LIMITS.send }, { max: 50, windowMs: 86_400_000 });
});

test('a used-up window answers 429 RATE_LIMITED with the wait; counters are per user and action', async () => {
  const counts = new Map();
  const store = {
    async consume(scope, key, limit, windowMs) {
      const id = `${scope}|${key}`;
      const count = (counts.get(id) || 0) + 1;
      counts.set(id, count);
      return { allowed: count <= limit, count, retryAfterMs: windowMs - 1000 };
    },
  };
  const limits = createSocialLimits({ store });
  for (let i = 0; i < 20; i += 1) await limits.consume('friendRequest', 'u1');
  await assert.rejects(limits.consume('friendRequest', 'u1'), (e) => e.code === 'RATE_LIMITED' && e.status === 429 && e.detail.retryAfterMs === 86_399_000);
  await limits.consume('friendRequest', 'u2');
  await limits.consume('send', 'u1');
  assert.deepEqual([...counts.keys()].sort(), ['social:friendRequest|user:u1', 'social:friendRequest|user:u2', 'social:send|user:u1']);
  await assert.rejects(limits.consume('follow', 'u1'), TypeError);
  const down = createSocialLimits({ store: { consume: async () => { throw new Error('db down'); } } });
  await assert.rejects(down.consume('send', 'u1'), (e) => e.code === 'CATALOG_UNAVAILABLE' && e.status === 503);
});
