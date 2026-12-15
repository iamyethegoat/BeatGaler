"use strict";

// E4c: the authority (here its real interface over a memory port) decides the vault of each account. MASTER is a double
// that uses the real deadlines. Its real classification and transport are covered in user-storage-master.test.cjs.
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const test = require("node:test");
const { promisify } = require("node:util");
const v8 = require("node:v8");
const vm = require("node:vm");
const { setImmediate: turn } = require("node:timers/promises");
const { withMasterDeadline } = require("../master-storage-transport");
const { createSessionAuthority } = require("../session-authority");
const { createUserStorageLifecycle } = require("../user-storage-lifecycle");
const { createMemorySessionPort } = require("./helpers/session-fixtures.cjs");

const UNAVAILABLE = { code: "SESSION_AUTHORITY_UNAVAILABLE", message: "SESSION_AUTHORITY_UNAVAILABLE" };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const user = { id: "usr_one", username: "one" };
const stored = { telegram_chat_id: "-1001234567890", title: "Vault", created_at: new Date(7) };
const down = async () => { throw Object.assign(new Error(UNAVAILABLE.message), { code: UNAVAILABLE.code }); };

function harness({ callbackMs = 1000, limit = 450, retry = { windowMs: 40, delayMs: 2 }, userExists, ...overrides } = {}) {
  const port = createMemorySessionPort({ userExists });
  const events = [];
  const groups = new Map();
  const warnings = [];
  // `send` replaces the response of CreateChannel, which Telegram can have applied or not.
  const telegram = { sends: 0, clients: 0, maxClients: 0, send: null, searchHold: null };
  for (const name of ["readVault", "begin", "assign", "cancel"]) port.before[name] = async () => { events.push(name); };

  async function createPrivateUserStorageGroup({ username, accountId, beforeSend }) {
    telegram.clients += 1;
    telegram.maxClients = Math.max(telegram.maxClients, telegram.clients);
    try {
      events.push("search");
      await telegram.searchHold?.();
      if (groups.has(accountId)) return groups.get(accountId);
      try {
        await withMasterDeadline("callback", { callback: callbackMs }, signal => beforeSend({ signal }));
      } catch (error) {
        events.push("sealed");
        if (error?.code === "MASTER_DEADLINE_EXCEEDED") error.creationOutcome = "not_sent";
        throw error;
      }
      telegram.sends += 1;
      events.push("send");
      const create = () => {
        groups.set(accountId, { botApiChatId: -1009000000000 - telegram.sends, title: `${username} [BG:${accountId}]` });
        return groups.get(accountId);
      };
      return telegram.send ? await telegram.send(create) : create();
    } finally {
      telegram.clients -= 1;
    }
  }

  let clock = 1000;
  const lifecycle = createUserStorageLifecycle({
    validateStoredChatId(value) {
      if (!/^-100\d+$/.test(value)) throw new Error("Invalid Telegram storage chat id.");
      return Number(value);
    },
    createPrivateUserStorageGroup,
    masterStorageReady: () => true,
    storageGroupLimit: limit,
    vaults: createSessionAuthority(port).vaults,
    now: () => clock++,
    ...(retry && { retry }),
    logger: { warn: (...args) => warnings.push(args) },
    ...overrides,
  });
  return {
    port, events, groups, telegram, warnings, lifecycle,
    ensure: (options, account = user) => lifecycle.ensureAssigned(account, options),
    inputs: name => port.calls.filter(([operation]) => operation === name).map(([, input]) => input),
  };
}

// Waits a bounded wall-clock time, so that a broken guarantee is a failed assertion and not a hung test.
// The bound is time, not a count of turns: some conditions depend on real timers (the MASTER deadline is
// `callbackMs`), and on a fast machine 10 000 `setImmediate` turns can elapse before a 20 ms timer fires.
async function until(condition, message, boundMs = 3_000) {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await turn();
  }
  if (condition()) return;
  assert.fail(message);
}

// The result of a request that must succeed. A rejection is a failed assertion.
async function succeeds(request) {
  let value;
  await assert.doesNotReject(async () => { value = await request; });
  return value;
}

// Rejects the first `times` calls with a lock or pool failure, before applying them.
function failing(box, name, times) {
  const record = box.port.before[name];
  box.port.before[name] = async input => {
    await record(input);
    if (times-- > 0) await down();
  };
}

// Applies the command and loses its acknowledgement, once.
function losing(box, name) {
  box.port.after[name] = async () => { delete box.port.after[name]; await down(); };
}

test("an existing vault ends here: no legacy wait, no MASTER and no write", async () => {
  const box = harness({ masterStorageReady: () => assert.fail("MASTER must not gate a login") });
  box.port.vaultRows.set(user.id, stored);
  const beforeCreate = async () => assert.fail("there is nothing to create");
  assert.equal(await box.ensure({ beforeCreate }), stored);
  assert.deepEqual(box.events, ["readVault"]);
  // The vault that came with the session needs no other query.
  const own = { ...stored, telegram_chat_id: "-1005" };
  assert.equal(await box.ensure({ vault: own, beforeCreate }), own);
  assert.deepEqual(box.events, ["readVault"]);
  // An unusable vault is never replaced.
  box.port.vaultRows.set(user.id, { ...stored, telegram_chat_id: "malformed" });
  await assert.rejects(box.ensure(), /Invalid Telegram storage chat id/);
  assert.deepEqual(box.events, ["readVault", "readVault"]);
  // A copy in the local account decides nothing.
  const other = harness();
  assert.equal((await other.ensure({}, { ...user, storageChatId: "-1007" })).telegram_chat_id, "-1009000000001");
  assert.equal(other.port.vaultRows.get(user.id).telegram_chat_id, "-1009000000001");
  assert.deepEqual(Object.keys(box.lifecycle).sort(), ["ensureAssigned"], "nothing replaces a vault");
});

