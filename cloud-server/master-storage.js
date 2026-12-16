const { telegramEnv } = require('./runtime-env');
const fs = require("fs");
const path = require("path");
const { createMasterTransport, withMasterDeadline } = require("./master-storage-transport");

// MASTER session for the operator tools (operator/drawers-cli.js). Since Ola 2 no account gets a private group: a library
// keeps its files in shared drawers, so the Cloud never asks MASTER for anything while it serves requests.
const SESSION_FILE = path.join(__dirname, "master-session.txt");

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
};
