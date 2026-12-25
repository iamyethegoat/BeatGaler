'use strict';

const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('./password-kdf');
const { decryptSecretFromStorage, encryptSecretForStorage } = require('./secret-envelope');
const { normalizeSecretKeyring } = require('./secret-keyring');
const { failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { addNotice } = require('./identity-account-writes');
const { lockUser, requireOAuthEpoch, requireProof, requireSession, spendRecoveryCode } = require('./identity-proofs');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SETUP_TTL_MS = 900_000;
const SETUP_LIMIT = 10_000;
const RECOVERY_COUNT = 8;

function base32Encode(bytes) {
  const bits = [...bytes].map(byte => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map(part => ALPHABET[parseInt(part.padEnd(5, '0'), 2)]).join('');
}

function verifyTotp(secret, code, now) {
  const text = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(text)) return false;
  const indexes = [...secret.replace(/=+$/, '').toUpperCase()].map(char => ALPHABET.indexOf(char));
  if (!indexes.length || indexes.includes(-1)) return false;
  const bits = indexes.map(index => index.toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(byte => parseInt(byte, 2)));
  if (!key.length) return false;
  const tick = Math.floor(now / 30_000);
  return [-1, 0, 1].some(step => {
    if (tick + step < 0) return false;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(tick + step));
    const digest = createHmac('sha1', key).update(counter).digest();
    const value = (digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000;
    return timingSafeEqual(Buffer.from(String(value).padStart(6, '0')), Buffer.from(text));
  });
}

async function inspectMfa(query, { userId, sessionHash }) {
  const { rows } = await query(`SELECT u.username, u.auth_generation::text AS generation,
    u.password_hash AS hash, u.password_salt AS salt, u.password_hash_algorithm AS algorithm,
    m.id AS factor_id, m.secret_ciphertext, m.secret_nonce, m.secret_key_version
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    LEFT JOIN mfa_factors m ON m.user_id = u.id AND m.enabled
    WHERE u.id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp()
    AND u.provisional_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`, [userId, sessionHash]);
  if (rows.length !== 1) throw failure('SESSION_INVALID');
  return { ...rows[0], userId, sessionHash };
}

function receiptAad(row) {
  const consumed = row.consumed_at !== null;
  return ['account-receipt-v1', row.user_id, row.session_key_hash, consumed ? 'mfa_regenerate' : 'reauth',
    row.token_hash, consumed ? '' : row.request_hash].join('\0');
}

function decryptStored(row, prefix, keyVersion, keyring, aad) {
  try {
    return decryptSecretFromStorage({
      ciphertext: row[`${prefix}_ciphertext`], nonce: row[`${prefix}_nonce`], keyVersion,
    }, { resolveKey: keyring.resolveKey, aad });
  } catch {
    throw failure('SESSION_AUTHORITY_UNAVAILABLE');
  }
}

function encryptStored(plaintext, keyring, aad) {
  return encryptSecretForStorage(plaintext, { key: keyring.encryptKey, keyVersion: keyring.activeKeyVersion, aad });
}

// P9 uses the same state discriminator and AAD for rotation. The caller owns the rotation transaction.
function reencryptAccountReceipt(row, sourceKeyring, targetKeyring) {
  return encryptStored(decryptStored(row, 'receipt', row.receipt_key_version, sourceKeyring, receiptAad(row)),
    targetKeyring, receiptAad(row));
}

async function lockActor(tx, actor) {
  if (!await lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
  await requireSession(tx, actor);
}

async function activeFactor(tx, userId) {
  const { rows } = await tx.query('SELECT id FROM mfa_factors WHERE user_id = $1 AND enabled', [userId]);
  return rows[0]?.id ?? null;
}

async function replaceCodes(tx, userId, codes) {
  await tx.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
  requireRowCount(await tx.query(`INSERT INTO mfa_recovery_codes (user_id, code_hash)
    SELECT $1, unnest($2::text[])`, [userId, codes.map(sha256String)]), RECOVERY_COUNT);
}

function makeCodes() {
  return Array.from({ length: RECOVERY_COUNT }, () => `rcv_${randomBytes(10).toString('hex')}`);
}

const RECEIPT_COLUMNS = `user_id, session_key_hash, token_hash, request_hash, consumed_at,
  receipt_ciphertext, receipt_nonce, receipt_key_version`;
const REMAINING_MS = `GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
  (expires_at - statement_timestamp())) * 1000))::int AS remaining_ms`;

function createIdentityAccountMfa({ bump, keyring: config, reauthTtlMs = 300_000,
  now = Date.now, monotonicNow = () => performance.now(), derivePassword = hashPassword }) {
  const keyring = normalizeSecretKeyring(config);
  if (!Number.isFinite(reauthTtlMs)) throw new TypeError('Invalid reauth TTL');
  const ttl = Math.trunc(Math.min(900_000, Math.max(60_000, reauthTtlMs)));
  const setups = new Map();

  function clearExpiredSetups(at = monotonicNow()) {
    for (const [sessionHash, setup] of setups) {
      if (setup.expires > at) break;
      setups.delete(sessionHash);
    }
  }

  async function setupMfa(query, actor) {
    const candidate = await inspectMfa(query, actor);
    if (candidate.factor_id) throw failure('MFA_ALREADY_ENABLED');
    const at = monotonicNow();
    clearExpiredSetups(at);
    setups.delete(actor.sessionHash);
    if (setups.size >= SETUP_LIMIT) throw failure('SESSION_AUTHORITY_UNAVAILABLE');
    const secret = base32Encode(randomBytes(20));
    setups.set(actor.sessionHash, { userId: actor.userId, generation: candidate.generation,
      secret, expires: at + SETUP_TTL_MS });
    const label = encodeURIComponent(`BeatGaler:${candidate.username}`);
    return { ok: true, secret, otpauth_url: `otpauth://totp/${label}?secret=${secret}&issuer=BeatGaler&digits=6&period=30` };
  }

  function secondFactor(candidate, code) {
    const secret = decryptStored(candidate, 'secret', candidate.secret_key_version, keyring, `mfa:${candidate.userId}:totp`);
    const trimmed = String(code ?? '').trim();
    if (verifyTotp(secret, trimmed, now())) return null;
    if (trimmed.startsWith('rcv_')) return sha256String(trimmed);
    throw failure('MFA_INVALID');
  }

  async function provePassword(candidate, password, code) {
    if (!candidate.hash) throw failure('PROVIDER_REAUTH_REQUIRED');
    if (candidate.algorithm !== PASSWORD_HASH_ALGORITHM || !/^[a-f0-9]{128}$/.test(candidate.hash)) {
      throw failure('IDENTITY_PROOF_INVALID');
    }
    const expected = Buffer.from(candidate.hash, 'hex');
    const actual = Buffer.from(await derivePassword(password, candidate.salt), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw failure('IDENTITY_CREDENTIALS_INVALID');
    return { ...factorProof(candidate, code), kind: 'password' };
  }

  function factorProof(candidate, code) {
    const factorId = candidate.factor_id;
    const recoveryHash = factorId ? secondFactor(candidate, code) : null;
    return { userId: candidate.userId, sessionHash: candidate.sessionHash, generation: candidate.generation,
      factorId, recoveryHash };
  }

  function requireBoundProof(tx, actor, proof) {
    if (proof?.userId !== actor.userId || proof.sessionHash !== actor.sessionHash) {
      throw failure('IDENTITY_PROOF_INVALID');
    }
    return requireProof(tx, proof);
  }

  async function storePermit(tx, actor, method, recoveryHash = null) {
    const token = `reauth_${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256String(token);
    const requestHash = recoveryHash === null ? null : sha256String(`reauth-v1\0${actor.sessionHash}\0${recoveryHash}`);
    const binding = { user_id: actor.userId, session_key_hash: actor.sessionHash, token_hash: tokenHash,
      request_hash: requestHash, consumed_at: null };
    const receipt = requestHash && encryptStored(token, keyring, receiptAad(binding));
    const { rows } = requireRowCount(await tx.query(`INSERT INTO account_tokens
      (user_id, session_key_hash, token_hash, kind, method, request_hash, issued_at, expires_at,
       receipt_ciphertext, receipt_nonce, receipt_key_version)
      VALUES ($1, $2, $3, 'reauth', $4, $5, statement_timestamp(),
        statement_timestamp() + interval '1 millisecond' * $6::double precision, $7, $8, $9)
      RETURNING ${REMAINING_MS}`, [actor.userId, actor.sessionHash, tokenHash, method,
      requestHash, ttl, receipt?.ciphertext ?? null, receipt?.nonce ?? null, receipt?.keyVersion ?? null]), 1);
    return { ok: true, reauth_token: token, expires_in_ms: rows[0].remaining_ms };
  }

  async function issueReauth(tx, { actor, proof, epoch }) {
    await lockActor(tx, actor);
    await requireBoundProof(tx, actor, proof);
    if (proof.kind === 'provider') {
      if (!['google', 'x'].includes(proof.provider) || typeof proof.subject !== 'string' || !proof.subject) {
        throw failure('IDENTITY_PROOF_INVALID');
      }
      const { rowCount } = await tx.query(`SELECT 1 FROM provider_identities
        WHERE user_id = $1 AND provider = $2 AND provider_subject = $3`, [actor.userId, proof.provider, proof.subject]);
      if (rowCount !== 1) throw failure('IDENTITY_PROOF_INVALID');
      await requireOAuthEpoch(tx.query, epoch);
      return storePermit(tx, actor, `oauth:${proof.provider}`);
    }
    const { recoveryHash, factorId } = proof;
    if (recoveryHash === null) return storePermit(tx, actor, factorId ? 'password+totp' : 'password');
    const requestHash = sha256String(`reauth-v1\0${actor.sessionHash}\0${recoveryHash}`);
    const { rows: [prior] } = await tx.query(`SELECT ${RECEIPT_COLUMNS}, ${REMAINING_MS}
      FROM account_tokens WHERE user_id = $1 AND session_key_hash = $2 AND request_hash = $3
      AND kind = 'reauth' AND consumed_at IS NULL AND expires_at > statement_timestamp()`,
    [actor.userId, actor.sessionHash, requestHash]);
    if (prior) {
      const token = decryptStored(prior, 'receipt', prior.receipt_key_version, keyring, receiptAad(prior));
      return { ok: true, reauth_token: token, expires_in_ms: prior.remaining_ms };
    }
    await spendRecoveryCode(tx, actor.userId, recoveryHash);
    return storePermit(tx, actor, 'password+recovery', recoveryHash);
  }

  async function enableMfa(tx, { actor, code, noticeId }) {
    await lockActor(tx, actor);
    if (await activeFactor(tx, actor.userId)) throw failure('MFA_ALREADY_ENABLED');
    const setup = setups.get(actor.sessionHash);
    if (!setup || setup.userId !== actor.userId || setup.expires <= monotonicNow() ||
        !verifyTotp(setup.secret, code, now())) throw failure('MFA_INVALID');
    await requireProof(tx, { kind: 'password', userId: actor.userId, generation: setup.generation });
    if (setups.get(actor.sessionHash) !== setup || setup.expires <= monotonicNow()) throw failure('MFA_INVALID');
    const secret = encryptStored(setup.secret, keyring, `mfa:${actor.userId}:totp`);
    const codes = makeCodes();
    await bump(tx, actor.userId);
    requireRowCount(await tx.query(`INSERT INTO mfa_factors
      (id, user_id, factor_type, secret_ciphertext, secret_nonce, secret_key_version, enabled)
      VALUES ($1, $2, 'totp', $3, $4, $5, true)
      ON CONFLICT (user_id, factor_type) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext,
        secret_nonce = EXCLUDED.secret_nonce, secret_key_version = EXCLUDED.secret_key_version, enabled = true
      WHERE NOT mfa_factors.enabled`, [randomUUID(), actor.userId, secret.ciphertext, secret.nonce, secret.keyVersion]), 1);
    await replaceCodes(tx, actor.userId, codes);
    await addNotice(tx, { id: noticeId, userId: actor.userId, type: 'mfa_enabled' });
    return { ok: true, recovery_codes: codes };
  }

  // Call only after enableMfa's COMMIT is confirmed: the TOTP secret then leaves RAM.
  function forgetSetup({ userId, sessionHash }) {
    if (setups.get(sessionHash)?.userId !== userId) return false;
    return setups.delete(sessionHash);
  }

  async function disableMfa(tx, { actor, proof, noticeId }) {
    await lockActor(tx, actor);
    const factorId = await activeFactor(tx, actor.userId);
    if (factorId === null) return { ok: true };
    if (proof?.factorId !== factorId) throw failure('MFA_INVALID');
    const userId = actor.userId;
    await requireBoundProof(tx, actor, { ...proof, kind: 'password' });
    await bump(tx, userId, proof.recoveryHash === null ? undefined : () => spendRecoveryCode(tx, userId, proof.recoveryHash));
    requireRowCount(await tx.query('DELETE FROM mfa_factors WHERE user_id = $1 AND id = $2', [userId, factorId]), 1);
    await tx.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
    await addNotice(tx, { id: noticeId, userId, type: 'mfa_disabled' });
    return { ok: true };
  }

  async function regenerateRecovery(tx, { actor, noticeId }) {
    await lockActor(tx, actor);
    if (!await activeFactor(tx, actor.userId)) throw failure('MFA_INVALID');
    const keys = [actor.userId, actor.sessionHash, actor.permitHash];
    const { rows: [permit] } = await tx.query(`SELECT ${RECEIPT_COLUMNS} FROM account_tokens
      WHERE user_id = $1 AND session_key_hash = $2 AND token_hash = $3 AND kind = 'reauth'
      AND expires_at > statement_timestamp()`, keys);
    if (!permit) throw failure('REAUTH_REQUIRED');
    if (permit.consumed_at !== null) {
      const payload = decryptStored(permit, 'receipt', permit.receipt_key_version, keyring, receiptAad(permit));
      try {
        return { ok: true, recovery_codes: JSON.parse(payload) };
      } catch {
        throw failure('SESSION_AUTHORITY_UNAVAILABLE');
      }
    }
    const codes = makeCodes();
    const receipt = encryptStored(JSON.stringify(codes), keyring, receiptAad({ ...permit, consumed_at: true }));
    const saved = await tx.query(`UPDATE account_tokens SET consumed_at = statement_timestamp(),
      receipt_ciphertext = $4, receipt_nonce = $5, receipt_key_version = $6
      WHERE user_id = $1 AND session_key_hash = $2 AND token_hash = $3 AND kind = 'reauth'
      AND consumed_at IS NULL AND expires_at > statement_timestamp()`,
    [...keys, receipt.ciphertext, receipt.nonce, receipt.keyVersion]);
    if (saved.rowCount !== 1) throw failure('REAUTH_REQUIRED');
    await tx.query(`DELETE FROM account_tokens WHERE user_id = $1 AND kind = 'reauth' AND token_hash <> $2`,
      [actor.userId, actor.permitHash]);
    await replaceCodes(tx, actor.userId, codes);
    await addNotice(tx, { id: noticeId, userId: actor.userId, type: 'mfa_recovery_regenerated' });
    return { ok: true, recovery_codes: codes };
  }

  return { inspectMfa, setupMfa, clearExpiredSetups, factorProof, provePassword, issueReauth, enableMfa, forgetSetup, disableMfa,
    regenerateRecovery };
}

module.exports = { createIdentityAccountMfa, inspectMfa, reencryptAccountReceipt };