test("a PostgreSQL failure never means «no vault»: MASTER is not contacted", async () => {
  for (const [name, events] of [["readVault", ["readVault"]]]) {
    const box = harness();
    failing(box, name, 1);
    await assert.rejects(box.ensure(), UNAVAILABLE);
    assert.deepEqual(box.events, events);
    assert.equal(box.telegram.maxClients, 0);
  }
  const unready = harness({ masterStorageReady: () => false });
  await assert.rejects(unready.ensure(), /Master Telegram storage account is not configured/);
  assert.deepEqual(unready.events, ["readVault"]);
});

test("adopting a group needs no check, attempt or capacity, and carries no attempt", async () => {
  const box = harness({ limit: 1 });
  box.port.vaultRows.set("usr_other", stored);
  box.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  const vault = await succeeds(box.ensure({ beforeCreate: async () => assert.fail("there is nothing to create") }));
  assert.deepEqual(vault, { telegram_chat_id: "-1008", title: "Found", created_at: new Date(1000) });
  assert.deepEqual(box.events, ["readVault", "search", "assign"]);
  assert.deepEqual(box.inputs("assign"), [{ userId: user.id, chatId: "-1008", title: "Found", createdAt: 1000 }]);
  assert.equal("attemptId" in box.inputs("assign")[0], false);

  // Not even after an uncertain send: the group that the search finds does not prove which attempt created it.
  const uncertain = harness();
  uncertain.telegram.send = async create => { create(); throw new Error("lost response"); };
  await assert.rejects(uncertain.ensure(), /lost response/);
  assert.equal((await uncertain.ensure()).telegram_chat_id, "-1009000000001");
  assert.equal("attemptId" in uncertain.inputs("assign")[0], false);
  assert.equal(uncertain.port.attempts.get(user.id).created_chat_id, null);
  assert.equal(uncertain.telegram.sends, 1);
});

test("creating: legacy wait → empty search → check → begin → one send → assign with the same attempt", async () => {
  const box = harness();
  // E5 §4.3: the caller's closed admission reaches begin unchanged.
  const admission = { kind: "account", proof: { sessionHash: "c".repeat(64) } };
  const vault = await succeeds(box.ensure({ admission, beforeCreate: async () => { box.events.push("check"); } }));
  assert.deepEqual(box.events, ["readVault", "search", "check", "begin", "send", "assign"]);
  const [begin] = box.inputs("begin");
  assert.match(begin.attemptId, UUID);
  assert.deepEqual(begin, { userId: user.id, attemptId: begin.attemptId, limit: 450, admission });
  assert.deepEqual(box.inputs("assign"), [{
    userId: user.id, chatId: "-1009000000001", title: "one [BG:usr_one]", createdAt: 1000, attemptId: begin.attemptId,
  }]);
  assert.equal(box.port.vaultRows.get(user.id), vault);
  // The attempt stays as evidence, and each begin has a new ID.
  assert.deepEqual(box.port.attempts.get(user.id), { attempt_id: begin.attemptId, created_chat_id: "-1009000000001" });
  await box.ensure({}, { id: "usr_two", username: "two" });
  assert.notEqual(box.inputs("begin")[1].attemptId, begin.attemptId);
});

test("only `create` sends: the other decisions stop it, and a pending attempt always does", async () => {
  // Another process assigned its vault after this read. It is read again, not sent.
  const assigned = harness();
  const record = assigned.port.before.begin;
  assigned.port.before.begin = async input => { assigned.port.vaultRows.set(user.id, stored); await record(input); };
  assert.equal(await succeeds(assigned.ensure()), stored);
  assert.deepEqual(assigned.events, ["readVault", "search", "begin", "sealed", "readVault"]);

  const pending = harness();
  pending.port.attempts.set(user.id, { attempt_id: "another", created_chat_id: null });
  for (let i = 1; i <= 2; i++) {
    await assert.rejects(pending.ensure(), error => {
      assert.equal(error.message, "A previous creation of this private storage has not been confirmed yet.");
      assert.equal(error.code, undefined, "signup must not expose a new code");
      return true;
    });
    assert.equal(pending.warnings.length, i);
  }
  // Only finding the group resolves it.
  pending.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  assert.equal((await pending.ensure()).telegram_chat_id, "-1008");

  const full = harness({ limit: 1 });
  full.port.vaultRows.set("usr_other", stored);
  await assert.rejects(full.ensure(), {
    message: "Master Telegram storage account is full (1 user groups). Add master account #2 before registering more users.",
  });
  const closed = harness();
  closed.port.vaults.begin = async () => ({ status: "closed" });
  await assert.rejects(closed.ensure(), error => {
    assert.deepEqual([error.message, error.code], ["New private storage cannot be created at the moment.", undefined]);
    return true;
  });
  closed.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  assert.equal((await closed.ensure()).telegram_chat_id, "-1008", "a closed creation still adopts");

  const unknown = harness();
  unknown.port.vaults.begin = async () => ({ status: "other" });
  await assert.rejects(unknown.ensure(), /not authorized/);
  for (const box of [assigned, pending, full, closed, unknown]) {
    assert.equal(box.telegram.sends, 0);
    assert.equal(box.inputs("cancel").length, 0, "only an own attempt can be cancelled");
    assert.equal(box.warnings.flat().join().includes(user.id), false);
  }
});

