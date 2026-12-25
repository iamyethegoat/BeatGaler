'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { serialize } = require('node:v8');
const { sha256String } = require('../auth-helpers');
const { decryptSecretFromStorage } = require('../secret-envelope');
const { permitSensitive } = require('../identity-proofs');
const { actor, other, fixture } = require('./helpers/identity-mfa-double.cjs');

// The double models the executed SQL over in-memory rows; a failed command discards its draft (ROLLBACK).
const code = expected => error => error?.code === expected;
const snapshot = f => serialize(f.state);
// A recovery must be judged by its assertion, so a rejection becomes a value.
const settle = promise => promise.catch(error => ({ rejected: error?.code ?? String(error) }));

async function enableWithSecret(f, who = actor) {
  const { secret } = await f.setup(who);
  const { recovery_codes: codes } = await f.run(tx => f.mfa.enableMfa(tx, { actor: who, code: f.code(secret), noticeId: f.notice() }));
  return { secret, codes };
}

// Contract §6, computed here independently of the module.
function contractAad(row, kind) {
  return ['account-receipt-v1', row.user_id, row.session_key_hash, kind, row.token_hash,
    kind === 'reauth' ? row.request_hash : ''].join('\0');
}

// null when the contract AAD does not open it, so the caller's assertion decides.
function openReceipt(f, row, kind) {
  try {
    return decryptSecretFromStorage({ ciphertext: row.receipt_ciphertext, nonce: row.receipt_nonce,
      keyVersion: row.receipt_key_version }, { resolveKey: f.keyring.resolveKey, aad: contractAad(row, kind) });
  } catch {
    return null;
  }
}

const tokenRow = (f, token) => f.state.tokens.get(sha256String(token));

test('enable stores the factor and 8 codes with one bump; setup with MFA active answers 409 (D-D)', async () => {
  const f = fixture();
  const { codes } = await enableWithSecret(f);
  assert.equal(codes.length, 8);
  assert.deepEqual([...f.state.codes].sort(), codes.map(sha256String).sort());
  assert.equal(f.state.generation, 2n);
  assert.deepEqual(f.state.notices, ['mfa_enabled']);
  await assert.rejects(f.setup(other), code('MFA_ALREADY_ENABLED'));
  await assert.rejects(f.setup(actor), code('MFA_ALREADY_ENABLED'));
});

test('X134: with MFA active no other setup can replace the factor or its codes', async () => {
  const f = fixture();
  const first = await f.setup(actor);
  const { codes } = await enableWithSecret(f, other);
  const factor = { ...f.state.factor };
  await assert.rejects(f.run(tx => f.mfa.enableMfa(tx, { actor, code: f.code(first.secret), noticeId: f.notice() })),
    code('MFA_ALREADY_ENABLED'));
  assert.deepEqual(f.state.factor, factor);
  assert.deepEqual([...f.state.codes].sort(), codes.map(sha256String).sort());
});

test('a setup expires after 15 monotonic minutes and belongs to its session', async () => {
  const f = fixture();
  const setup = await f.setup(actor);
  await assert.rejects(f.run(tx => f.mfa.enableMfa(tx, { actor: other, code: f.code(setup.secret), noticeId: f.notice() })),
    code('MFA_INVALID'));
  f.advance(900_000);
  await assert.rejects(f.run(tx => f.mfa.enableMfa(tx, { actor, code: f.code(setup.secret), noticeId: f.notice() })),
    code('MFA_INVALID'));
  assert.equal(f.state.factor, null);
});

test('a proof made without MFA stops working once MFA is enabled', async () => {
  const f = fixture();
  const proof = await f.proof('');
  await enableWithSecret(f, other);
  await assert.rejects(f.issue(proof), code('IDENTITY_PROOF_INVALID'));
  assert.equal(f.state.tokens.size, 0);
});

test('the recovery code is spent in the COMMIT of the permit and only there', async () => {
  const f = fixture();
  const { codes } = await enableWithSecret(f);
  const proof = await f.proof(codes[0]);
  f.failOn('INSERT INTO account_tokens');
  await assert.rejects(f.issue(proof));
  f.failOn(null);
  assert.equal(f.state.codes.size, 8, 'rollback keeps the code');
  await f.issue(proof);
  assert.equal(f.state.codes.size, 7);
  assert.equal(f.state.codes.has(sha256String(codes[0])), false);
  await assert.rejects(f.issue(await f.proof(codes[0], other), other), code('IDENTITY_PROOF_INVALID'));
});

