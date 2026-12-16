'use strict';

// E5 · P9-B. Admission rules (identity-admission.js) with a scripted transaction: seal and `ev`, the synchronous
// beforeCommit hook, the closed admission of vault creation and the FOR SHARE admission of a session. No database.
const assert = require('node:assert/strict');
const test = require('node:test');
const { admitBegin, admitSession, createSealedCommand, lockAssignment } = require('../identity-admission');
const { stableUserId } = require('../signup-activation-coordinator');
const { createIdentityVaults } = require('../identity-vaults');

const HASH = 'a'.repeat(64);
const EPOCH = 'b'.repeat(32);
const ACTIVATION = '11111111-2222-4333-8444-555555555555';

// rules: [[RegExp, (values) => result]]; the first match answers. Unmatched statements answer no rows.
function scripted(rules, commandId = 'cmd-1') {
  const log = [];
  const tx = {
    commandId,
    async query(sql, values = []) {
      log.push({ sql, values });
      const rule = rules.find(([pattern]) => pattern.test(sql));
      const result = rule ? await rule[1](values) : undefined;
      return { rows: [], rowCount: 0, ...result };
    },
  };
  return { tx, log, saw: pattern => log.some(entry => pattern.test(entry.sql)) };
}

// One attempt; `lost: true` loses the COMMIT acknowledgement and asks the witness, like identity-transaction.
function transactionsFor(db, { lost = false, witnessDb = db } = {}) {
  const outcome = { committed: false, rolledBack: false };
  return { outcome, async run(work, { witness } = {}) {
    let value;
    try {
      value = await work(db.tx);
    } catch (error) {
      outcome.rolledBack = true;
      throw error;
    }
    outcome.committed = true;
    if (!lost) return value;
    if (!await witness.lock(witnessDb.tx)) throw Object.assign(new Error('x'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
    if (await witness.read(witnessDb.tx) === db.tx.commandId) return value;
    throw Object.assign(new Error('x'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
  } };
}

const LOCK_USER = [/FROM users[\s\S]*FOR NO KEY UPDATE/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })];

test('the seal writes this command id on the user, then beforeCommit runs before COMMIT', async () => {
  const db = scripted([[/UPDATE users SET identity_command_id/, () => ({ rowCount: 1 })]]);
  const order = [];
  const transactions = transactionsFor(db);
  const value = await createSealedCommand(transactions)({ user: 'u1', beforeCommit: () => order.push('hook') },
    async () => { order.push('work'); return { ok: true }; });
  assert.deepEqual(value, { ok: true });
  assert.deepEqual(order, ['work', 'hook']);
  const seal = db.log.find(entry => /identity_command_id/.test(entry.sql));
  assert.deepEqual(seal.values, ['u1', 'cmd-1']);
});

test('a beforeCommit that throws rolls the whole command back', async () => {
  const db = scripted([[/UPDATE users SET identity_command_id/, () => ({ rowCount: 1 })]]);
  const transactions = transactionsFor(db);
  await assert.rejects(createSealedCommand(transactions)({ user: 'u1', beforeCommit: () => {
    throw Object.assign(new Error('x'), { code: 'OAUTH_FLOW_INVALID' });
  } }, async () => 1), { code: 'OAUTH_FLOW_INVALID' });
  assert.equal(transactions.outcome.rolledBack, true);
  assert.equal(transactions.outcome.committed, false);
});

test('a lost COMMIT is confirmed by ev, or by the seal, and never by a moved seal without ev', async () => {
  const sealed = cmd => scripted([LOCK_USER, [/SELECT identity_command_id/, () => ({ rows: [{ identity_command_id: cmd }] })]]);
  const writer = () => scripted([[/UPDATE users SET identity_command_id/, () => ({ rowCount: 1 })]]);
  // Seal still ours.
  let db = writer();
  assert.equal(await createSealedCommand(transactionsFor(db, { lost: true, witnessDb: sealed('cmd-1') }))(
    { user: 'u1' }, async () => 'done'), 'done');
  // Another command moved the seal and there is no evidence: indeterminate.
  db = writer();
  await assert.rejects(createSealedCommand(transactionsFor(db, { lost: true, witnessDb: sealed('cmd-2') }))(
    { user: 'u1' }, async () => 'done'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
  // ev of this attempt wins over the moved seal.
  db = writer();
  assert.equal(await createSealedCommand(transactionsFor(db, { lost: true, witnessDb: sealed('cmd-2') }))(
    { user: 'u1', evidence: async (tx, value) => value === 'done' }, async () => 'done'), 'done');
  // Without seal and without evidence nothing confirms.
  db = writer();
  await assert.rejects(createSealedCommand(transactionsFor(db, { lost: true, witnessDb: sealed('cmd-1') }))(
    { user: 'u1', seal: false }, async () => 'done'), { code: 'IDENTITY_COMMIT_INDETERMINATE' });
  assert.equal(db.saw(/identity_command_id = \$2/), false, 'seal: false writes no seal');
});

test('the witness locks the user named by the settled result', async () => {
  const witnessDb = scripted([LOCK_USER, [/SELECT identity_command_id/, () => ({ rows: [{ identity_command_id: 'cmd-1' }] })]]);
  const db = scripted([[/UPDATE users SET identity_command_id/, () => ({ rowCount: 1 })]]);
  await createSealedCommand(transactionsFor(db, { lost: true, witnessDb }))({ user: value => value.userId },
    async () => ({ userId: 'u1' }));
  assert.deepEqual(witnessDb.log[0].values, ['u1']);
});

test('the vault admission is closed: callbacks, extra keys and mixed proofs are refused before any statement', async () => {
  const bad = [
    { kind: 'account', proof: { sessionHash: HASH }, check: () => true },
    { kind: 'account', proof: { sessionHash: HASH, generation: '1' } },
    // E5 FASE2 punto 8: el origen OAuth (startSnapshot, o el tipo provider) exige la época del Cloud vivo.
    { kind: 'account', proof: { generation: '1', startSnapshot: '1:2:' } },
    { kind: 'provider', provisionalId: `oauth:google:${HASH}`, installationId: 'i', token: 'oauth:f' },
    { kind: 'account', proof: { sessionHash: 'short' } },
    { kind: 'signup', signupId: 'psu_1', activationId: 'not-a-uuid' },
    { kind: 'provider', provisionalId: 'oauth:google:x', installationId: 'i', token: 'oauth:f', authorityEpoch: EPOCH },
    { kind: 'other' },
    Object.assign(Object.create({ inherited: true }), { kind: 'account', proof: { generation: '1' } }),
  ];
  for (const admission of bad) {
    const db = scripted([]);
    await assert.rejects(admitBegin(db.tx, { userId: 'u1', admission }), { code: 'IDENTITY_INPUT_INVALID' });
    assert.equal(db.log.length, 0);
  }
});

test('an account admission with a stale generation fails, and vaults.create then creates nothing', async () => {
  const db = scripted([LOCK_USER, [/auth_generation::text = \$2/, () => ({ rowCount: 0 })]]);
  await assert.rejects(admitBegin(db.tx, { userId: 'u1', admission: { kind: 'account', proof: { generation: '3' } } }),
    { code: 'IDENTITY_PROOF_INVALID' });
  // Through identity-vaults.create: zero INSERT into vaults.
  const vaultDb = scripted([LOCK_USER, [/auth_generation::text = \$2/, () => ({ rowCount: 0 })],
    [/account_tombstones AS t/, () => ({ rowCount: 1 })]]);
  const vaults = createIdentityVaults({ pool: {}, transactions: transactionsFor(vaultDb) });
  await assert.rejects(vaults.create({ userId: 'u1', admission: { kind: 'account', proof: { generation: '3' } } }),
    { code: 'IDENTITY_PROOF_INVALID' });
  assert.equal(vaultDb.saw(/INSERT INTO vaults/), false);
  assert.equal(vaultDb.saw(/vault_creations|pg_advisory_xact_lock/), false, 'creating a vault counts nothing');
});

test('an account admission by session reads the live session; with an epoch it also checks the guard', async () => {
  const db = scripted([[/FROM auth_sessions s JOIN users u/, () => ({ rows: [{ session_key_hash: HASH }], rowCount: 1 })],
    [/pg_stat_clear_snapshot/, () => ({})], [/AS valid/, () => ({ rows: [{ valid: false }] })]]);
  await assert.rejects(admitBegin(db.tx, { userId: 'u1',
    admission: { kind: 'account', proof: { sessionHash: HASH }, authorityEpoch: EPOCH } }), { code: 'OAUTH_EPOCH_INVALID' });
  const ok = scripted([[/FROM auth_sessions s JOIN users u/, () => ({ rows: [{ session_key_hash: HASH }], rowCount: 1 })]]);
  assert.deepEqual(await admitBegin(ok.tx, { userId: 'u1', admission: { kind: 'account', proof: { sessionHash: HASH } } }),
    { kind: 'account' });
  const none = scripted([]);
  await assert.rejects(admitBegin(none.tx, { userId: 'u1', admission: { kind: 'account', proof: { sessionHash: HASH } } }),
    { code: 'SESSION_INVALID' });
});

function signupDb({ live = true, held = true } = {}) {
  return scripted([
    [/provisional_id = \$2/, () => ({ rowCount: 1 })],
    [/SELECT installation_id FROM pending_signups WHERE id = \$1$/, () => ({ rows: [{ installation_id: 'inst-1' }] })],
    [/FOR UPDATE/, () => ({ rows: [{ installation_id: 'inst-1' }], rowCount: 1 })],
    [/status = 'PROVISIONING'/, () => ({ rowCount: live ? 1 : 0 })],
    [/AS until/, () => ({ rows: [{ until: new Date(Date.now() + 120_000) }] })],
    [/WITH renewed/, () => ({ rows: [{ held }] })],
    [/SET activation_until/, () => ({ rowCount: 1 })],
  ]);
}

test('a signup admission renews reservation and concession of exactly its UUID', async () => {
  const signupId = 'psu_abc';
  const userId = stableUserId(signupId);
  const admission = { kind: 'signup', signupId, activationId: ACTIVATION };
  const db = signupDb();
  assert.deepEqual(await admitBegin(db.tx, { userId, admission }), { kind: 'signup' });
  const renew = db.log.find(entry => /WITH renewed/.test(entry.sql));
  assert.deepEqual(renew.values.slice(0, 3), ['inst-1', userId, `signup:${signupId}:${ACTIVATION}`]);
  assert.ok(db.saw(/SET activation_until/));
  const order = db.log.map(entry => entry.sql);
  assert.ok(order.findIndex(sql => /FOR NO KEY UPDATE/.test(sql)) < order.findIndex(sql => /FOR UPDATE$/.test(sql.trim())),
    'installation before signup');
  await assert.rejects(admitBegin(signupDb().tx, { userId: 'usr_other', admission }), { code: 'SIGNUP_CONCESSION_LOST' });
  const lost = signupDb({ live: false });
  await assert.rejects(admitBegin(lost.tx, { userId, admission }), { code: 'SIGNUP_CONCESSION_LOST' });
  assert.equal(lost.saw(/SET activation_until/), false);
  await assert.rejects(admitBegin(signupDb({ held: false }).tx, { userId, admission }), { code: 'SIGNUP_CONCESSION_LOST' });
});

test('a provider admission needs its provisional, its reservation token and the epoch', async () => {
  const admission = { kind: 'provider', provisionalId: `oauth:google:${HASH}`, installationId: 'inst-1',
    token: 'oauth:flow-1', authorityEpoch: EPOCH };
  const rules = (held, provisional = 1, valid = true) => scripted([
    [/provisional_id = \$2/, () => ({ rowCount: provisional })],
    [/AS until/, () => ({ rows: [{ until: new Date() }] })],
    [/WITH renewed/, () => ({ rows: [{ held }] })],
    [/AS valid/, () => ({ rows: [{ valid }] })],
  ]);
  assert.deepEqual(await admitBegin(rules(true).tx, { userId: 'u1', admission }), { kind: 'provider' });
  // §1.5: a stale epoch is rejected before the first write (the reservation is not renewed).
  const stale = rules(true, 1, false);
  await assert.rejects(admitBegin(stale.tx, { userId: 'u1', admission }), { code: 'OAUTH_EPOCH_INVALID' });
  assert.equal(stale.saw(/WITH renewed/), false);
  await assert.rejects(admitBegin(rules(false).tx, { userId: 'u1', admission }), { code: 'OAUTH_INSTALLATION_INVALID' });
  await assert.rejects(admitBegin(rules(true, 0).tx, { userId: 'u1', admission }), { code: 'IDENTITY_PROOF_INVALID' });
});

test('admitSession waits with FOR SHARE and then reads the session in a fresh statement', async () => {
  const db = scripted([[/FOR SHARE/, () => ({ rowCount: 1 })],
    [/FROM auth_sessions/, () => ({ rows: [{ email: 'a@example.test' }], rowCount: 1 })]]);
  assert.deepEqual(await admitSession(db.tx.query, { userId: 'u1', sessionHash: HASH }),
    { userId: 'u1', sessionHash: HASH, email: 'a@example.test' });
  assert.match(db.log[0].sql, /FOR SHARE/);
  assert.match(db.log[1].sql, /auth_sessions/);
  const gone = scripted([[/FOR SHARE/, () => ({ rowCount: 1 })]]);
  await assert.rejects(admitSession(gone.tx.query, { userId: 'u1', sessionHash: HASH }), { code: 'SESSION_INVALID' });
  await assert.rejects(admitSession(gone.tx.query, { userId: 'u1', sessionHash: 'x' }), { code: 'SESSION_INVALID' });
});

test('the assignment takes the two-integer key (3,0)', async () => {
  const db = scripted([]);
  await lockAssignment(db.tx);
  assert.deepEqual(db.log.map(entry => entry.values), [[3, 0]]);
  assert.ok(db.log.every(entry => /pg_advisory_xact_lock\(\$1::integer, \$2::integer\)/.test(entry.sql)));
});
