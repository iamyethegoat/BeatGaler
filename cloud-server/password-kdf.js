"use strict";

const crypto = require("crypto");

const SCRYPT_KEY_LENGTH = 64;
const PASSWORD_HASH_ALGORITHM = "scrypt-v1";

function hashPassword(password, saltHex) {
  return new Promise((resolve, reject) => {
    let salt;
    try {
      salt = Buffer.from(String(saltHex || ""), "hex");
    } catch (error) {
      reject(error);
      return;
    }

    crypto.scrypt(String(password), salt, SCRYPT_KEY_LENGTH, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey.toString("hex"));
    });
  });
}

async function verifyPasswordCredential(password, user, derive = hashPassword) {
  const hash = user?.passwordHash || null;
  const salt = user?.passwordSalt || null;
  const algorithm = user?.passwordHashAlgorithm ?? PASSWORD_HASH_ALGORITHM;
  if (algorithm !== PASSWORD_HASH_ALGORITHM || !/^[a-f0-9]{128}$/.test(hash ?? '') || !salt) return null;
  const actual = Buffer.from(await derive(password, salt), 'hex');
  const expected = Buffer.from(hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
    ? { credential: { hash, salt, algorithm } } : null;
}

module.exports = {
  SCRYPT_KEY_LENGTH,
  PASSWORD_HASH_ALGORITHM,
  hashPassword,
  verifyPasswordCredential,
};