test('lost answers: last code reauth and regenerate recover the same results across key rotations (D-A)', async () => {
  const f = fixture();
  const { codes } = await enableWithSecret(f);
  for (const used of codes.slice(0, 7)) await f.issue(await f.proof(used));
  const last = codes[7];
  const lost = await f.issue(await f.proof(last));
  assert.equal(f.state.codes.size, 0);
  const row = tokenRow(f, lost.reauth_token);
  assert.equal(row.request_hash, sha256String(`reauth-v1\0${actor.sessionHash}\0${sha256String(last)}`));
  assert.equal(openReceipt(f, row, 'reauth'), lost.reauth_token);

  f.rotate();
  f.advance(1_000);
  assert.equal(tokenRow(f, lost.reauth_token).receipt_key_version, 2);
  const again = await settle(f.issue(await f.proof(last)));
  assert.equal(again.reauth_token, lost.reauth_token, 'same permit, not another one');
  assert.equal(again.expires_in_ms, lost.expires_in_ms - 1_000);
  await assert.rejects(f.proof(last, actor, 'wrong password'), code('IDENTITY_CREDENTIALS_INVALID'));
  await assert.rejects(f.issue(await f.proof(last, other), other), code('IDENTITY_PROOF_INVALID'));

  const batch = await f.regenerate(lost.reauth_token);
  const spent = tokenRow(f, lost.reauth_token);
  assert.notEqual(spent.consumed_at, null);
  assert.equal(f.state.notices.at(-1), 'mfa_recovery_regenerated');
  assert.equal(spent.request_hash, row.request_hash, 'the batch keeps its request_hash column');
  assert.deepEqual(JSON.parse(openReceipt(f, spent, 'mfa_regenerate')), batch.recovery_codes);
  f.rotate();
  const before = snapshot(f);
  const recovered = await settle(f.regenerate(lost.reauth_token));
  assert.deepEqual(recovered.recovery_codes, batch.recovery_codes);
  assert.deepEqual(snapshot(f), before, 'recovery writes nothing');
  assert.deepEqual([...f.state.codes].sort(), batch.recovery_codes.map(sha256String).sort());

  await assert.rejects(f.issue(await f.proof(last)), code('IDENTITY_PROOF_INVALID'));
  await assert.rejects(f.run(tx => permitSensitive(tx, { ...actor, permitHash: sha256String(lost.reauth_token) })),
    code('REAUTH_REQUIRED'));
});

test('receipts honour the permit deadline and its clamp', async () => {
  const f = fixture();
  const { codes } = await enableWithSecret(f);
  const issued = await f.issue(await f.proof(codes[0]));
  assert.equal(issued.expires_in_ms, 300_000);
  f.advance(300_000);
  await assert.rejects(f.issue(await f.proof(codes[0])), code('IDENTITY_PROOF_INVALID'));

  const g = fixture();
  const enabled = await enableWithSecret(g);
  const permit = await g.issue(await g.proof(g.code(enabled.secret)));
  await g.regenerate(permit.reauth_token);
  g.advance(300_000);
  await assert.rejects(g.regenerate(permit.reauth_token), code('REAUTH_REQUIRED'));

  for (const [ttl, expected] of [[1, 60_000], [1e9, 900_000]]) {
    const h = fixture({ reauthTtlMs: ttl });
    assert.equal((await h.issue(await h.proof(''))).expires_in_ms, expected);
  }
});

test('a new batch removes the previous batch and every reauth receipt except the permit it spends', async () => {
  const f = fixture();
  const { secret, codes } = await enableWithSecret(f);
  const receipt = await f.issue(await f.proof(codes[0]));
  const first = await f.issue(await f.proof(f.code(secret)));
  const one = await f.regenerate(first.reauth_token);
  assert.equal(tokenRow(f, receipt.reauth_token), undefined);
  const second = await f.issue(await f.proof(f.code(secret)));
  const two = await f.regenerate(second.reauth_token);
  assert.notDeepEqual(two.recovery_codes, one.recovery_codes);
  await assert.rejects(f.regenerate(first.reauth_token), code('REAUTH_REQUIRED'));
  assert.deepEqual([...f.state.tokens.keys()], [sha256String(second.reauth_token)]);
  assert.deepEqual([...f.state.codes].sort(), two.recovery_codes.map(sha256String).sort());
});

test('a receipt bound to another permit cannot be opened: 503 and nothing changes', async () => {
  const f = fixture();
  const { codes } = await enableWithSecret(f);
  const a = await f.issue(await f.proof(codes[0]));
  await f.issue(await f.proof(codes[1]));
  const rows = [...f.state.tokens.values()];
  [rows[0].receipt_ciphertext, rows[1].receipt_ciphertext] = [rows[1].receipt_ciphertext, rows[0].receipt_ciphertext];
  [rows[0].receipt_nonce, rows[1].receipt_nonce] = [rows[1].receipt_nonce, rows[0].receipt_nonce];
  const before = snapshot(f);
  await assert.rejects(f.issue(await f.proof(codes[0])), code('SESSION_AUTHORITY_UNAVAILABLE'));
  assert.deepEqual(snapshot(f), before);
  assert.ok(tokenRow(f, a.reauth_token));
});

