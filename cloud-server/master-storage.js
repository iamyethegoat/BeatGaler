const { telegramEnv } = require('./runtime-env');
const fs = require("fs");
const path = require("path");
const { MASTER_TIMEOUTS, createMasterTransport, withMasterDeadline } = require("./master-storage-transport");

const SESSION_FILE = path.join(__dirname, "master-session.txt");
const STORAGE_TITLE_LIMIT = 120;
const DIALOG_LIMIT = 1000;

function readSession() {
  const envSession = String(telegramEnv.beatGalerMasterSession() || "").trim();
  if (envSession) return envSession;
  if (!fs.existsSync(SESSION_FILE)) return "";
  return fs.readFileSync(SESSION_FILE, "utf8").trim();
}

function masterStorageReady() {
  return Boolean(
    readSession() &&
    telegramEnv.apiId() &&
    telegramEnv.apiHash()
  );
}

function channelIdToBotApiChatId(channelId) {
  const raw = BigInt(String(channelId));
  const asText = `-100${raw.toString()}`;
  const asNumber = Number(asText);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error(`Telegram chat id ${asText} is outside JavaScript safe integer range.`);
  }
  return asNumber;
}

function storageAccountMarker(accountId) {
  const id = String(accountId || "").trim();
  if (!/^[a-z0-9_-]{3,128}$/i.test(id)) {
    throw new Error("Stable BeatGaler account id is required for recoverable storage provisioning.");
  }
  return `[BG:${id}]`;
}

function storageGroupTitle(username, accountId) {
  const marker = storageAccountMarker(accountId);
  let base = String(username || "user").trim().replace(/\s+/g, " ") || "user";
  const available = Math.max(1, STORAGE_TITLE_LIMIT - marker.length - 1);
  base = base.slice(0, available).trim() || "user";
  return `${base} ${marker}`;
}

function storageGroupMatchesAccount(entity, accountId) {
  const title = String(entity?.title || "").trim();
  return title.endsWith(storageAccountMarker(accountId));
}

function storageGroupResult(entity) {
  if (!entity?.id) throw new Error("Telegram storage channel entity is missing an id.");
  return {
    title: String(entity.title || ""),
    channelId: String(entity.id),
    botApiChatId: channelIdToBotApiChatId(entity.id),
  };
}

// This search only finds a group. An empty result never authorizes creating one: only the caller's `beforeSend` does.
async function findStorageChannelByAccountId(client, accountId) {
  const marker = storageAccountMarker(accountId);
  const { dialogs, total } = await readStorageDialogs(client);
  const matches = dialogs
    .map(item => item?.entity)
    .filter(entity => String(entity?.title || "").trim().endsWith(marker));
  if (matches.length > 1) {
    const error = new Error(`Multiple Telegram storage groups exist for BeatGaler account ${accountId}.`);
    error.code = "DUPLICATE_STORAGE_GROUPS";
    throw error;
  }
  const channel = matches[0];
  if (channel && !isStorageChannel(channel)) {
    const error = new Error("Telegram storage reconciliation found an ambiguous group.");
    error.code = "STORAGE_RECONCILIATION_AMBIGUOUS";
    throw error;
  }
  if (dialogs.length >= DIALOG_LIMIT) throw incompleteStorageDialogsError();
  // The total proves neither that a dialog is missing nor that all of them are here.
  if (total !== undefined && total !== dialogs.length) console.warn("[storage] Telegram dialog count does not match the dialogs received.");
  return channel || null;
}

function isStorageChannel(entity) {
  return Boolean(entity?.id) && entity.className === "Channel" &&
    entity.megagroup === true && entity.forum === true && entity.creator === true;
}

// Telegram sends every chat that the updates mention, in any order. Only a response that identifies a single channel, with
// the same conditions as an adopted one, is evidence of this creation. The creation message must agree if it is there.
function createdStorageChannel(response, accountId) {
  const channels = (response?.chats || []).filter(chat => /^Channel/.test(chat?.className));
  const [channel] = channels;
  const createdIds = (response?.updates || [])
    .filter(update => update?.message?.action?.className === "MessageActionChannelCreate")
    .map(update => String(update.message.peerId?.channelId));
  if (channels.length !== 1 || !isStorageChannel(channel) || !storageGroupMatchesAccount(channel, accountId) ||
      createdIds.some(id => id !== String(channel.id))) {
    throw new Error("Telegram did not identify the created group.");
  }
  return channel;
}

async function readStorageDialogs(client) {
  const iterator = client.iterDialogs({ limit: DIALOG_LIMIT });
  const dialogs = [];
  let total;
  // GramJS can skip entries, and its last page may overwrite the total.
  const observe = () => {
    if (Number.isSafeInteger(iterator.total)) total = Math.max(total ?? 0, iterator.total);
  };
  for await (const dialog of iterator) {
    observe();
    dialogs.push(dialog);
  }
  observe();
  return { dialogs, total };
}

