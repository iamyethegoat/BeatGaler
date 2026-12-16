"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { hashPassword, verifyPasswordCredential, SCRYPT_KEY_LENGTH } = require("../password-kdf");

test("hashPassword waits for the asynchronous scrypt result", async t => {
  const derivedKey = Buffer.alloc(SCRYPT_KEY_LENGTH, 42);
  let complete;
  const scrypt = t.mock.method(crypto, "scrypt", (_password, _salt, _length, callback) => {
    complete = callback;
  });
  const scryptSync = t.mock.method(crypto, "scryptSync", () => {
    throw new Error("Unexpected synchronous scrypt");
  });

  let finished = false;
  const pending = hashPassword("test password", "0011").then(hash => {
    finished = true;
    return hash;
  });
  // Keep early rejection handled until the assertions can run.
  pending.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scryptSync.mock.callCount(), 0);
  assert.equal(scrypt.mock.callCount(), 1);
  assert.equal(finished, false);

  complete(null, derivedKey);
  assert.equal(await pending, derivedKey.toString("hex"));
});

test("hash and verify preserve legacy scrypt hashes without synchronous derivation", async t => {
  const password = "correct horse battery staple";
  const saltHex = "00112233445566778899aabbccddeeff";
  const expected = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), SCRYPT_KEY_LENGTH).toString("hex");

  const sync = t.mock.method(crypto, "scryptSync", () => {
    throw new Error("Unexpected synchronous scrypt");
  });

  const actual = await hashPassword(password, saltHex);
  assert.equal(actual, expected, "async KDF must preserve existing scrypt hash compatibility");
  assert.equal((await verifyPasswordCredential(password, { passwordSalt: saltHex, passwordHash: expected })).credential.hash, expected);
  assert.equal(await verifyPasswordCredential("wrong password", { passwordSalt: saltHex, passwordHash: expected }), null);
  assert.equal(sync.mock.callCount(), 0);
});


test("verification uses the credential supplied by the authority for each attempt", async () => {
  const salt = "11".repeat(16);
  const first = { passwordSalt: salt, passwordHash: await hashPassword("before reset", salt) };
  const second = { passwordSalt: salt, passwordHash: await hashPassword("after reset", salt) };
  assert.deepEqual(await verifyPasswordCredential("before reset", first), {
    credential: { hash: first.passwordHash, salt, algorithm: "scrypt-v1" },
  });
  assert.equal(await verifyPasswordCredential("before reset", second), null);
  assert.equal(await verifyPasswordCredential("after reset", second) != null, true);
  assert.equal(await verifyPasswordCredential("after reset", { ...second, passwordHashAlgorithm: "unknown" }), null);
});