test("begin without an answer never sends; its own attempt is cancelled, with bounded retries", async () => {
  for (const [applied, lockFailures] of [[false, 0], [true, 0], [true, 3]]) {
    const box = harness({ retry: { windowMs: 2000, delayMs: 1 } });
    if (applied) losing(box, "begin"); else failing(box, "begin", 1);
    failing(box, "cancel", lockFailures);
    await assert.rejects(box.ensure(), UNAVAILABLE);
    assert.equal(box.telegram.sends, 0);
    const [{ attemptId }] = box.inputs("begin");
    const cancels = box.inputs("cancel");
    assert.equal(cancels.length, lockFailures + 1);
    for (const input of cancels) assert.deepEqual(input, { userId: user.id, attemptId });
    assert.ok(box.events.indexOf("sealed") < box.events.indexOf("cancel"), "MASTER is sealed first");
    assert.equal(box.port.attempts.size, 0);
    // The next request gets a new attempt.
    await box.ensure();
    assert.equal(box.telegram.sends, 1);
    assert.notEqual(box.inputs("begin")[1].attemptId, attemptId);
  }
});

test("if the cancellation cannot be proven, the attempt stays and nobody creates again", async () => {
  const exhausted = harness({ retry: { windowMs: 30, delayMs: 10 } });
  losing(exhausted, "begin");
  failing(exhausted, "cancel", Infinity);
  await assert.rejects(exhausted.ensure(), UNAVAILABLE);
  const cancels = exhausted.inputs("cancel").length;
  assert.ok(cancels >= 1 && cancels <= 4, `${cancels} cancellations`);

  // Without the user row, another try could not help either.
  const deleted = harness();
  losing(deleted, "begin");
  deleted.port.before.cancel = async () => { throw Object.assign(new Error("gone"), { code: "SESSION_INVALID" }); };
  await assert.rejects(deleted.ensure(), UNAVAILABLE);
  assert.equal(deleted.inputs("cancel").length, 1);

  for (const box of [exhausted, deleted]) {
    assert.deepEqual(box.warnings, [["[storage] an unused vault creation attempt could not be cancelled and needs review."]]);
    assert.equal(box.port.attempts.size, 1);
    delete box.port.before.cancel;
    await assert.rejects(box.ensure(), /has not been confirmed yet/);
    assert.equal(box.telegram.sends, 0);
  }

  // A deleted account has no attempt to cancel.
  const gone = harness({ userExists: () => false });
  await assert.rejects(gone.ensure(), { code: "SESSION_INVALID" });
  assert.deepEqual([gone.telegram.sends, gone.inputs("cancel").length], [0, 0]);
});

test("after the authorization, only `not_sent` and `definitive_rejection` cancel", async () => {
  for (const [outcome, cancels] of [
    ["not_sent", true], ["definitive_rejection", true], ["uncertain", false], [undefined, false], ["anything else", false],
  ]) {
    const box = harness();
    const failure = Object.freeze(Object.assign(new Error("Telegram failed"), { creationOutcome: outcome }));
    box.telegram.send = async () => { throw failure; };
    await assert.rejects(box.ensure(), error => error === failure);
    assert.equal(box.inputs("cancel").length, cancels ? 1 : 0, String(outcome));
    assert.equal(box.port.attempts.size, cancels ? 0 : 1, String(outcome));
    box.telegram.send = null;
    if (cancels) await box.ensure();
    else await assert.rejects(box.ensure(), /has not been confirmed yet/);
    assert.equal(box.telegram.sends, cancels ? 2 : 1);
  }
  // A rejection without an object cannot prove anything.
  const primitive = harness();
  primitive.telegram.send = () => Promise.reject(null);
  await assert.rejects(primitive.ensure(), error => error === null);
  assert.equal(primitive.port.attempts.size, 1);
});

test("a created group is saved with bounded, identical retries and no other send", async () => {
  for (const [failures, lost] of [[3, false], [0, true]]) {
    const box = harness({ retry: { windowMs: 2000, delayMs: 1 } });
    failing(box, "assign", failures);
    if (lost) losing(box, "assign");
    const vault = await succeeds(box.ensure());
    const inputs = box.inputs("assign");
    assert.equal(inputs.length, failures + (lost ? 2 : 1));
    for (const input of inputs) assert.deepEqual(input, inputs[0], "same chat, title, date and attempt");
    assert.deepEqual(vault, { telegram_chat_id: inputs[0].chatId, title: inputs[0].title, created_at: new Date(1000) });
    assert.equal(box.telegram.sends, 1);
    assert.equal(box.inputs("cancel").length, 0);
  }

  // If they run out, the attempt and the group remain. The next request finds the group.
  const exhausted = harness({ retry: { windowMs: 30, delayMs: 10 } });
  const record = exhausted.port.before.assign;
  failing(exhausted, "assign", Infinity);
  await assert.rejects(exhausted.ensure(), UNAVAILABLE);
  const tries = exhausted.inputs("assign").length;
  assert.ok(tries >= 1 && tries <= 4, `${tries} assignments`);
  assert.equal(exhausted.inputs("cancel").length, 0);
  assert.equal(exhausted.port.attempts.size, 1);
  exhausted.port.before.assign = record;
  assert.equal((await exhausted.ensure()).telegram_chat_id, "-1009000000001");
  assert.equal(exhausted.telegram.sends, 1);

  // A deleted account keeps its evidence and is not retried.
  let exists = true;
  const deleted = harness({ userExists: () => exists });
  deleted.telegram.send = async create => { exists = false; return create(); };
  await assert.rejects(deleted.ensure(), { code: "SESSION_INVALID" });
  assert.equal(deleted.inputs("assign").length, 1);
  assert.equal(deleted.port.attempts.get(user.id).created_chat_id, "-1009000000001");
  assert.equal(deleted.port.vaultRows.size, 0);
  assert.equal(deleted.inputs("cancel").length, 0);
});