function storageDialogScanIsComplete(count, scanCount, length) {
  return count === length && Number.isSafeInteger(scanCount) &&
    scanCount >= 0 && scanCount <= length && length < DIALOG_LIMIT;
}

function requireCompleteStorageDialogs(complete) {
  if (!complete) throw incompleteStorageDialogsError();
}

function incompleteStorageDialogsError(cause) {
  return Object.assign(new Error("Telegram storage reconciliation did not inspect every dialog.", { cause }), {
    code: "STORAGE_RECONCILIATION_INCOMPLETE",
  });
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

async function openMasterClient() {
  const { client, Api } = makeMasterClient();
  await client.connect();
  if (!(await client.checkAuthorization())) {
    await client.disconnect();
    throw new Error("Saved master Telegram session is no longer authorized.");
  }
  return { client, Api };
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

// Returns the group that already exists, or creates one. `beforeSend({ signal })` runs after an empty search, right before
// the only CreateChannel, and authorizes it by resolving. It can still be running when this function rejects, but nothing
// is sent after that: the connection is sealed first. `creationOutcome` classifies every rejection except its own.
async function createPrivateUserStorageGroup({ username, accountId, beforeSend, timeouts: overrides }) {
  if (typeof beforeSend !== "function") throw new TypeError("beforeSend must be a function.");
  const timeouts = { ...MASTER_TIMEOUTS, ...overrides };
  let master, failed, callbackFailure, result;
  let creationOutcome = "not_sent";
  let writesBeforeCreate;
  try {
    master = makeMasterClient(true);
    const { client, Api, transport, RPCError } = master;
    try {
      await withMasterDeadline("connect", timeouts, () => connectBoundedMasterClient(master));
      const existing = await withMasterDeadline(
        "search", timeouts, () => findStorageChannelByAccountId(client, accountId),
      );
      if (existing) {
        result = storageGroupResult(existing);
        return result;
      }

      const title = storageGroupTitle(username, accountId);
      const request = new Api.channels.CreateChannel({
        title,
        about: `Private BeatGaler storage. Managed automatically. ${storageAccountMarker(accountId)}`,
        megagroup: true,
        forum: true,
      });
      await withMasterDeadline("callback", timeouts, async signal => {
        try {
          await beforeSend({ signal });
        } catch (error) {
          if (!signal.aborted) callbackFailure = { error };
          throw error;
        }
      });

      creationOutcome = "uncertain";
      let created;
      try {
        created = await withMasterDeadline("create", timeouts, () => {
          writesBeforeCreate = transport.writeCount();
          return client.invoke(request);
        });
      } catch (error) {
        // GramJS includes the RPC name in the error message. A DC switch can
        // also surface an RPC error from its GetConfig lookup.
        if (error instanceof RPCError && error.message.endsWith(" (caused by channels.CreateChannel)") &&
            ([400, 403, 420].includes(error.code) ||
              (error.code === 406 && error.errorMessage === "USER_RESTRICTED"))) {
          creationOutcome = "definitive_rejection";
        }
        throw error;
      }
      const channel = createdStorageChannel(created, accountId);
      result = { ...storageGroupResult(channel), title };

      try {
        await withMasterDeadline("topic", timeouts, () => client.invoke(new Api.channels.EditForumTopic({
          channel,
          topicId: 1,
          title: "#general",
        })));
      } catch (error) {
        const message = String(error?.errorMessage || error?.message || error);
        if (!/TOPIC_NOT_MODIFIED/i.test(message)) {
          console.warn("[storage] storage group created but #general rename failed.");
        }
        if (error?.code === "MASTER_DEADLINE_EXCEEDED") return result;
      }

      try {
        await withMasterDeadline("topic", timeouts, () => client.invoke(new Api.channels.UpdatePinnedForumTopic({
          channel,
          topicId: 1,
          pinned: true,
        })));
      } catch {
        console.warn("[storage] storage group created but #general pin failed.");
      }

      // Keep the manager/service bot outside user vaults.
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await closeMasterClient(master, timeouts, failed, result);
    }
  } catch (error) {
    if (callbackFailure && Object.is(error, callbackFailure.error)) throw error;
    if (creationOutcome === "uncertain" && master.transport.sealedWithoutWritesSince(writesBeforeCreate)) {
      creationOutcome = "not_sent";
    }
    const classified = error instanceof Error && Object.isExtensible(error)
      ? error : new Error(error instanceof Error ? error.message : String(error));
    Object.defineProperty(classified, "creationOutcome", { value: creationOutcome, configurable: true });
    throw classified;
  }
}

function storageChannelId(botApiChatId) {
  const text = String(botApiChatId || "").trim();
  if (!/^-100\d+$/.test(text)) throw new Error("Invalid stored Telegram storage chat id.");
  return text.slice(4);
}

function missingStorageGroupError() {
  return new Error("The private storage group could not be found by MASTER.");
}

async function verifyPrivateUserStorageGroup({ botApiChatId, timeouts: overrides }) {
  const timeouts = { ...MASTER_TIMEOUTS, ...overrides };
  const master = makeMasterClient(true);
  let failed, result;
  try {
    await withMasterDeadline("connect", timeouts, () => connectBoundedMasterClient(master));
    const channelId = storageChannelId(botApiChatId);
    const channelType = await withMasterDeadline("search", timeouts, async () => {
      try {
        const dialogs = master.client.iterDialogs({ limit: DIALOG_LIMIT });
        let length = 0;
        let scanCount = 0;
        for await (const item of dialogs) {
          const entity = item?.entity;
          if ((entity?.className === "Channel" || entity?.className === "ChannelForbidden") &&
              String(entity.id) === channelId) return entity.className;
          scanCount = Math.max(scanCount, dialogs.total);
          length += 1;
        }
        const { total } = await master.client.getDialogs({ limit: -1 });
        requireCompleteStorageDialogs(storageDialogScanIsComplete(total, Math.max(scanCount, dialogs.total), length));
        return null;
      } catch (error) {
        // Recovery's missing-vault matcher also recognizes unscoped RPC text.
        if (error?.code === "STORAGE_RECONCILIATION_INCOMPLETE") throw error;
        throw incompleteStorageDialogsError(error);
      }
    });
    if (!channelType) throw missingStorageGroupError();
    if (channelType === "ChannelForbidden") {
      throw Object.assign(new Error("Telegram MASTER cannot verify the storage channel."), {
        code: "STORAGE_RECONCILIATION_UNAVAILABLE",
      });
    }
    result = true;
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await closeMasterClient(master, timeouts, failed, result);
  }
}

async function ensurePrivateUserStorageBotAbsent({ botApiChatId, botUsername }) {
  const username = String(botUsername || "").replace(/^@/, "").trim();
  if (!username) return false;
  const { client, Api } = await openMasterClient();
  try {
    const channelId = storageChannelId(botApiChatId);
    const dialogs = await client.getDialogs({ limit: DIALOG_LIMIT });
    const channel = dialogs.find(item => String(item?.entity?.id || "") === channelId)?.entity;
    if (!channel) throw missingStorageGroupError();
    const botPeer = await client.getInputEntity(username);
    try {
      await client.invoke(new Api.channels.EditBanned({
        channel,
        participant: botPeer,
        bannedRights: new Api.ChatBannedRights({
          untilDate: 0,
          viewMessages: true,
          sendMessages: true,
          sendMedia: true,
          sendStickers: true,
          sendGifs: true,
          sendGames: true,
          sendInline: true,
          embedLinks: true,
          sendPolls: true,
          changeInfo: true,
          inviteUsers: true,
          pinMessages: true,
          manageTopics: true,
          sendPhotos: true,
          sendVideos: true,
          sendRoundvideos: true,
          sendAudios: true,
          sendVoices: true,
          sendDocs: true,
          sendPlain: true,
        }),
      }));
    } catch (error) {
      const message = String(error?.errorMessage || error?.message || error);
      if (!/USER_NOT_PARTICIPANT|PARTICIPANT_ID_INVALID|USER_ID_INVALID/i.test(message)) throw error;
    }

    // Clear the ban after removal so this bot is not retained as a banned
    // participant. It still remains completely outside the vault.
    try {
      await client.invoke(new Api.channels.EditBanned({
        channel,
        participant: botPeer,
        bannedRights: new Api.ChatBannedRights({ untilDate: 0 }),
      }));
    } catch (_) {}
    return true;
  } finally {
    await client.disconnect();
  }
}

module.exports = {
  STORAGE_TITLE_LIMIT,
  storageAccountMarker,
  storageGroupTitle,
  storageGroupMatchesAccount,
  storageGroupResult,
  findStorageChannelByAccountId,
  createPrivateUserStorageGroup,
  ensurePrivateUserStorageBotAbsent,
  verifyPrivateUserStorageGroup,
  masterStorageReady,
  // Bounded MASTER client for operator tools (scripts/bot-pool-probe.cjs): one connection, no reconnect, no flood auto-sleep.
  makeMasterClient,
  connectBoundedMasterClient,
  closeMasterClient,
  readStorageDialogs,
};
