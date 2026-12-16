'use strict';

// E5 · P7. Invented data only. Each case of §9 (and §13.3, §15.9) has its code or its count; the result never shows values.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { analyzeAccountPreflight, PREFLIGHT_CODES } = require('../identity-account-preflight');
const { analyzeIdentityPreflight } = require('../auth-identity-preflight');
const { stableUserId } = require('../signup-activation-coordinator');

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const LATER = '2026-12-09T12:00:00.000Z';
const EARLIER = '2026-11-01T12:00:00.000Z';
const HASH = n => String(n).repeat(64).slice(0, 64);
const SECRETS = { password_hash: 'ph', password_salt: 'ps', link_token_hash: 'lh', manual_code_hash: 'mh', continuation_hash: 'ch',
  challenge_expires_at: LATER };

function signup(id, status, extra = {}) {
  return { id, email_normalized: `${id}@signup.test`, status, verified_at: null, activated_user_id: null, expires_at: LATER, ...SECRETS, ...extra };
}

// A clean snapshot with one row of every READY case of §9.
function base() {
  const active = signup('psu_active', 'ACTIVE', { verified_at: EARLIER, activated_user_id: stableUserId('psu_active'),
    password_hash: null, password_salt: null });
  return {
    now: NOW,
    users: [
      { id: 'usr_a', username: 'alice', email: 'alice@example.test', password_hash: 'h1' },
      { id: 'usr_b', username: 'bob#0001', email: null, password_hash: null },
      { id: stableUserId('psu_active'), username: 'active', email: 'active@example.test', password_hash: 'h2' },
    ],
    providers: [
      { user_id: 'usr_a', provider: 'google', provider_subject: 'g-1' },
      { user_id: 'usr_b', provider: 'x', provider_subject: 'x-1' },
    ],
    tombstones: [],
    signups: [
      signup('psu_new', 'NEW'), signup('psu_sent', 'CODE_SENT', { expires_at: EARLIER }), signup('psu_retry', 'RETRYABLE'),
      signup('psu_verified', 'VERIFIED', { verified_at: EARLIER }), signup('psu_prov', 'PROVISIONING', { verified_at: EARLIER }),
      active, signup('psu_expired', 'EXPIRED', { password_hash: null }), signup('psu_cancel', 'CANCELLED', { activated_user_id: 'usr_old' }),
    ],
    ledger: [{ signup_id: 'psu_active', step: 'user', state: 'DONE', external_ref: { user_id: stableUserId('psu_active'), username: 'active' } }],
    outbox: [{ signup_id: 'psu_new', kind: 'signup_verification', state: 'SENDING' },
      { signup_id: 'psu_sent', kind: 'signup_verification', state: 'SENT' }],
    emailChanges: [{ state: 'PENDING', old_notice_sent_at: null }, { state: 'CONFIRMED', old_notice_sent_at: EARLIER }],
    vaults: [{ user_id: 'usr_a' }],
    payments: [{ user_id: 'usr_a' }],
    imports: {
      sessions: [{ session_key_hash: HASH('a'), created_at: EARLIER, expires_at: LATER, client_kind: 'web' }],
      tokens: [
        { token_hash: HASH('b'), kind: 'password_reset', method: null, session_key_hash: null, request_hash: null, issued_at: EARLIER, expires_at: LATER },
        { token_hash: HASH('c'), kind: 'reauth', method: 'password+recovery', session_key_hash: HASH('a'), request_hash: HASH('d'),
          issued_at: EARLIER, expires_at: LATER },
      ],
      notices: [{ id: 'notice_1', type: 'password_changed', created_at: EARLIER, details: { receipt_id: 'r' } }],
    },
  };
}

test('a clean snapshot is READY and counts each §9 class', () => {
  const result = analyzeAccountPreflight(base());
  assert.deepEqual(result, {
    status: 'READY',
    blockers: [],
    counts: {
      users: 3, providers: 2, signups: 8, signupsNotActive: 7, signupsUnverifiedLive: 2, signupsUnverifiedExpired: 1, signupsClaimable: 2,
      signupsActiveValid: 1, signupsFinal: 2, signupsFinalWithEvidence: 1, outboxSendingUnclaimed: 1, emailChangesPendingToExpire: 1,
      emailChangesNoticePending: 0, ledgerUserWithName: 1, ledgerUserWithNameNotActive: 0,
    },
  });
});

