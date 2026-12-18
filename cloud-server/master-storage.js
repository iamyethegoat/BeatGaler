const { telegramEnv } = require('./runtime-env');
const fs = require("fs");
const path = require("path");
const { createMasterTransport, withMasterDeadline } = require("./master-storage-transport");

// MASTER session for the drawer membership monitor and the operator tools (operator/drawers-cli.js, operator/move-to-drawers.js). Since
// Ola 2 no account gets a private group: a library keeps its files in shared drawers, so the Cloud never asks MASTER for anything while it
// serves requests.
const SESSION_FILE = path.join(__dirname, "master-session.txt");
// One MASTER session at a time across processes (a duplicated auth key is revoked by Telegram): a PostgreSQL session-level advisory lock.
const MASTER_LOCK_KEY = 0x42474d53;

function readSession() {
  const envSession = String(telegramEnv.beatGalerMasterSession() || "").trim();
  if (envSession) return envSession;
  if (!fs.existsSync(SESSION_FILE)) return "";
  return fs.readFileSync(SESSION_FILE, "utf8").trim();
}

function makeMasterClient(bounded = false) {
  let TelegramClient, StringSession, Api, extensions, RPCError;
  try {
    ({ TelegramClient, Api, extensions } = require("telegram"));
    ({ StringSession } = require("telegram/sessions"));
    ({ RPCError } = require("telegram/errors"));
  } catch {
    throw new Error('Missing GramJS. Run "cd cloud-server" then "npm install".');
  }

  const apiId = Number(telegramEnv.apiId());
  const apiHash = String(telegramEnv.apiHash() || "");
  const session = readSession();
  if (!Number.isFinite(apiId) || !apiHash || !session) {
    throw new Error("Master Telegram account is not configured. Run node setup-master-account.js.");
  }

  const transport = bounded ? createMasterTransport(extensions.PromisedNetSockets) : null;
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, transport ? {
    connectionRetries: 1,
    retryDelay: 0,
    requestRetries: 1,
    floodSleepThreshold: -1, // GramJS compares the wait inclusively.
    autoReconnect: false,
    networkSocket: transport.networkSocket,
    useWSS: false,
  } : {
    connectionRetries: 5,
    autoReconnect: true,
    useWSS: false,
  });
  try { client.setLogLevel?.("none"); } catch (_) {}
  return { client, Api, transport, RPCError };
}

async function connectBoundedMasterClient({ client, Api, RPCError }) {
  if (await client.connect() === false) {
    throw new Error("Could not connect to Telegram MASTER.");
  }
  // checkAuthorization() masks every failure of this RPC as an unauthorized session.
  try {
    await client.invoke(new Api.updates.GetState());
  } catch (error) {
    if (error instanceof RPCError && (error.code === 401 ||
        (error.code === 406 && error.errorMessage === "AUTH_KEY_DUPLICATED"))) {
      throw new Error("Saved master Telegram session is no longer authorized.");
    }
    throw error;
  }
}

// Takes the MASTER lock on a connection of its own, before connecting to Telegram, and returns `release()` (idempotent) for when the
// session closes. The connection holds no transaction while the session waits on Telegram. Busy: MASTER_BUSY at once, never a wait.
async function acquireMasterLock(pool) {
  const client = await pool.connect();
  let held;
  try {
    held = (await client.query("SELECT pg_try_advisory_lock($1) AS held", [MASTER_LOCK_KEY])).rows[0].held === true;
  } catch (error) {
    client.release(error);
    throw error;
  }
  if (!held) {
    client.release();
    throw Object.assign(new Error("Another MASTER session is running (the drawer monitor of the Cloud or an operator tool). Try again in a few minutes."),
      { code: "MASTER_BUSY", stop: "STOP-ENV", detail: {} });
  }
  let released = null;
  // A failed unlock destroys the connection, which frees the lock too.
  return () => (released ??= client.query("SELECT pg_advisory_unlock($1)", [MASTER_LOCK_KEY]).then(() => client.release(), (error) => client.release(error)));
}

async function closeMasterClient({ transport, client }, timeouts, failed, result) {
  try {
    await withMasterDeadline("close", timeouts, () => transport.close(client));
  } catch (error) {
    if (!failed && !result) throw error;
    console.warn("[storage] Telegram MASTER close failed.");
  }
}

module.exports = {
  // Bounded MASTER client for operator tools: one connection, no reconnect, no flood auto-sleep.
  makeMasterClient,
  connectBoundedMasterClient,
  closeMasterClient,
  acquireMasterLock,
  MASTER_LOCK_KEY,
};