test("the retry window outlasts the 5 s after which PostgreSQL ends an orphaned transaction", async t => {
  for (const [name, freed] of [["assign", true], ["cancel", true], ["assign", false]]) {
    const box = harness({ retry: null });
    let elapsed = 0;
    const { mock } = t.mock.method(performance, "now", () => elapsed);
    box.port.before[name] = async () => {
      elapsed += 1900; // Each try waits for the lock and its witness.
      if (!freed || elapsed < 5500) await down();
    };
    if (name === "cancel") losing(box, "begin");
    if (name === "cancel" || !freed) await assert.rejects(box.ensure(), UNAVAILABLE);
    else assert.equal((await succeeds(box.ensure())).telegram_chat_id, "-1009000000001");
    mock.restore();
    assert.equal(box.inputs(name).length, freed ? 3 : 5, `${name}: bounded`);
    if (name === "cancel") assert.equal(box.port.attempts.size, 0);
  }
});

test("a conflict keeps the confirmed vault and the evidence of the leftover group", async () => {
  const box = harness();
  box.telegram.send = async create => { box.port.vaultRows.set(user.id, stored); return create(); };
  assert.equal(await box.ensure(), stored);
  assert.equal(box.port.vaultRows.get(user.id), stored);
  assert.equal(box.port.attempts.get(user.id).created_chat_id, "-1009000000001");
  assert.deepEqual(box.warnings, [["[storage] a vault assignment conflicted: the confirmed vault was kept."]]);

  // The chat belongs to another account, or its vault cannot be read: an error, never another group.
  for (const broken of [false, true]) {
    const foreign = harness();
    foreign.groups.set(user.id, { botApiChatId: stored.telegram_chat_id, title: "Foreign" });
    foreign.port.vaultRows.set("usr_other", stored);
    if (broken) foreign.port.after.assign = async () => { foreign.port.before.readVault = down; };
    await assert.rejects(foreign.ensure(), broken ? UNAVAILABLE : /could not be assigned to this account/);
    assert.equal(foreign.port.vaultRows.has(user.id), false);
    assert.equal(foreign.telegram.sends, 0);
  }
});

test("P2: a check that outlives the deadline never reaches begin, and only fails its caller", { timeout: 10_000 }, async () => {
  const box = harness({ callbackMs: 20 });
  const slow = Promise.withResolvers();
  const first = box.ensure({ beforeCreate: () => slow.promise });
  const failed = assert.rejects(first, { code: "MASTER_DEADLINE_EXCEEDED" });
  await turn();
  const login = box.ensure();
  await failed;
  // The other caller does not inherit the failure. The abandoned check cannot authorize anything when it ends.
  assert.equal((await succeeds(login)).telegram_chat_id, "-1009000000001");
  slow.resolve();
  for (let i = 0; i < 5; i++) await turn();
  assert.equal(box.inputs("begin").length, 1);
  assert.equal(box.inputs("cancel").length, 0, "there is no attempt to cancel");
  assert.deepEqual([box.telegram.sends, box.telegram.maxClients], [1, 1]);

  // A late rejection is observed too.
  const rejected = harness({ callbackMs: 10 });
  const late = Promise.withResolvers();
  await assert.rejects(rejected.ensure({ beforeCreate: () => late.promise }), { code: "MASTER_DEADLINE_EXCEEDED" });
  late.reject(new Error("late"));
  await turn();
  assert.deepEqual([rejected.inputs("begin").length, rejected.telegram.sends], [0, 0]);
});

test("P2: the check receives the signal, never starts after it aborts, and sees the abort after a wait", async () => {
  const box = harness({ callbackMs: 20 });
  const wait = Promise.withResolvers();
  const seen = [];
  await assert.rejects(box.ensure({ beforeCreate: async ({ signal }) => {
    seen.push(signal.aborted);
    await wait.promise;
    seen.push(signal.aborted);
    signal.throwIfAborted();
    seen.push("started");
  } }), { code: "MASTER_DEADLINE_EXCEEDED" });
  wait.resolve();
  for (let i = 0; i < 5; i++) await turn();
  assert.deepEqual(seen, [false, true]);

  let started = false;
  const late = harness({ createPrivateUserStorageGroup: async ({ beforeSend }) => {
    await beforeSend({ signal: AbortSignal.abort(new Error("already aborted")) });
  } });
  await assert.rejects(late.ensure({ beforeCreate: async () => { started = true; } }), /already aborted/);
  assert.equal(started, false);
});