const used = id => stableUserId(id);
// [case of §9/§13.3/§15, change, expected code]. Every code of the module appears at least once.
const CASES = [
  ['section missing (fail closed)', s => { delete s.payments; }, 'SNAPSHOT_INVALID'],
  ['import section missing', s => { delete s.imports.notices; }, 'SNAPSHOT_INVALID'],
  ['clock missing', s => { s.now = undefined; }, 'SNAPSHOT_INVALID'],
  ['NUL in a name', s => { s.users[0].username = 'ali\u0000ce'; }, 'TEXT_INVALID'],
  ['lone surrogate in a subject', s => { s.providers[0].provider_subject = 'g\uD800'; }, 'TEXT_INVALID'],
  ['email in upper case', s => { s.users[0].email = 'Alice@example.test'; }, 'EMAIL_NOT_CANONICAL'],
  ['email with a tab', s => { s.users[0].email = 'alice@example.test\t'; }, 'EMAIL_NOT_CANONICAL'],
  ['two emails equal after JS normalization', s => { s.users[1].email = ' ALICE@example.test'; }, 'EMAIL_COLLISION'],
  ['name with leading @', s => { s.users[0].username = '@alice'; }, 'NAME_NOT_CANONICAL'],
  ['two names equal after JS normalization', s => { s.users[1].username = '　@@Alice'; }, 'NAME_COLLISION'],
  ['provider in another case', s => { s.providers[0].provider = 'Google'; }, 'PROVIDER_UNKNOWN'],
  ['unknown provider', s => { s.providers[0].provider = 'github'; }, 'PROVIDER_UNKNOWN'],
  ['subject with spaces', s => { s.providers[0].provider_subject = ' g-1'; }, 'PROVIDER_SUBJECT_NOT_CANONICAL'],
  ['two subjects equal after trim', s => { s.providers.push({ user_id: 'usr_b', provider: 'google', provider_subject: 'g-1 ' }); },
    'PROVIDER_SUBJECT_COLLISION'],
  ['(user_id, provider) duplicated', s => { s.providers.push({ user_id: 'usr_a', provider: 'google', provider_subject: 'g-2' }); },
    'USER_PROVIDER_DUPLICATE'],
  ['unknown signup status', s => { s.signups[0].status = 'LOST'; }, 'SIGNUP_STATUS_UNKNOWN'],
  ['signup email not canonical', s => { s.signups[0].email_normalized = 'Psu_new@signup.test'; }, 'SIGNUP_EMAIL_NOT_CANONICAL'],
  ['two live signups with one email', s => { s.signups[1].email_normalized = 'psu_new@signup.test'; }, 'SIGNUP_EMAIL_COLLISION'],
  ['signup date not valid', s => { s.signups[0].expires_at = 'soon'; }, 'DATE_INVALID'],
  ['non-final signup without a secret (0047 CHECK)', s => { s.signups[0].manual_code_hash = null; }, 'SIGNUP_SECRETS_MISSING'],
  ['unverified signup with a user', s => { s.signups[0].activated_user_id = 'usr_a'; }, 'SIGNUP_STATE_AMBIGUOUS'],
  ['unverified signup with a ledger', s => { s.ledger.push({ signup_id: 'psu_new', step: 'user', state: 'RUNNING', external_ref: {} }); },
    'SIGNUP_STATE_AMBIGUOUS'],
  ['VERIFIED without verified_at', s => { s.signups[3].verified_at = null; }, 'SIGNUP_STATE_AMBIGUOUS'],
  ['ACTIVATING without verified_at', s => { s.signups[4].status = 'ACTIVATING'; s.signups[4].verified_at = null; }, 'SIGNUP_STATE_AMBIGUOUS'],
  ['verified but expired', s => { s.signups[3].expires_at = EARLIER; }, 'SIGNUP_NOT_CLAIMABLE'],
  ['verified with ledger', s => { s.ledger.push({ signup_id: 'psu_verified', step: 'user', state: 'PENDING', external_ref: {} }); },
    'SIGNUP_NOT_CLAIMABLE'],
  ['verified whose ID is a user', s => { s.users.push({ id: used('psu_verified'), username: 'v', email: 'v@x.test', password_hash: 'h' }); },
    'SIGNUP_NOT_CLAIMABLE'],
  ['verified whose ID has a tombstone', s => { s.tombstones.push({ user_id: used('psu_prov') }); }, 'SIGNUP_NOT_CLAIMABLE'],
  ['verified whose ID has a vault', s => { s.vaults.push({ user_id: used('psu_prov') }); }, 'SIGNUP_NOT_CLAIMABLE'],
  ['verified whose ID has a payment', s => { s.payments.push({ user_id: used('psu_prov') }); }, 'SIGNUP_NOT_CLAIMABLE'],
  ['verified whose ID has a provider', s => { s.providers.push({ user_id: used('psu_prov'), provider: 'x', provider_subject: 'x-9' }); },
    'SIGNUP_NOT_CLAIMABLE'],
  ['verified RETRYABLE with a user', s => { s.signups[2].verified_at = EARLIER; s.signups[2].activated_user_id = 'usr_b'; },
    'SIGNUP_NOT_CLAIMABLE'],
  ['ACTIVE without verified_at', s => { s.signups[5].verified_at = null; }, 'SIGNUP_ACTIVE_INCOMPLETE'],
  ['ACTIVE without its user', s => { s.users.splice(2, 1); }, 'SIGNUP_ACTIVE_INCOMPLETE'],
  ['ACTIVE with another ID', s => { s.signups[5].activated_user_id = 'usr_a'; }, 'SIGNUP_ACTIVE_INCOMPLETE'],
  ['ACTIVE whose user has no password', s => { s.users[2].password_hash = null; }, 'SIGNUP_ACTIVE_INCOMPLETE'],
  ['ACTIVE whose user has no email', s => { s.users[2].email = null; }, 'SIGNUP_ACTIVE_INCOMPLETE'],
  ['outbox of an unknown kind', s => { s.outbox[0].kind = 'password_reset'; }, 'OUTBOX_KIND_UNKNOWN'],
  ['outbox without signup', s => { s.outbox[0].signup_id = null; }, 'OUTBOX_SIGNUP_MISSING'],
  ['outbox of a missing signup', s => { s.outbox[0].signup_id = 'psu_gone'; }, 'OUTBOX_SIGNUP_MISSING'],
  ['CONFIRMED with a pending notice', s => { s.emailChanges[1].old_notice_sent_at = null; }, 'EMAIL_CHANGE_NOTICE_PENDING'],
  ['session hash not valid', s => { s.imports.sessions[0].session_key_hash = 'XYZ'; }, 'IMPORT_HASH_INVALID'],
  ['session that ends before it starts', s => { s.imports.sessions[0].expires_at = EARLIER; s.imports.sessions[0].created_at = LATER; },
    'IMPORT_DATE_INVALID'],
  ['session client text with NUL', s => { s.imports.sessions[0].client_kind = 'w\u0000'; }, 'TEXT_INVALID'],
  ['token of an unknown kind', s => { s.imports.tokens[0].kind = 'magic'; }, 'IMPORT_SHAPE_INVALID'],
  ['reauth without method', s => { s.imports.tokens[1].method = 'sms'; }, 'IMPORT_METHOD_INVALID'],
  ['reset with a method', s => { s.imports.tokens[0].method = 'password'; }, 'IMPORT_METHOD_INVALID'],
  ['reauth without session', s => { s.imports.tokens[1].session_key_hash = null; }, 'IMPORT_SHAPE_INVALID'],
  ['receipt hash not valid', s => { s.imports.tokens[1].request_hash = 'nope'; }, 'IMPORT_HASH_INVALID'],
  ['receipt without recovery code', s => { s.imports.tokens[1].method = 'password+totp'; }, 'IMPORT_SHAPE_INVALID'],
  ['token date not valid', s => { s.imports.tokens[0].issued_at = 'yesterday'; }, 'IMPORT_DATE_INVALID'],
  ['notice with a text key with NUL', s => { s.imports.notices[0].details = { ['k\u0000']: 'v' }; }, 'TEXT_INVALID'],
  ['notice without details object', s => { s.imports.notices[0].details = []; }, 'IMPORT_SHAPE_INVALID'],
  ['notice without date', s => { s.imports.notices[0].created_at = null; }, 'IMPORT_DATE_INVALID'],
];

