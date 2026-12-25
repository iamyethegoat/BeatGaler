'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createPostgresAccounts } = require('../../identity-accounts');
const { createIdentityTransactions } = require('../../identity-transaction');
const { hashPassword, PASSWORD_HASH_ALGORITHM, verifyPasswordCredential } = require('../../password-kdf');
const { password } = require('./accounts-postgres.cjs');

function openAccounts(pool, options = {}) {
  return createPostgresAccounts({
    pool, transactions: createIdentityTransactions({ pool }),
    keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 },
    signupPepper: 'identity-postgres-fixture-pepper-0123456789',
    ...options,
  });
}

async function seedAccount(pool, name, number, { vault = true } = {}) {
  const id = `usr_${name}`;
  const email = `${name}@example.test`;
  const salt = randomBytes(16).toString('hex');
  await pool.query(`INSERT INTO users(id,username,username_source,email,password_hash,password_hash_algorithm,password_salt)
    VALUES($1,$2,'beatgaler',$3,$4,$5,$6)`, [id, `${name.replaceAll('-', '')}#0001`, email,
    await hashPassword(password, salt), PASSWORD_HASH_ALGORITHM, salt]);
  if (vault) {
    await pool.query(`INSERT INTO vaults(id,user_id,telegram_chat_id,title)
      VALUES($1,$2,$3,'Vault de prueba')`, [`vault_${name}`, id, `-1000000000${number}`]);
  }
  await passwordProof(openAccounts(pool).accounts, { id, email });
  return { id, email, installation: `install_${name}` };
}

async function passwordProof(accounts, { id, email }) {
  const candidate = await accounts.loginCandidate(email);
  assert.equal(candidate?.userId, id, 'P9-B must see the account fixture');
  assert.ok(await verifyPasswordCredential(password, {
    passwordHash: candidate.hash, passwordSalt: candidate.salt, passwordHashAlgorithm: candidate.algorithm,
  }), 'P9-B must accept the fixture credential');
  return { kind: 'password', userId: id, generation: candidate.generation };
}

async function verifiedSignup(accounts, name, installationId) {
  const email = `${name}@signup.example.test`;
  const created = await accounts.register({ email, usernameBase: name.replaceAll('-', '').slice(0, 20),
    password, installationId, mailAllowed: true });
  assert.equal(created.created, true);
  const claim = await accounts.claimDelivery();
  assert.equal(claim.kind, 'signup_verification');
  assert.equal(claim.secret.email, email);
  await accounts.completeDelivery(claim, { ok: true });
  const input = { signupId: created.signup_id, continuation: created.continuation };
  await accounts.verifySignup({ ...input, challenge: claim.secret.manual_code });
  return input;
}

module.exports = { openAccounts, passwordProof, seedAccount, verifiedSignup };