test('regenerate needs active MFA and a permit of the same session', async () => {
  const f = fixture();
  const plain = await f.issue(await f.proof(''));
  await assert.rejects(f.regenerate(plain.reauth_token), code('MFA_INVALID'));
  const { secret } = await enableWithSecret(f);
  const permit = await f.issue(await f.proof(f.code(secret)));
  await assert.rejects(f.regenerate(permit.reauth_token, other), code('REAUTH_REQUIRED'));
  assert.equal(tokenRow(f, permit.reauth_token).consumed_at, null);
});

test('disable bumps G: an earlier proof and its permits fall, sessions stay (A→B→A)', async () => {
  const f = fixture();
  const { secret } = await enableWithSecret(f);
  const proofA = await f.proof(f.code(secret));
  const permitA = await f.issue(proofA);
  const proofB = await f.mfa.factorProof(await f.inspect(other), f.code(secret));
  await f.run(tx => f.mfa.disableMfa(tx, { actor: other, proof: proofB, noticeId: f.notice() }));
  assert.equal(f.state.factor, null);
  assert.equal(f.state.codes.size, 0);
  assert.equal(f.state.generation, 3n);
  assert.equal(tokenRow(f, permitA.reauth_token), undefined);
  assert.equal(f.state.sessions.size, 2);
  assert.equal(f.state.notices.at(-1), 'mfa_disabled');
  await assert.rejects(f.issue(proofA), code('IDENTITY_PROOF_INVALID'));
  const before = snapshot(f);
  assert.deepEqual(await f.run(tx => f.mfa.disableMfa(tx, { actor, proof: proofB, noticeId: f.notice() })), { ok: true });
  assert.deepEqual(snapshot(f), before);
});

test('disable needs a code of the current factor; a recovery code also works', async () => {
  const f = fixture();
  const { secret } = await enableWithSecret(f);
  const stale = f.mfa.factorProof(await f.inspect(), f.code(secret));
  const candidate = await f.inspect();
  assert.throws(() => f.mfa.factorProof(candidate, '000000x'), code('MFA_INVALID'));
  await f.run(tx => f.mfa.disableMfa(tx, { actor, proof: stale, noticeId: f.notice() }));
  const { codes } = await enableWithSecret(f, other);
  await assert.rejects(f.run(tx => f.mfa.disableMfa(tx, { actor, proof: stale, noticeId: f.notice() })), code('MFA_INVALID'));
  const recovery = f.mfa.factorProof(await f.inspect(), codes[3]);
  await f.run(tx => f.mfa.disableMfa(tx, { actor, proof: recovery, noticeId: f.notice() }));
  assert.equal(f.state.factor, null);
});

test('provider reauth needs the linked subject and the epoch before writing', async () => {
  const f = fixture();
  const base = { kind: 'provider', userId: actor.userId, sessionHash: actor.sessionHash, generation: '1', provider: 'google' };
  const issued = await f.issue({ ...base, subject: 'linked' });
  assert.equal(tokenRow(f, issued.reauth_token).method, 'oauth:google');
  await assert.rejects(f.issue({ ...base, subject: 'other' }), code('IDENTITY_PROOF_INVALID'));
  f.setEpoch(false);
  await assert.rejects(f.issue({ ...base, subject: 'linked' }), code('OAUTH_EPOCH_INVALID'));
  assert.equal(f.state.tokens.size, 1);
  await assert.rejects(f.issue({ ...base, sessionHash: other.sessionHash, subject: 'linked' }), code('IDENTITY_PROOF_INVALID'));
});

test('inspectMfa reads only a live session of the user', async () => {
  const f = fixture();
  await assert.rejects(f.inspect({ userId: actor.userId, sessionHash: sha256String('dead') }), code('SESSION_INVALID'));
  await assert.rejects(f.inspect({ userId: 'someone-else', sessionHash: actor.sessionHash }), code('SESSION_INVALID'));
  assert.equal((await f.inspect()).factor_id, null);
});

test('after the confirmed COMMIT the setup secret can be forgotten; it no longer reaches the proof check', async () => {
  const kept = fixture();
  const forgotten = fixture();
  for (const f of [kept, forgotten]) {
    const { secret } = await enableWithSecret(f);
    if (f === forgotten) {
      assert.equal(f.mfa.forgetSetup({ userId: 'someone-else', sessionHash: actor.sessionHash }), false);
      assert.equal(f.mfa.forgetSetup(actor), true);
    }
    const proof = f.mfa.factorProof(await f.inspect(), f.code(secret));
    await f.run(tx => f.mfa.disableMfa(tx, { actor, proof, noticeId: f.notice() }));
    f.secret = secret;
  }
  // Kept in RAM, the old setup still passes the TOTP check and is stopped only by G.
  await assert.rejects(kept.run(tx => kept.mfa.enableMfa(tx, { actor, code: kept.code(kept.secret), noticeId: kept.notice() })),
    code('IDENTITY_PROOF_INVALID'));
  await assert.rejects(forgotten.run(tx => forgotten.mfa.enableMfa(tx,
    { actor, code: forgotten.code(forgotten.secret), noticeId: forgotten.notice() })), code('MFA_INVALID'));
  assert.equal(forgotten.state.factor, null);
});