test('each case of §9 has its code, and STOP_DATA prevails', () => {
  const seen = new Set();
  for (const [name, change, code] of CASES) {
    const snapshot = base();
    change(snapshot);
    const result = analyzeAccountPreflight(snapshot);
    assert.ok(result.blockers.some(blocker => blocker.code === code), `${name}: expected ${code}, got ${JSON.stringify(result.blockers)}`);
    assert.equal(result.status, PREFLIGHT_CODES[code], name);
    seen.add(code);
  }
  assert.deepEqual([...seen].sort(), Object.keys(PREFLIGHT_CODES).sort(), 'every code has a case');
  const both = base();
  both.emailChanges[1].old_notice_sent_at = null;
  both.users[0].email = 'Alice@example.test';
  assert.equal(analyzeAccountPreflight(both).status, 'STOP_DATA');
});

test('§15.9: legacy signups not ACTIVE and ledger `user` rows with a name are counted for D-I', () => {
  const snapshot = base();
  snapshot.ledger.push({ signup_id: 'psu_expired', step: 'user', state: 'DONE', external_ref: { user_id: 'usr_x', username: 'late' } },
    { signup_id: 'psu_expired', step: 'vault', state: 'DONE', external_ref: { username: 'not-a-user-step' } },
    { signup_id: 'psu_cancel', step: 'user', state: 'RUNNING', external_ref: {} });
  const result = analyzeAccountPreflight(snapshot);
  assert.equal(result.counts.ledgerUserWithName, 2);
  assert.equal(result.counts.ledgerUserWithNameNotActive, 1);
  assert.equal(result.counts.signupsNotActive, 7);
  assert.equal(result.counts.signupsFinalWithEvidence, 2);
});

