'use strict';

const assert = require('node:assert/strict');
const { emailHash, statusForUser } = require('../email-verification-authority');
const { createEmailVerificationFakePool } = require('./email-verification-fake-pool.cjs');

(async () => {
  const pool = createEmailVerificationFakePool([
    { id: 'u1', email: ' Person@Example.com ' },
    { id: 'u2', email: 'other@example.com' },
  ]);
  assert.deepEqual(await statusForUser(pool, 'u1'), { email_verified: false, email_verified_at: null });
  const verify = (email, verifiedAt) => pool.verifications.set('u1', { email_hash: emailHash(email), verified_at: new Date(verifiedAt) });
  verify('person@example.com', '2026-10-21T12:00:00Z');
  assert.deepEqual(await statusForUser(pool, 'u1'), {
    email_verified: true,
    email_verified_at: '2026-10-21T12:00:00.000Z',
  });
  // The proof belongs to one address: another address, or an address shared by two accounts, is not verified.
  pool.users.get('u1').email = 'changed@example.com';
  assert.equal((await statusForUser(pool, 'u1')).email_verified, false);
  verify('changed@example.com', '2026-10-22T12:00:00Z');
  assert.equal((await statusForUser(pool, 'u1')).email_verified, true);
  pool.users.get('u2').email = 'Changed@example.com';
  assert.equal((await statusForUser(pool, 'u1')).email_verified, false);

  console.log('email verification authority tests: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