// In its own process, because the test runner would fail before the assertion.
test("P2: a check that throws at once leaves no rejection unhandled if the signal aborts later", async () => {
  const child = async () => {
    const unhandled = [];
    process.on("unhandledRejection", error => unhandled.push(error.message));
    const { createUserStorageLifecycle: create } = require(process.argv[1]);
    const abort = new AbortController();
    const unused = async () => null;
    const lifecycle = create({
      validateStoredChatId: Number, masterStorageReady: () => true, storageGroupLimit: 1,
      createPrivateUserStorageGroup: ({ beforeSend }) => beforeSend({ signal: abort.signal }),
      vaults: { read: unused, begin: unused, assign: unused, cancel: unused },
    });
    const error = await lifecycle.ensureAssigned({ id: "usr_one" }, { beforeCreate() { throw new Error("at once"); } }).catch(value => value);
    abort.abort(new Error("late abort"));
    setTimeout(() => console.log(JSON.stringify({ error: error.message, unhandled })), 20);
  };
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", `(${child})()`, require.resolve("../user-storage-lifecycle")], {
    timeout: 20_000,
  });
  assert.deepEqual(JSON.parse(stdout), { error: "at once", unhandled: [] });
});

test("P2: begin outlives the deadline: MASTER is sealed, begin settles, and only then is it cancelled", { timeout: 10_000 }, async () => {
  for (const outcome of ["create", "lost", "refused", "assigned", "deleted"]) {
    const box = harness({ callbackMs: 20 });
    const waiting = Promise.withResolvers(); // The pool is full.
    const record = box.port.before.begin;
    box.port.before.begin = async input => {
      await record(input);
      await waiting.promise;
      if (outcome === "refused") await down();
      if (outcome === "deleted") throw Object.assign(new Error("gone"), { code: "SESSION_INVALID" });
      if (outcome === "assigned") box.port.vaultRows.set(user.id, stored);
    };
    if (outcome === "lost") losing(box, "begin");
    let settled = false;
    const request = box.ensure().finally(() => { settled = true; });
    request.catch(() => {});
    await until(() => box.events.includes("sealed") || settled, "MASTER is not sealed");
    for (let i = 0; i < 20; i++) await turn();
    assert.equal(settled, false, `${outcome}: waits for begin`);
    assert.equal(box.inputs("cancel").length, 0, `${outcome}: cannot cancel before begin settles`);
    waiting.resolve();
    if (outcome === "assigned") assert.equal(await request, stored);
    else await assert.rejects(request, { code: "MASTER_DEADLINE_EXCEEDED" });
    assert.equal(box.inputs("cancel").length, ["create", "lost", "refused"].includes(outcome) ? 1 : 0, outcome);
    assert.equal(box.port.attempts.size, 0, outcome);
    assert.equal(box.telegram.sends, 0);
  }
});

test("a caller's own refusal is not shared: each waiter reads the authority and runs its own check", async () => {
  const box = harness();
  const refused = new Error("reservation lost");
  const gate = Promise.withResolvers();
  const checks = [];
  const check = (name, error) => ({ beforeCreate: async () => { checks.push(name); if (error) throw error; } });
  const first = box.ensure({ beforeCreate: async () => { checks.push("first"); await gate.promise; throw refused; } });
  const others = [box.ensure(check("second", refused)), box.ensure(check("third")), box.ensure()];
  await until(() => checks.length, "the first check did not run");
  const reads = () => box.events.filter(name => name === "readVault").length;
  assert.equal(reads(), 4);
  gate.resolve();
  const results = await Promise.allSettled([first, ...others]);
  const vault = box.port.vaultRows.get(user.id);
  assert.deepEqual(results.map(result => result.reason ?? result.value), [refused, refused, vault, vault]);
  assert.deepEqual(checks, ["first", "second", "third"]);
  assert.equal(reads(), 4 + 3 + 2 + 1, "each refusal makes the remaining waiters read again, and so does a shared success");
  assert.deepEqual([box.telegram.sends, box.telegram.maxClients], [1, 1]);
  assert.equal(box.inputs("begin").length, 1);

  // If another process assigned the vault meanwhile, that read is enough.
  const elsewhere = harness();
  const hold = Promise.withResolvers();
  const loser = elsewhere.ensure({ beforeCreate: async () => { await hold.promise; throw refused; } });
  const lost = assert.rejects(loser, error => error === refused);
  const login = elsewhere.ensure(check("not needed", new Error("must not run")));
  await until(() => elsewhere.events.includes("search"), "no search");
  elsewhere.port.vaultRows.set(user.id, stored);
  hold.resolve();
  await lost;
  assert.equal(await login, stored);
  assert.equal(elsewhere.events.filter(name => name === "search").length, 1);
});

// Delivers each read of the authority when the test decides. The query itself already ran.
function holdReads(box) {
  const held = [];
  box.port.after.readVault = () => {
    const delivery = Promise.withResolvers();
    held.push(delivery);
    return delivery.promise;
  };
  return held;
}