// What SQL `lower(btrim())` would leave: only ASCII spaces, never tabs or other Unicode spaces.
const sqlFold = value => String(value ?? '').replace(/^ +| +$/g, '').toLowerCase();
const SPACES = ['\t', ' ', ' ', '　', '﻿', '\n'];

test('JavaScript normalization over every row: Unicode spaces, tabs, repeated @ and case', () => {
  for (const space of SPACES) {
    const emails = base();
    emails.users[1].email = `${space}ALICE@EXAMPLE.TEST${space}`;
    assert.notEqual(sqlFold(emails.users[1].email), sqlFold(emails.users[0].email), 'the SQL fold would miss it');
    assert.ok(analyzeAccountPreflight(emails).blockers.some(b => b.code === 'EMAIL_COLLISION'), JSON.stringify(space));

    const names = base();
    names.users[1].username = `${space}@@@ALICE`;
    assert.ok(analyzeAccountPreflight(names).blockers.some(b => b.code === 'NAME_COLLISION'), JSON.stringify(space));

    const signups = base();
    signups.signups[1].email_normalized = `psu_new@signup.test${space}`;
    assert.ok(analyzeAccountPreflight(signups).blockers.some(b => b.code === 'SIGNUP_EMAIL_COLLISION'), JSON.stringify(space));
  }
  // The last row also counts: a collision at the end of a long list.
  const tail = base();
  for (let i = 0; i < 50; i += 1) tail.users.push({ id: `usr_${i}`, username: `user${i}`, email: `u${i}@example.test`, password_hash: null });
  tail.users.push({ id: 'usr_last', username: 'last', email: 'U49@example.test ', password_hash: null });
  assert.deepEqual(analyzeAccountPreflight(tail).blockers.map(b => b.code).sort(), ['EMAIL_COLLISION', 'EMAIL_NOT_CANONICAL']);
});

test('the name rule matches the public API of auth-identity-preflight.js', () => {
  const names = ['alice', ' Alice', '@alice', '@@ALICE ', '\t@alice', '　alice', '@ alice', 'al ice', 'ålice', 'ALİCE', 'bob'];
  for (const left of names) {
    for (const right of names) {
      const users = [{ id: 'u1', username: left, email: null }, { id: 'u2', username: right, email: null }];
      const current = analyzeIdentityPreflight({ users }).blockers.some(b => b.code === 'USERNAME_CASEFOLD_COLLISION');
      const snapshot = { ...base(), users: users.map(user => ({ ...user, password_hash: null })), signups: [], ledger: [], outbox: [] };
      const mine = analyzeAccountPreflight(snapshot).blockers.some(b => b.code === 'NAME_COLLISION');
      assert.equal(mine, current, `${JSON.stringify(left)} / ${JSON.stringify(right)}`);
    }
  }
});

