'use strict';

// X80-C U3a · D8. completeProviderReauth of the PostgreSQL port (identity-accounts.js) with the real P5 engine and
// scripted SQL: the permit (account_tokens) and the admission of the flow share ONE transaction; P5 admits only with the
// evidence read inside that transaction, after the permit; it keeps the permit only after the COMMIT, and any refusal
// finishes the flow without one. The real SQL runs in identity-account-contract-postgres.integration.cjs.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes } = require('node:crypto');
const { sha256String } = require('../auth-helpers');
const { createPostgresAccounts } = require('../identity-accounts');
const { createOAuthFlows } = require('../oauth-flows');

const EPOCH = 'd'.repeat(32);
const SESSION = 'c'.repeat(64);
const OTHER = 'e'.repeat(64);
const KEYRING = { key: randomBytes(32), keyVersion: 1 };

// `inTx` changes what the evidence read sees once the transaction has started (after BEGIN, before the admission).
function database({ inTx = {} } = {}) {
  const log = [];
  let open = false;
  const user = () => ({ id: 'u1', g: '4', session: SESSION, subject: 'gsub', visible: true, provisional: false,
    bumped_here: false, ...(open ? inTx : {}) });
  const rules = [
    [/pg_stat_clear_snapshot/, () => ({})],
    [/AS epoch/, () => ({ rows: [{ epoch: EPOCH }] })],
    [/AS valid/, values => ({ rows: [{ valid: values[0] === `beatgaler-single-cloud-guard:${EPOCH}` }] })],
    [/AS provisional/, () => ({ rows: [user()] })],
    [/SELECT id FROM users WHERE id = \$1 FOR/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
    [/FROM auth_sessions s JOIN users u/, values => (values[1] === SESSION
      ? { rows: [{ session_key_hash: SESSION }], rowCount: 1 } : {})],
    [/auth_generation::text = \$2/, values => (values[1] === '4' ? { rowCount: 1 } : {})],
    [/FROM provider_identities\s+WHERE user_id = \$1 AND provider = \$2 AND provider_subject = \$3/,
      values => (values[2] === 'gsub' ? { rowCount: 1 } : {})],
    [/INSERT INTO account_tokens/, () => ({ rows: [{ remaining_ms: 300_000 }], rowCount: 1 })],
    [/SET identity_command_id/, () => ({ rowCount: 1 })],
  ];
  const query = async (sql, values = []) => {
    log.push({ sql, values });
    const rule = rules.find(([pattern]) => pattern.test(sql));
    return { rows: [], rowCount: 0, ...(rule ? await rule[1](values) : {}) };
  };
  const transactions = { calls: 0, async run(work) {
    this.calls += 1;
    open = true;
    try { return await work({ commandId: `cmd-${this.calls}`, query }); }
    finally { open = false; }
  } };
  return { log, query, transactions, index: pattern => log.findIndex(entry => pattern.test(entry.sql)) };
}

// A reauth flow started by SESSION, whose callback verified the subject: the poll of that session finds it `ready`.
async function readyFlow() {
  const flows = createOAuthFlows({ proveCookie: () => true, readStart: async () => ({ epoch: EPOCH }) });
  const started = await flows.start({ provider: 'google', purpose: 'reauth', installationId: 'inst-1', userId: 'u1', g: '4',
    sessionHash: SESSION, providerSubject: 'gsub' });
  const claim = flows.claimCallback({ state: started.state, provider: 'google', proof: 'cookie' });
  const evidence = { epoch: EPOCH, userId: 'u1', g: '4', sessionHash: SESSION, providerSubject: 'gsub' };
  assert.ok(flows.verified(claim, { userId: 'u1', g: '4', providerSubject: 'gsub' }, evidence));
  const poll = () => flows.reservePoll({ flowId: started.flowId, installationId: 'inst-1', sessionHash: SESSION,
    proof: 'cookie' });
  const reserved = poll();
  assert.equal(reserved.status, 'ready');
  return { flows, poll, ticket: reserved.ticket };
}

function port(db, flows) {
  return createPostgresAccounts({ pool: { query: db.query, connect: async () => { throw new Error('no client'); } },
    transactions: db.transactions, keyring: KEYRING, signupPepper: 'pepper', oauthFlows: flows });
}

const delivered = { epoch: EPOCH, userId: 'u1', g: '4', sessionHash: SESSION, sessionLive: true, installationId: 'inst-1',
  associated: true };

test('D8: one transaction issues the permit and admits the flow; P5 delivers that permit once', async () => {
  const { flows, poll, ticket } = await readyFlow();
  const db = database();
  assert.deepEqual(await port(db, flows).completeProviderReauth({ ticket, actor: { userId: 'u1', sessionHash: SESSION } }),
    { ok: true });
  assert.equal(db.transactions.calls, 1, 'a single transaction');
  const insert = db.log.find(entry => /INSERT INTO account_tokens/.test(entry.sql));
  assert.ok(insert, 'the permit is written');
  assert.equal(insert.values[3], 'oauth:google');
  // The admission evidence is read after the permit, inside the transaction.
  const evidenceReads = db.log.map((entry, i) => (/AS provisional/.test(entry.sql) ? i : -1)).filter(i => i >= 0);
  assert.ok(evidenceReads.at(-1) > db.index(/INSERT INTO account_tokens/), 'evidence after the permit');
  const final = poll();
  assert.equal(final.status, 'reserved');
  const result = flows.consume(final.ticket, delivered);
  assert.equal(result.status, 'final');
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'google');
  assert.equal(sha256String(result.permission), insert.values[2], 'the delivered permit is the committed one');
  assert.ok(result.expiresInMs > 0 && result.expiresInMs <= 300_000);
  assert.deepEqual(flows.consume(final.ticket, delivered), { status: 'pending' }, 'delivered once');
});

test('D8: a session revoked before the COMMIT gets no permit and the flow ends without one', async () => {
  const { flows, poll, ticket } = await readyFlow();
  const db = database({ inTx: { session: null } });
  await assert.rejects(port(db, flows).completeProviderReauth({ ticket, actor: { userId: 'u1', sessionHash: SESSION } }),
    { code: 'OAUTH_FLOW_INVALID' });
  const final = poll();
  assert.equal(final.status, 'reserved');
  assert.deepEqual(flows.consume(final.ticket, {}), { status: 'final', ok: false });
});

test('D8: a generation moved by someone else inside the transaction refuses the admission', async () => {
  const { flows, poll, ticket } = await readyFlow();
  const db = database({ inTx: { g: '5' } });
  await assert.rejects(port(db, flows).completeProviderReauth({ ticket, actor: { userId: 'u1', sessionHash: SESSION } }));
  assert.deepEqual(flows.consume(poll().ticket, {}), { status: 'final', ok: false });
});

test('D8: only the session that started the flow completes it; nothing is read or written for another', async () => {
  const { flows, ticket } = await readyFlow();
  const db = database();
  const accounts = port(db, flows);
  await assert.rejects(accounts.completeProviderReauth({ ticket, actor: { userId: 'u1', sessionHash: OTHER } }),
    { code: 'OAUTH_FLOW_INVALID' });
  await assert.rejects(accounts.completeProviderReauth({ ticket: { ...ticket, purpose: 'login' },
    actor: { userId: 'u1', sessionHash: SESSION } }), { code: 'OAUTH_FLOW_INVALID' });
  assert.equal(db.log.length, 0);
  // The genuine poll still completes afterwards.
  assert.deepEqual(await accounts.completeProviderReauth({ ticket, actor: { userId: 'u1', sessionHash: SESSION } }),
    { ok: true });
});