test("a request that overlapped a flight shares it, even if its read arrives after the flight ended", async () => {
  const failure = new Error("Telegram failed");
  for (const [when, fails] of [["before", true], ["during", true], ["after", true], ["after", false]]) {
    const box = harness();
    const searching = Promise.withResolvers();
    const entered = Promise.withResolvers();
    box.telegram.searchHold = async () => { entered.resolve(); await searching.promise; if (fails) throw failure; };
    const reads = holdReads(box);
    // `B` reads before A starts its flight, while it searches, or while it searches and gets its answer after the end.
    const first = box.ensure();
    const early = when === "before" ? box.ensure() : null;
    await until(() => reads.length === (early ? 2 : 1), "no reads");
    reads[0].resolve();
    await entered.promise;
    const second = early ?? box.ensure();
    second.catch(() => {});
    first.catch(() => {});
    await until(() => reads.length === 2, "B did not read");
    if (when === "during") {
      reads[1].resolve();
      for (let i = 0; i < 5; i++) await turn();
    }
    searching.resolve();
    const [outcome] = await Promise.allSettled([first]);
    // B's answer is still «no vault», read before the flight ended.
    reads[1].resolve();
    for (let i = 0; i < 20; i++) await turn();
    assert.equal(box.events.filter(name => name === "search").length, 1, `${when}: the overlapping search was repeated`);
    assert.equal(reads.length, fails ? 2 : 3, `${when}: only a shared success is read again`);
    reads[2]?.resolve();
    const [shared] = await Promise.allSettled([second]);
    assert.deepEqual([shared.status, shared.reason ?? shared.value], [outcome.status, outcome.reason ?? outcome.value], when);
    assert.equal(outcome.status, fails ? "rejected" : "fulfilled");
    // A request that starts after the end can try again.
    delete box.port.after.readVault;
    if (fails) {
      box.telegram.searchHold = null;
      assert.equal((await succeeds(box.ensure())).telegram_chat_id, "-1009000000001");
    }
    assert.equal(box.telegram.maxClients, 1);
  }
});

test("an overlapped flight matters neither to other accounts, nor with a vault, nor if it was only refused", async () => {
  const other = { id: "usr_two", username: "two" };
  const box = harness();
  box.telegram.searchHold = async () => { throw new Error("Telegram failed"); };
  const reads = holdReads(box);
  const requests = [box.ensure(), box.ensure({}, other), box.ensure({ vault: stored })];
  requests[1].catch(() => {}); // It is asserted below.
  assert.equal(await requests[2], stored, "it neither reads nor waits");
  assert.equal(reads.length, 2);
  reads[0].resolve();
  await assert.rejects(requests[0], /Telegram failed/);
  box.telegram.searchHold = null;
  reads[1].resolve();
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(reads.length, 2, "the end of another account's flight made it read again");
  assert.equal((await succeeds(requests[1])).title, "two [BG:usr_two]");

  // F1 is refused and F2 fails while B still waits for its first read. B overlapped both, so it shares the last one.
  const chained = harness();
  const refused = new Error("reservation lost");
  const gate = Promise.withResolvers();
  const held = holdReads(chained);
  const first = chained.ensure({ beforeCreate: async () => { await gate.promise; throw refused; } });
  const last = chained.ensure();
  last.catch(() => {});
  await until(() => held.length === 2, "no reads");
  held[0].resolve();
  await until(() => chained.events.includes("search"), "no search");
  gate.resolve();
  await assert.rejects(first, error => error === refused);
  const failure = new Error("Telegram failed");
  chained.telegram.searchHold = async () => { throw failure; };
  const middle = chained.ensure();
  middle.catch(() => {});
  await until(() => held.length === 3, "no third read");
  held[2].resolve();
  await assert.rejects(middle, error => error === failure);
  held[1].resolve();
  await assert.rejects(last, error => error === failure);
  assert.equal(chained.events.filter(name => name === "search").length, 2);

  // If there was only a refusal, there is nothing to share, but B's absence is old: it reads again, and finds a new vault.
  const own = harness();
  const reading = holdReads(own);
  const loser = own.ensure({ beforeCreate: async () => { throw refused; } });
  let checked = 0;
  const winner = own.ensure({ beforeCreate: async () => { checked += 1; } });
  winner.catch(() => {}); // It is asserted below: an early rejection must not stop the test before that.
  const searches = () => own.events.filter(name => name === "search").length;
  await until(() => reading.length === 2, "no reads");
  reading[0].resolve();
  await assert.rejects(loser, error => error === refused);
  own.port.vaultRows.set(user.id, stored);
  reading[1].resolve();
  await until(() => reading.length === 3, "B did not read again after another caller's refusal");
  reading[2].resolve();
  assert.equal(await succeeds(winner), stored);
  assert.deepEqual([searches(), checked, own.telegram.sends], [1, 0, 0]);
});