test('dates never pick a winner: a collision blocks in both orders', () => {
  for (const order of [['2020-01-01', '2026-01-01'], ['2026-01-01', '2020-01-01']]) {
    const snapshot = base();
    snapshot.users[0].created_at = order[0];
    snapshot.users[1] = { ...snapshot.users[1], email: 'ALICE@example.test'.toLowerCase(), created_at: order[1] };
    snapshot.signups[0].created_at = order[0];
    snapshot.signups[1] = { ...snapshot.signups[1], email_normalized: 'psu_new@signup.test', created_at: order[1] };
    const codes = analyzeAccountPreflight(snapshot).blockers.map(b => b.code);
    assert.ok(codes.includes('EMAIL_COLLISION') && codes.includes('SIGNUP_EMAIL_COLLISION'), order.join());
  }
});

test('stableUserId is the same as the current one', () => {
  const snapshot = base();
  for (const id of ['psu_a', ' psu_b ', 'psu_ü']) {
    snapshot.signups = [signup(id.trim() === id ? id : 'psu_trim', 'ACTIVE', { verified_at: EARLIER, activated_user_id: stableUserId(id) })];
    if (id.trim() !== id) snapshot.signups[0].id = id;
    snapshot.users = [{ id: stableUserId(id), username: 'x', email: 'x@x.test', password_hash: 'h' }];
    snapshot.ledger = [];
    snapshot.outbox = [];
    assert.equal(analyzeAccountPreflight(snapshot).counts.signupsActiveValid, 1, id);
  }
});

function shuffled(rows, seed) {
  const out = [...rows];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('the result does not depend on the order of the rows', () => {
  const snapshot = base();
  // Two rows with different faults: the order in which they are found must not change the result.
  snapshot.users.push({ id: 'usr_c', username: 'alice', email: 'alice@example.test ', password_hash: null },
    { id: 'usr_d', username: 'Dora', email: 'dora@example.test', password_hash: null });
  snapshot.providers.push({ user_id: 'usr_c', provider: 'google', provider_subject: 'g-1 ' });
  snapshot.signups.push(signup('psu_dup', 'NEW', { email_normalized: 'psu_new@signup.test' }));
  snapshot.emailChanges.push({ state: 'CONFIRMED', old_notice_sent_at: null });
  const expected = analyzeAccountPreflight(snapshot);
  assert.equal(expected.status, 'STOP_DATA');
  for (let seed = 1; seed <= 25; seed += 1) {
    const copy = structuredClone(snapshot);
    for (const key of ['users', 'providers', 'signups', 'ledger', 'outbox', 'emailChanges', 'vaults', 'payments']) copy[key] = shuffled(copy[key], seed);
    for (const key of ['sessions', 'tokens', 'notices']) copy.imports[key] = shuffled(copy.imports[key], seed);
    assert.deepEqual(analyzeAccountPreflight(copy), expected, `seed ${seed}`);
  }
});

function strings(value, out = new Set()) {
  if (typeof value === 'string' && value.length >= 2) out.add(value);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { strings(key, out); strings(item, out); }
  return out;
}

test('only codes and counts: no value of the snapshot, and the snapshot does not change', () => {
  for (const [name, change] of CASES) {
    const snapshot = base();
    change(snapshot);
    const before = structuredClone(snapshot);
    const result = analyzeAccountPreflight(snapshot);
    assert.deepEqual(snapshot, before, `${name}: the preflight changed its input`);
    assert.deepEqual(Object.keys(result), ['status', 'counts', 'blockers']);
    for (const blocker of result.blockers) {
      assert.deepEqual(Object.keys(blocker), ['code', 'count'], name);
      assert.ok(Number.isSafeInteger(blocker.count) && blocker.count > 0, name);
    }
    for (const value of Object.values(result.counts)) assert.ok(Number.isSafeInteger(value), name);
    const allowed = new Set([result.status, ...Object.keys(result.counts), ...result.blockers.map(b => b.code), 'status', 'counts', 'blockers',
      'code', 'count']);
    for (const value of strings(result)) assert.ok(allowed.has(value), `${name}: shows ${JSON.stringify(value)}`);
    const text = JSON.stringify(result);
    for (const value of strings(before)) {
      if (!allowed.has(value) && !/^\d+$/.test(value)) assert.equal(text.includes(JSON.stringify(value)), false, `${name}: shows a value`);
    }
  }
});
