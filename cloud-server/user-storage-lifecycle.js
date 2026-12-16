"use strict";

const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
// The operations of the PostgreSQL port (identity-vaults).
const VAULT_OPERATIONS = ["read", "begin", "assign", "cancel"];

// Only these outcomes prove that Telegram created nothing.
const NOTHING_CREATED = new Set(["not_sent", "definitive_rejection"]);

// The window must outlast an orphaned transaction. PostgreSQL ends it, and frees its user lock, after the 5 s of
// idle_in_transaction_session_timeout.
const COMMAND_RETRY = Object.freeze({ windowMs: 10_000, delayMs: 500 });

// Runs `check` until it settles or the signal aborts. Nothing here follows an aborted check, even if it finishes later.
// `check` receives the signal: after each wait, it must not start anything else once the signal aborts.
async function beforeAbort(signal, check) {
  signal.throwIfAborted();
  const aborted = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  await Promise.race([aborted, (async () => check({ signal }))()]);
  signal.throwIfAborted();
}

// `vaults` (PostgreSQL, or JSON in development) is the only authority for the chat of an account. Nothing here is kept as
// one: every call starts with a vault that the authority returned, and ends with one that it confirmed.
function createUserStorageLifecycle({
  validateStoredChatId,
  createPrivateUserStorageGroup,
  masterStorageReady,
  storageGroupLimit,
  vaults,
  now = () => Date.now(),
  retry = COMMAND_RETRY,
  logger = console,
} = {}) {
  // user ID -> { result, refused }. This only avoids a second MASTER client for the user in this process. `refused`
  // means that this flight's own `beforeCreate` failed, so it sent nothing. That only concerns its caller. The
  // rejection can be any value, so it cannot carry this itself.
  const provisioningFlights = new Map();
  // Each request in progress, with the last result to share from a flight that ended meanwhile: `failed` and `error`, or
  // an assigned vault, which is always read again. Another caller's refusal is not one, so it never replaces a result.
  // `stale` means that any flight, even a refused one, ended since the request began its last read.
  const requests = new Set();

  const requiredFunctions = {
    validateStoredChatId,
    createPrivateUserStorageGroup,
    masterStorageReady,
    ...Object.fromEntries(VAULT_OPERATIONS.map(name => [`vaults.${name}`, vaults?.[name]])),
  };
  for (const [name, value] of Object.entries(requiredFunctions)) {
    if (typeof value !== "function") throw new TypeError(`${name} must be a function.`);
  }
  if (!Number.isSafeInteger(storageGroupLimit) || storageGroupLimit <= 0) {
    throw new TypeError("storageGroupLimit must be a positive safe integer.");
  }

  function userKey(user) {
    const id = String(user?.id || "").trim();
    if (!id) throw new Error("BeatGaler user id is required for storage provisioning.");
    return id;
  }

  // This validation is local: no MASTER client or dialogs scan.
  function usable(vault) {
    validateStoredChatId(vault.telegram_chat_id);
    return vault;
  }

  // Repeats an idempotent command, without a client between attempts. Only SESSION_INVALID is final: the authority
  // answers every lock, pool or uncertain COMMIT failure with one code.
  async function persist(command) {
    const end = performance.now() + retry.windowMs;
    for (;;) {
      try {
        return await command();
      } catch (error) {
        if (error?.code === "SESSION_INVALID" || performance.now() + retry.delayMs >= end) throw error;
      }
      await delay(retry.delayMs);
    }
  }

  // Another writer got there first. Any leftover group and its evidence stay for review.
  async function currentVault(userId) {
    const vault = await vaults.read(userId);
    if (!vault) throw new Error("Private storage could not be assigned to this account.");
    return vault;
  }

  // Without this, an attempt that sent nothing would block the account. If it cannot be removed, it stays.
  async function cancelAttempt(input) {
    try {
      await persist(() => vaults.cancel(input));
    } catch {
      logger.warn?.("[storage] an unused vault creation attempt could not be cancelled and needs review.");
    }
  }

  function refusalFor(status) {
    if (status === "full") {
      return `Master Telegram storage account is full (${storageGroupLimit} user groups). Add master account #2 before registering more users.`;
    }
    if (status === "closed") return "New private storage cannot be created at the moment.";
    if (status === "pending") {
      logger.warn?.("[storage] a vault creation attempt is still unresolved: its group was not found.");
      return "A previous creation of this private storage has not been confirmed yet.";
    }
    return "Private storage creation was not authorized.";
  }

  // `beforeCreate` is the caller's own check. It runs after an empty search, right before `begin`.
  // `admission` (E5 §4.3) is the closed proof of the actor that identity-vaults.begin requires; the caller supplies it.
  async function provision(user, userId, flight, beforeCreate, admission) {
    if (!masterStorageReady()) {
      throw new Error("Master Telegram storage account is not configured. Run: node setup-master-account.js");
    }
    // A new ID for the only `begin` of this flight. `begun` is null until it is called, and "unknown" until it answers.
    const attempt = { userId, attemptId: randomUUID() };
    let begun = null;
    let authorized = false;
    let callback;

    async function authorize(signal) {
      if (beforeCreate) {
        try {
          await beforeAbort(signal, beforeCreate);
        } catch (error) {
          flight.refused = true;
          throw error;
        }
      }
      signal.throwIfAborted();
      begun = "unknown";
      try {
        ({ status: begun } = await vaults.begin({ ...attempt, limit: storageGroupLimit, admission }));
      } catch (error) {
        if (error?.code === "SESSION_INVALID") begun = "deleted";
        throw error;
      }
      signal.throwIfAborted();
      if (begun !== "create") throw new Error(refusalFor(begun));
      authorized = true;
    }

    let group;
    try {
      group = await createPrivateUserStorageGroup({
        username: user.username,
        accountId: userId,
        beforeSend: ({ signal }) => {
          callback = authorize(signal);
          return callback;
        },
      });
    } catch (error) {
      // MASTER is sealed, so nothing else can be sent. After a deadline, `begin` may still be running and commit later:
      // wait for it before deciding. Its own deadline bounds this wait, and an aborted `beforeCreate` is abandoned.
      await callback?.catch(() => {});
      if (begun === "assigned") return currentVault(userId);
      const nothingCreated = !authorized || NOTHING_CREATED.has(error?.creationOutcome);
      if (nothingCreated && (begun === "create" || begun === "unknown")) await cancelAttempt(attempt);
      throw error;
    }

    // MASTER only asks for authorization after an empty search. So if it was given, this group comes from that send. A
    // group found by the search can belong to an older attempt, and never carries this one.
    const input = {
      userId, chatId: String(group.botApiChatId), title: group.title, createdAt: now(),
      ...(authorized && { attemptId: attempt.attemptId }),
    };
    const { status, vault } = await persist(() => vaults.assign(input));
    if (status === "assigned") return vault;
    logger.warn?.("[storage] a vault assignment conflicted: the confirmed vault was kept.");
    return currentVault(userId);
  }

  function startFlight(user, userId, beforeCreate, admission) {
    const flight = { refused: false };
    provisioningFlights.set(userId, flight);
    const end = outcome => {
      provisioningFlights.delete(userId);
      for (const request of requests) {
        if (request.userId !== userId) continue;
        request.stale = true;
        if (!flight.refused) request.outcome = outcome;
      }
    };
    flight.result = Promise.resolve()
      .then(() => provision(user, userId, flight, beforeCreate, admission))
      .then(usable)
      .then(vault => { end({ failed: false }); return vault; }, error => { end({ failed: true, error }); throw error; });
    return flight;
  }

  // Returns the vault that the authority confirmed. `vault` is the one that it returned for this same request, if any.
  // Requests that overlap a flight never repeat it, even if it ends while one of them is still reading the authority.
  // Only its owner returns its vault. The others read the authority again, because the vault may have changed since.
  async function ensureAssigned(user, { vault = null, beforeCreate, admission } = {}) {
    const userId = userKey(user);
    if (vault) return usable(vault);
    const request = { userId, outcome: null, stale: false };
    requests.add(request);
    try {
      for (;;) {
        request.stale = false;
        const current = await vaults.read(userId);
        if (current) return usable(current);
        if (request.outcome?.failed) throw request.outcome.error;
        if (request.outcome) return usable(await currentVault(userId));
        // This absence can be older than a vault assigned since. Each extra read needs the end of another flight.
        if (request.stale) continue;
        const joined = provisioningFlights.get(userId);
        const flight = joined ?? startFlight(user, userId, beforeCreate, admission);
        try {
          const vault = await flight.result;
          if (!joined) return vault;
        } catch (error) {
          // Callers share every result, except another caller's own refusal. That flight sent nothing, so each of them
          // reads the authority again, and one starts the next flight with its own check. Each turn needs another
          // request whose own check failed and which has therefore ended.
          if (!joined || !flight.refused) throw error;
          continue;
        }
        return usable(await currentVault(userId));
      }
    } finally {
      requests.delete(request);
    }
  }

  return {
    ensureAssigned,
  };
}

module.exports = {
  createUserStorageLifecycle,
};