for (const last of ["assigned", "down", "absent"]) {
  test(`each refusal that ends during a read makes the request read again, and nothing else does: ${last}`, async () => {
    const refused = new Error("reservation lost");
    const box = harness();
    const reads = holdReads(box);
    // Every call to the authority, also the ones that fail before their delivery can be held.
    const queries = () => box.events.filter(name => name === "readVault").length;
    const refuse = async account => {
      const index = reads.length;
      const request = box.ensure({ beforeCreate: async () => { throw refused; } }, account);
      let over = false;
      request.then(() => { over = true; }, () => { over = true; });
      await until(() => reads.length > index, "no read");
      reads[index].resolve();
      await until(() => over, "a refused request did not end");
      await assert.rejects(request, error => error === refused);
    };
    let checked = 0;
    const second = box.ensure({ beforeCreate: async () => { checked += 1; } });
    let ended = false;
    second.then(() => { ended = true; }, () => { ended = true; });
    await until(() => reads.length === 1, "B did not read");
    let pending = reads[0];
    let asked = 0;
    let queried = 0;
    for (const round of [1, 2, 3]) {
      await refuse(user);
      if (round === 3 && last === "assigned") box.port.vaultRows.set(user.id, stored);
      if (round === 3 && last === "down") failing(box, "readVault", 1);
      asked = reads.length;
      queried = queries();
      pending.resolve();
      if (round === 3 && last === "down") break;
      await until(() => reads.length > asked, `${last} ${round}: B did not read again`);
      pending = reads[asked];
    }
    const searches = () => box.events.filter(name => name === "search").length;
    assert.equal(searches(), 3, last);
    // The end of another account's flight is not a reason to read again.
    if (last === "absent") await refuse({ id: "usr_two", username: "two" });
    if (last !== "down") {
      queried = queries();
      pending.resolve();
    }
    // B ends after exactly one more read, which fails, or after none. An extra one stays held, so it must not be awaited.
    const expected = last === "down" ? 1 : 0;
    await until(() => ended || queries() - queried > expected, "B did not end");
    for (let i = 0; i < 20; i++) await turn(); // A late read also counts.
    assert.equal(queries() - queried, expected, "B made an unexpected number of final reads");
    if (last === "down") await assert.rejects(second, UNAVAILABLE);
    else if (last === "assigned") assert.equal(await succeeds(second), stored);
    else assert.equal((await succeeds(second)).telegram_chat_id, "-1009000000001");
    assert.deepEqual([searches(), checked, box.telegram.sends], last === "absent" ? [5, 1, 1] : [3, 0, 0], last);
    assert.equal(box.telegram.maxClients, 1);
  });
}

test("a shared success is never returned without reading the authority again", async () => {
  const moved = { ...stored, telegram_chat_id: "-1007777777777" };
  for (const joined of [true, false]) {
    for (const change of ["rebind", "absent", "down"]) {
      const label = `${joined ? "joined" : "ended"} ${change}`;
      const box = harness();
      const searching = Promise.withResolvers();
      box.telegram.searchHold = () => searching.promise;
      const reads = holdReads(box);
      const first = box.ensure();
      const second = box.ensure();
      second.catch(() => {});
      await until(() => reads.length === 2, "no reads");
      reads[0].resolve();
      await until(() => box.events.includes("search"), "no search");
      if (joined) {
        reads[1].resolve();
        for (let i = 0; i < 10; i++) await turn();
      }
      // Right after A's assignment, before B can react to it or gets its answer, another process changes the vault.
      const changed = () => {
        if (change === "rebind") box.port.vaultRows.set(user.id, moved);
        else if (change === "absent") box.port.vaultRows.delete(user.id);
        else failing(box, "readVault", 1);
      };
      const { readVault } = box.port.before;
      if (joined) box.port.before.readVault = async input => { box.port.before.readVault = readVault; changed(); await box.port.before.readVault(input); };
      searching.resolve();
      assert.equal((await succeeds(first)).telegram_chat_id, "-1009000000001");
      if (!joined) changed();
      reads[1].resolve();
      for (let i = 0; i < 20; i++) await turn();
      reads[2]?.resolve();
      const [result] = await Promise.allSettled([second]);
      if (change === "rebind") assert.equal(result.value, moved, label);
      else if (change === "absent") assert.match(String(result.reason?.message), /could not be assigned to this account/, label);
      else assert.equal(result.reason?.code, UNAVAILABLE.code, label);
      assert.deepEqual([box.telegram.sends, box.events.filter(name => name === "search").length, box.telegram.maxClients], [1, 1, 1], label);
    }
  }
});

test("a request keeps the result it observed, whatever later refusals there are", async () => {
  const failure = new Error("Telegram failed");
  const refused = new Error("reservation lost");
  // The flights that end, in order, while B waits for its first read.
  for (const flights of [["fails", "refused"], ["fails", "refused", "refused"], ["refused", "fails", "refused"], ["fails", "refused", "assigned"]]) {
    const label = flights.join();
    const box = harness();
    const reads = holdReads(box);
    const second = box.ensure({ beforeCreate: async () => assert.fail("B must not create") });
    second.catch(() => {});
    await until(() => reads.length === 1, "B did not read");
    for (const [index, flight] of flights.entries()) {
      box.telegram.searchHold = flight === "fails" ? async () => { throw failure; } : null;
      const request = box.ensure(flight === "refused" ? { beforeCreate: async () => { throw refused; } } : undefined);
      request.catch(() => {});
      await until(() => reads.length === index + 2, "no read");
      reads[index + 1].resolve();
      if (flight === "assigned") await succeeds(request);
      else await assert.rejects(request, error => error === (flight === "fails" ? failure : refused));
    }
    box.telegram.searchHold = null;
    const searches = () => box.events.filter(name => name === "search").length;
    assert.equal(searches(), flights.length);
    reads[0].resolve();
    for (let i = 0; i < 20; i++) await turn();
    for (const read of reads) read.resolve();
    const [result] = await Promise.allSettled([second]);
    assert.equal(searches(), flights.length, `${label}: B repeated the search`);
    if (flights.includes("assigned")) assert.equal(result.value, box.port.vaultRows.get(user.id), label);
    else assert.equal(result.reason, failure, label);
    assert.equal(box.telegram.maxClients, 1);
  }
});

test("a finished request keeps no results", async () => {
  v8.setFlagsFromString("--expose-gc");
  const collect = vm.runInNewContext("gc");
  const box = harness();
  // An unfinished request of another account keeps the lifecycle in use.
  const searching = Promise.withResolvers();
  const reference = await (async () => {
    let error = new Error("Telegram failed");
    const kept = new WeakRef(error);
    box.telegram.searchHold = async () => { throw error; };
    await Promise.allSettled([box.ensure(), box.ensure(), box.ensure()]);
    error = null;
    box.telegram.searchHold = () => searching.promise;
    return kept;
  })();
  const other = box.ensure({}, { id: "usr_two", username: "two" });
  await until(() => box.events.filter(name => name === "search").length === 2, "no search");
  for (let i = 0; i < 20 && reference.deref(); i++) { await turn(); collect(); }
  assert.equal(reference.deref(), undefined, "a finished request is still referenced");
  searching.resolve();
  await succeeds(other);
});

test("any refusal value reaches its caller unchanged, and is not shared", async () => {
  for (const refusal of ["refused", null, undefined, 0, Object.freeze(new Error("frozen"))]) {
    const box = harness();
    const [first, second] = await Promise.allSettled([
      box.ensure({ beforeCreate: async () => { throw refusal; } }), box.ensure({ beforeCreate: async () => {} }),
    ]);
    assert.deepEqual([first.status, first.reason], ["rejected", refusal]);
    assert.deepEqual([second.status, second.value], ["fulfilled", box.port.vaultRows.get(user.id)], String(refusal));
    assert.equal(box.telegram.sends, 1);
    assert.equal(box.inputs("cancel").length, 0);
  }
});

test("confirmed results and PostgreSQL or Telegram failures are shared, and nobody repeats them", async () => {
  const reused = new Error("reused");
  // The same error object can refuse one flight and fail the next one.
  for (const [stage, prepare, matches] of [
    ["success", () => {}, null],
    ["search", box => { box.telegram.searchHold = async () => { throw reused; }; }, error => error === reused],
    ["begin", box => losing(box, "begin"), error => error.code === UNAVAILABLE.code],
    ["full", box => { for (let i = 1; i <= 450; i++) box.port.vaultRows.set(`usr_${i}`, { ...stored, telegram_chat_id: `-100${i}` }); },
      error => /is full/.test(error.message)],
    ["send", box => { box.telegram.send = async () => { throw reused; }; }, error => error === reused],
    ["assign", box => failing(box, "assign", Infinity), error => error.code === UNAVAILABLE.code],
  ]) {
    for (const order of [["oauth", null, "signup"], [null, "oauth", "signup"], ["signup", "oauth", null]]) {
      const box = harness();
      await assert.rejects(box.ensure({ beforeCreate: async () => { throw reused; } }), error => error === reused);
      box.events.length = 0;
      prepare(box);
      const checks = [];
      const results = await Promise.allSettled(order.map(name => box.ensure(
        name ? { beforeCreate: async () => { checks.push(name); } } : undefined,
      )));
      for (const result of results) {
        if (!matches) assert.equal(result.value, box.port.vaultRows.get(user.id));
        else assert.ok(result.reason === results[0].reason && matches(result.reason), `${stage}: ${result.reason}`);
      }
      assert.equal(box.events.filter(name => name === "search").length, 1, stage);
      assert.equal(box.telegram.sends, ["success", "send", "assign"].includes(stage) ? 1 : 0, stage);
      assert.deepEqual(checks, order[0] && stage !== "search" ? [order[0]] : [], stage);
    }
  }
});

test("one MASTER client per user, but users do not wait for each other; nor does a vault that PostgreSQL returns", async () => {
  const box = harness();
  const hold = Promise.withResolvers();
  box.telegram.searchHold = () => hold.promise;
  const waiting = [box.ensure(), box.ensure()];
  await until(() => box.events.includes("search"), "no search");
  const other = box.ensure({}, { id: "usr_two", username: "two" });
  await until(() => box.events.filter(name => name === "search").length === 2, "the second user waits for the first");
  assert.equal(box.telegram.clients, 2);
  // The flight is not an authority: a confirmed vault is returned at once.
  box.port.vaultRows.set(user.id, stored);
  let current;
  box.ensure().then(vault => { current = vault; }, () => {});
  await until(() => current, "the vault that PostgreSQL returns waits for the flight");
  assert.equal(current, stored);
  hold.resolve();
  for (const vault of await Promise.all(waiting)) assert.equal(vault, stored);
  await other;
  assert.equal(box.telegram.sends, 1);
});

test("the limit, the dependencies and the whole authority are validated at startup", () => {
  for (const limit of [NaN, 1.5, 0, "450"]) assert.throws(() => harness({ limit }), /positive safe integer/);
  assert.throws(() => harness({ createPrivateUserStorageGroup: null }), /createPrivateUserStorageGroup must be a function/);
  const { vaults } = createSessionAuthority(createMemorySessionPort());
  // E5: the four operations of the PostgreSQL port are required.
  for (const name of ["read", "begin", "assign", "cancel"]) {
    assert.throws(() => harness({ vaults: { ...vaults, [name]: undefined } }), new RegExp(`vaults.${name} must be a function`));
  }
});

test("E5: the PostgreSQL vault port (read/begin/assign/cancel) creates a vault with its admission", async () => {
  const box = harness();
  await succeeds(box.ensure({ admission: { kind: "account", proof: { sessionHash: "c".repeat(64) } } }));
  assert.deepEqual(box.events, ["readVault", "search", "begin", "send", "assign"]);
});
