import { InputMedia, Long, MemoryStorage, MtPeerNotFoundError, SessionConnection, TelegramClient, WebCryptoProvider, type FileDownloadLocation } from "@mtcute/web";
import mtcuteWasmUrl from "@mtcute/wasm/mtcute.wasm?url";
import { installMtcutePingSocketRecovery } from "./mtcutePingSocketRecovery";
import { playTrace, playTraceSpan } from "../playback/playTrace";
import type { WebVaultPeerRef } from "./webVaultPeerCache";
import { DirectSendError, runDirectSend, type DirectSendDeps, type ResumableUploadState } from "../library/catalog/catalogDirectCore";
import { Sha256 } from "../library/catalog/catalogSha256";
import { sha256Digest } from "../library/catalog/catalogDigest";
import { prepareWebTempAuth, type PreparedWebTempAuth, type TempAuthBinding, type TempAuthLongJson, type TempAuthSessionState } from "./webTempAuth";
import {
  createWakeup,
  type WebTransportCatalogReadInput,
  type WebTransportCatalogReadResult,
  type WebTransportTempAuthBound,
  type WebTransportTempAuthPrepared,
  type WebTransportCatalogSendResult,
  WEB_CATALOG_READ_MAX_BYTES,
  WEB_DIRECT_MAX_FILE_BYTES,
  type WebTransportErrorCode,
  type WebTransportWorkerCommand,
  type WebTransportWorkerResponse,
} from "./webTransportWorkerProtocol";

playTrace("WORKER_MODULE_READY");

type WorkerScope = {
  onmessage: ((event: MessageEvent<WebTransportWorkerCommand>) => void) | null;
  postMessage(message: WebTransportWorkerResponse, transfer?: Transferable[]): void;
};
type InitializeCommand = Extract<WebTransportWorkerCommand, { op: "initialize" }>;
type BoundTempSession = {
  initConnectionCalled: boolean;
  _sessionId?: any;
  _seqNo?: number;
  _lastMessageId?: any;
  _timeOffset?: number;
  _salts?: { currentSalt?: any };
  queuedAcks?: any[];
  recentOutgoingMsgIds?: { add(value: any): unknown };
  recentIncomingMsgIds?: { add(value: any): unknown };
  lastSessionCreatedUid?: any;
};
type BoundTempConnection = {
  params?: { isMainConnection?: boolean; isMainDcConnection?: boolean; dc?: { id?: number }; crypto?: unknown };
  _session?: BoundTempSession;
  _salts?: { currentSalt?: any };
};
type BoundTempPool = { _connections?: BoundTempConnection[] };
type BoundTempDcManager = { main?: BoundTempPool };
type BoundTempNetwork = { _dcConnections?: Map<number, BoundTempDcManager> };

class WorkerTransportError extends Error {
  constructor(readonly code: WebTransportErrorCode, message: string) {
    super(message);
    this.name = "WorkerTransportError";
  }
}

/**
 * "foreground": lecturas de audio del catálogo; pueden usar todos los carriles y pasan delante. "background": portadas y prefijos; nunca
 * ocupan más de `carriles − AUDIO_RESERVED_DATA_LANES` a la vez.
 */
type DataLanePriority = "foreground" | "background";
/** `granted`: el carril ya se contó al despertar (entrega directa); false = se despierta sin carril (sesión cerrada). */
type DataLaneWaiter = { resolve(granted: boolean): void; priority: DataLanePriority };

const scope = globalThis as unknown as WorkerScope;
let client: TelegramClient | null = null;
let chatId = 0;
let expectedBotId = "";
let vaultVerified = false;
let vaultPeerHint: WebVaultPeerRef | null = null;
let transportStorage: MemoryStorage | null = null;
let transportStorageBotId = "";
let activePrimaryDcId = 0;
// Cambia al cerrar la sesión: invalida lo que estaba en curso (carriles, resolución de medios). Una renovación sin cortes la conserva.
let sessionGeneration = 0;
// Recuperación del socket por ping del cliente vigente (la del cliente que se prepara al lado vive en su StagedClient).
let activePingRecovery: (() => void) | null = null;

// ---- Renovación sin cortes de la clave temporal ----
// El cliente nuevo se conecta y se verifica (getMe + vault) mientras el vigente sigue sirviendo; al verificarse se intercambian sin tocar
// lecturas, cachés ni carriles. El anterior se destruye pasado un margen. Si el vínculo de la clave nueva invalida al anterior en el
// proveedor, las lecturas en curso esperan a la sustitución (acotado) y siguen en el cliente nuevo desde donde iban.
type StagedClient = {
  client: TelegramClient;
  primaryDcId: number;
  pingRecovery: (() => void) | null;
  identityOk: boolean;
  readyOk: boolean;
};
let stagedClient: StagedClient | null = null;
const retiringClients = new Set<TelegramClient>();
const RETIRED_CLIENT_GRACE_MS = 20_000;
// Desde el vínculo de una clave nueva hasta que su cliente toma el relevo. Acotado: nadie espera más que esto (cada espera vence con la ventana).
const REPLACEMENT_WINDOW_MS = 30_000;
let replacementPendingUntil = 0;
const replacementDone = createWakeup();
// Envíos (efecto: crean un mensaje) en curso. El vínculo de una clave nueva espera a que terminen: nunca corta un envío a medias (C7.8).
let effectsInFlight = 0;
const effectsDrained = createWakeup();

function replacementPending(): boolean {
  return replacementPendingUntil > Date.now();
}

function beginReplacement(): void {
  replacementPendingUntil = Date.now() + REPLACEMENT_WINDOW_MS;
}

function endReplacement(): void {
  replacementPendingUntil = 0;
  replacementDone.wakeAll();
}

/** Espera (acotada) a que termine una sustitución de cliente en curso; sin sustitución, vuelve en el acto. */
function waitForReplacement(maxMs = REPLACEMENT_WINDOW_MS): Promise<void> {
  return replacementPending() ? replacementDone.wait(Math.min(maxMs, replacementPendingUntil - Date.now())) : Promise.resolve();
}

async function runEffect<T>(operation: () => Promise<T>): Promise<T> {
  await waitForReplacement();
  effectsInFlight += 1;
  try {
    return await operation();
  } finally {
    if (--effectsInFlight === 0) effectsDrained.wakeAll();
  }
}

/**
 * Tras un fallo de lectura en `previous`: si hay (o acaba de haber) una sustitución de cliente, espera a que termine y devuelve el cliente
 * vigente verificado para seguir la lectura. null = no hubo sustitución (fallo real) o no llegó a tiempo.
 */
async function clientAfterReplacement(previous: TelegramClient, maxMs: number): Promise<TelegramClient | null> {
  if (client === previous && !replacementPending() && !stagedClient) return null;
  await waitForReplacement(maxMs);
  return client && client !== previous && vaultVerified ? client : null;
}

/** Cliente que se verifica: durante una renovación sin cortes, el nuevo (el vigente ya lo estaba); si no, el vigente. */
function verificationTarget(): { staged: StagedClient | null; active: TelegramClient } {
  const staged = stagedClient;
  return { staged, active: staged ? staged.client : requireConnected() };
}

/** Una verificación fallida del cliente nuevo abandona el relevo: nadie lo espera más (sigue el vigente; la página decide si reabre). */
function abandonStaged(staged: StagedClient | null): void {
  if (staged && stagedClient === staged) endReplacement();
}

/** El cliente nuevo toma el relevo cuando su identidad y el vault están verificados. Lecturas, cachés y carriles siguen intactos. */
function promoteStagedClient(staged: StagedClient): void {
  if (stagedClient !== staged || !staged.identityOk || !staged.readyOk) return;
  stagedClient = null;
  const previous = client;
  activePingRecovery?.();
  activePingRecovery = staged.pingRecovery;
  client = staged.client;
  activePrimaryDcId = staged.primaryDcId;
  vaultVerified = true;
  endReplacement();
  if (previous && previous !== client) {
    retiringClients.add(previous);
    setTimeout(() => { if (retiringClients.delete(previous)) void previous.destroy().catch(() => {}); }, RETIRED_CLIENT_GRACE_MS);
  }
}

// ---- Handshake de la clave temporal (fuera del hilo de la página) ----
const PREPARED_TEMP_AUTH_TTL_MS = 180_000;
const preparedTempAuth = new Map<string, { auth: PreparedWebTempAuth; timer: ReturnType<typeof setTimeout> }>();
const releasedTempAuthHandles = new Set<string>();

function releaseTempAuth(handle: string): boolean {
  const entry = preparedTempAuth.get(handle);
  if (!entry) return false;
  preparedTempAuth.delete(handle);
  clearTimeout(entry.timer);
  void entry.auth.destroy().catch(() => {});
  return true;
}

async function tempAuthPrepare(handle: string, dcId: number): Promise<WebTransportTempAuthPrepared> {
  const id = Number(dcId);
  if (!Number.isInteger(id) || id < 1 || id > 5) throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud returned an unsupported storage location.");
  const auth = await prepareWebTempAuth(id);
  if (releasedTempAuthHandles.delete(handle)) {
    // Se liberó mientras se preparaba: la clave no llega a usarse.
    await auth.destroy().catch(() => {});
    throw new WorkerTransportError("CANCELLED", "Galer Cloud temporary authorization was released.");
  }
  preparedTempAuth.set(handle, { auth, timer: setTimeout(() => releaseTempAuth(handle), PREPARED_TEMP_AUTH_TTL_MS) });
  return { handle, dcId: auth.dcId, metadata: auth.metadata };
}

async function tempAuthBind(handle: string, binding: TempAuthBinding): Promise<WebTransportTempAuthBound> {
  const entry = preparedTempAuth.get(handle);
  if (!entry) throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud temporary authorization is no longer available.");
  // Con un cliente activo esto es una renovación: desde aquí hasta el relevo, ningún envío empieza en el cliente que puede quedar inválido,
  // y el vínculo espera (acotado) a los envíos que ya estaban en curso.
  const replacing = Boolean(client);
  if (replacing) {
    beginReplacement();
    if (effectsInFlight > 0) await effectsDrained.wait(REPLACEMENT_WINDOW_MS);
  }
  try {
    const bound = await entry.auth.bind(binding);
    return { authKey: bound.authKey, primaryDcs: bound.primaryDcs, sessionState: bound.sessionState };
  } catch (error) {
    if (replacing) endReplacement();
    throw error;
  }
}

function tempAuthRelease(handle: string): { released: boolean } {
  if (releaseTempAuth(handle)) return { released: true };
  // Aún preparándose (o ya liberada): se marca para destruirla al terminar el handshake.
  releasedTempAuthHandles.add(handle);
  if (releasedTempAuthHandles.size > 32) releasedTempAuthHandles.delete(releasedTempAuthHandles.values().next().value as string);
  return { released: false };
}

// ---- SHA-256 de las lecturas del catálogo, calculado en el Worker según llegan los bytes ----
type ReadHashSession = { hasher: Sha256; next: number; messageId: number };
const readHashSessions = new Map<string, ReadHashSession>();
const MAX_READ_HASH_SESSIONS = 16;
// Lecturas del catálogo en curso (cancelables con la orden `cancel`).
const activeReads = new Map<string, AbortController>();

// ---- Carriles de datos: lecturas simultáneas del vault ----
const DATA_LANES = 7;
// Carriles ocupados por lecturas "background": nunca más de `carriles − AUDIO_RESERVED_DATA_LANES`; el resto queda para el audio.
const AUDIO_RESERVED_DATA_LANES = 2;
let activeDataLanes = 0;
let activeBackgroundLanes = 0;
const foregroundLaneWaiters: DataLaneWaiter[] = [];
const backgroundLaneWaiters: DataLaneWaiter[] = [];

function dataLaneAvailable(priority: DataLanePriority): boolean {
  return activeDataLanes < DATA_LANES &&
    (priority !== "background" || activeBackgroundLanes < Math.max(1, DATA_LANES - AUDIO_RESERVED_DATA_LANES));
}

function takeDataLane(priority: DataLanePriority): void {
  activeDataLanes += 1;
  if (priority === "background") activeBackgroundLanes += 1;
}

// Despierta al primer waiter que cabe (primero el primer plano), contándole ya el carril: nadie se cuela entre el aviso y su reanudación.
function wakeNextDataLane(): void {
  for (const queue of [foregroundLaneWaiters, backgroundLaneWaiters]) {
    const index = queue.findIndex(waiter => dataLaneAvailable(waiter.priority));
    if (index < 0) continue;
    const [next] = queue.splice(index, 1);
    takeDataLane(next.priority);
    next.resolve(true);
    return;
  }
}

async function withDataLane<T>(operation: () => Promise<T>, priority: DataLanePriority): Promise<T> {
  const generation = sessionGeneration;
  let granted = false;
  if (!dataLaneAvailable(priority)) {
    granted = await new Promise<boolean>(resolve => {
      (priority === "foreground" ? foregroundLaneWaiters : backgroundLaneWaiters).push({ resolve, priority });
    });
  }
  if (generation !== sessionGeneration) {
    throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud playback session changed.");
  }
  if (!granted) takeDataLane(priority);
  try {
    return await operation();
  } finally {
    if (generation === sessionGeneration) {
      activeDataLanes = Math.max(0, activeDataLanes - 1);
      if (priority === "background") activeBackgroundLanes = Math.max(0, activeBackgroundLanes - 1);
      wakeNextDataLane();
    }
  }
}

function isTempAuthLongJson(value: unknown): value is TempAuthLongJson {
  const row = value as Partial<TempAuthLongJson> | null;
  return Boolean(row && Number.isInteger(row.low) && Number.isInteger(row.high) && typeof row.unsigned === "boolean");
}

function isTempAuthSessionState(value: unknown): value is TempAuthSessionState {
  const row = value as Partial<TempAuthSessionState> | null;
  return Boolean(
    row && Number.isInteger(row.seqNo) && Number(row.seqNo) >= 0 && Number.isFinite(row.timeOffset) &&
    isTempAuthLongJson(row.lastMessageId) && isTempAuthLongJson(row.serverSalt) &&
    Array.isArray(row.queuedAcks) && row.queuedAcks.every(isTempAuthLongJson) &&
    isTempAuthLongJson(row.bindMsgId) && isTempAuthLongJson(row.lastSessionCreatedUid)
  );
}

function restoreLong(LongCtor: any, value: TempAuthLongJson): any {
  return new LongCtor(value.low, value.high, value.unsigned);
}

function applyTempAuthSessionState(
  connection: BoundTempConnection | undefined,
  sessionId: TempAuthLongJson,
  state: TempAuthSessionState,
): void {
  const session = connection?._session;
  const LongCtor = session?._sessionId?.constructor;
  if (!connection || !session || typeof LongCtor !== "function") {
    throw new Error("Galer Cloud Web transport could not restore its temporary session.");
  }
  session._sessionId = restoreLong(LongCtor, sessionId);
  session._seqNo = state.seqNo;
  session._lastMessageId = restoreLong(LongCtor, state.lastMessageId);
  session._timeOffset = state.timeOffset;
  const salts = connection._salts || session._salts;
  if (!salts) throw new Error("Galer Cloud Web transport could not restore its temporary server salt.");
  salts.currentSalt = restoreLong(LongCtor, state.serverSalt);
  session.queuedAcks = state.queuedAcks.map(value => restoreLong(LongCtor, value));
  session.recentOutgoingMsgIds?.add(restoreLong(LongCtor, state.bindMsgId));
  for (const value of state.queuedAcks) session.recentIncomingMsgIds?.add(restoreLong(LongCtor, value));
  session.lastSessionCreatedUid = restoreLong(LongCtor, state.lastSessionCreatedUid);
  session.initConnectionCalled = false;
}

// `owner`: el proveedor criptográfico del cliente que se conecta. Con renovación sin cortes conviven el cliente vigente, el nuevo y la conexión
// del handshake de la siguiente clave: el estado vinculado solo se aplica a la conexión principal del cliente nuevo, nunca a otra que reconecte.
function installBoundTempConnectHook(
  sessionId: TempAuthLongJson,
  state: TempAuthSessionState,
  dcId: number,
  owner: unknown,
): () => void {
  const prototype = SessionConnection.prototype as any;
  const originalConnect = prototype.connect;
  if (typeof originalConnect !== "function") throw new Error("Galer Cloud Web transport could not prepare its temporary session.");
  const wrappedConnect = function (this: BoundTempConnection, ...args: any[]) {
    if (this?.params?.isMainConnection === true && this?.params?.isMainDcConnection === true && Number(this?.params?.dc?.id || 0) === dcId &&
        this.params.crypto === owner) {
      applyTempAuthSessionState(this, sessionId, state);
    }
    return originalConnect.apply(this, args);
  };
  prototype.connect = wrappedConnect;
  return () => { if (prototype.connect === wrappedConnect) prototype.connect = originalConnect; };
}

function assertBoundTempPrimarySession(next: TelegramClient, sessionId: TempAuthLongJson, dcId: number): void {
  const base = (next as any)._client || next;
  const network = base?.mt?.network as BoundTempNetwork | undefined;
  const connection = network?._dcConnections?.get(dcId)?.main?._connections?.[0];
  const current = connection?._session?._sessionId;
  if (!current || current.low !== sessionId.low || current.high !== sessionId.high || Boolean(current.unsigned) !== sessionId.unsigned) {
    throw new Error("Galer Cloud Web transport did not retain the bound temporary session.");
  }
}

function primarySessionConnection(active: TelegramClient, dcId: number): any | null {
  const base = (active as any)._client || active;
  return base?.mt?.network?._dcConnections?.get(dcId)?.main?._connections?.[0] || null;
}

async function closeClient(): Promise<void> {
  sessionGeneration += 1;
  vaultMedia.clear();
  const current = client;
  activePingRecovery?.();
  activePingRecovery = null;
  for (const controller of activeReads.values()) controller.abort();
  activeReads.clear();
  foregroundLaneWaiters.splice(0).forEach(waiter => waiter.resolve(false));
  backgroundLaneWaiters.splice(0).forEach(waiter => waiter.resolve(false));
  activeDataLanes = 0;
  activeBackgroundLanes = 0;
  client = null;
  chatId = 0;
  expectedBotId = "";
  vaultVerified = false;
  activePrimaryDcId = 0;
  readHashSessions.clear();
  const staged = stagedClient;
  stagedClient = null;
  const retiring = Array.from(retiringClients);
  retiringClients.clear();
  // Quien esperaba la sustitución despierta sin cliente y falla: la sesión se cerró.
  endReplacement();
  staged?.pingRecovery?.();
  await Promise.all([current, staged?.client, ...retiring].map(entry => entry?.destroy().catch(() => {})));
}

// ---- Medios del vault por mensaje ----
// Promesa compartida: lecturas simultáneas del mismo mensaje lo piden una vez. Un mensaje inexistente o no descargable queda recordado
// (no cambia al repetir); un fallo de red no. Una renovación sin cortes (mismo bot y vault) conserva lo resuelto.
type VaultMedia = { media: FileDownloadLocation; totalBytes: number };
const vaultMedia = new Map<number, Promise<VaultMedia>>();
const MAX_VAULT_MEDIA_ENTRIES = 256;
const MEDIA_RESOLUTION_RETRY_DELAY_MS = 70;

function downloadableMedia(message: Awaited<ReturnType<TelegramClient["getMessages"]>>[number]): FileDownloadLocation {
  const media = message?.media;
  if (!media || !["document", "audio", "video", "voice", "photo", "sticker"].includes(media.type)) {
    throw new WorkerTransportError("MEDIA_UNAVAILABLE", "Galer Cloud stored object is not downloadable.");
  }
  return media as FileDownloadLocation;
}

function nonRetryableMediaResolutionError(error: unknown): boolean {
  const message = String((error as any)?.message || error || "");
  return /AUTH_KEY|SESSION_REVOKED|CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|PEER_ID_INVALID|FORBIDDEN|not a member|USER_DEACTIVATED/i.test(message);
}

async function resolveVaultMedia(active: TelegramClient, messageId: number): Promise<VaultMedia> {
  const generation = sessionGeneration;
  let messages: Awaited<ReturnType<TelegramClient["getMessages"]>>;
  for (let attempt = 1; ; attempt += 1) {
    try {
      messages = await active.getMessages(chatId, [messageId]);
      break;
    } catch (error) {
      if (attempt >= 2 || nonRetryableMediaResolutionError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, MEDIA_RESOLUTION_RETRY_DELAY_MS));
    }
  }
  if (generation !== sessionGeneration) throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud playback session changed.");
  const message = messages.find(candidate => Number(candidate?.id || 0) === messageId);
  if (!message) throw new WorkerTransportError("ROUTE_MISSING", "Galer Cloud object no longer exists.");
  const media = downloadableMedia(message);
  return { media, totalBytes: Math.max(0, Number((media as { fileSize?: number }).fileSize || 0)) };
}

function mediaFor(active: TelegramClient, messageId: number): Promise<VaultMedia> {
  let entry = vaultMedia.get(messageId);
  if (entry) vaultMedia.delete(messageId);
  else {
    const pending = resolveVaultMedia(active, messageId);
    entry = pending;
    pending.catch(error => {
      const permanent = error instanceof WorkerTransportError && (error.code === "ROUTE_MISSING" || error.code === "MEDIA_UNAVAILABLE");
      if (!permanent && vaultMedia.get(messageId) === pending) vaultMedia.delete(messageId);
    });
  }
  vaultMedia.set(messageId, entry);
  while (vaultMedia.size > MAX_VAULT_MEDIA_ENTRIES) vaultMedia.delete(vaultMedia.keys().next().value as number);
  return entry;
}

async function initialize(command: InitializeCommand): Promise<void> {
  const started = Date.now();
  playTrace("WORKER_INITIALIZE_BEGIN");
  const session: Partial<InitializeCommand["session"]> = command.session ?? {};
  try {
    const primaryDcId = Number((session.temp_primary_dcs as any)?.main?.id || 0);
    const numericChatId = Number(session.chat_id);
    const valid = Boolean(session.chat_id) && Number.isSafeInteger(numericChatId) && numericChatId !== 0 && Boolean(session.expected_bot_id) &&
      Number.isInteger(session.temp_api_id) && Number(session.temp_api_id) > 0 && session.temp_auth_key instanceof Uint8Array &&
      session.temp_auth_key.byteLength === 256 && isTempAuthLongJson(session.temp_session_id) &&
      isTempAuthSessionState(session.temp_session_state) && Number.isInteger(primaryDcId) && primaryDcId >= 1 &&
      primaryDcId <= 5 && Boolean(session.temp_primary_dcs);
    // Renovación sin cortes: una renovación de clave (replaceCredentials) del mismo vault, mismo bot y mismo DC que el cliente vigente ya
    // verificado. El cliente nuevo se prepara al lado y solo releva al vigente tras verificarse (verify_identity + verify). Una sesión
    // nueva o cualquier otro caso cierra la sesión como siempre.
    const seamless = valid && command.renewal === true && client !== null && vaultVerified && chatId === numericChatId &&
      expectedBotId === String(session.expected_bot_id) && activePrimaryDcId === primaryDcId;
    if (!seamless) await closeClient();
    if (!valid) {
      throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud returned incomplete temporary transport authorization.");
    }
    await connectTemporaryClient(command, { seamless, primaryDcId, numericChatId });
  } finally {
    if (session.temp_auth_key instanceof Uint8Array) session.temp_auth_key.fill(0);
  }
  playTrace("WORKER_INITIALIZE_DONE", { elapsed_ms: Date.now() - started });
}

/** Conecta el cliente de una sesión ya validada por `initialize` (el resto de datos sale de `command.session`). */
async function connectTemporaryClient(
  command: InitializeCommand,
  { seamless, primaryDcId, numericChatId }: { seamless: boolean; primaryDcId: number; numericChatId: number },
): Promise<void> {
  const started = Date.now();
  const session = command.session;
  const expectedBot = String(session.expected_bot_id);
  const previousClient = client;
  const generation = sessionGeneration;
  // Relevo en curso hasta que el cliente nuevo se verifique (o falle): las lecturas que fallen en el vigente esperan al nuevo y ningún efecto empieza a medias.
  if (seamless) beginReplacement();
  // Keep mtcute's learned peer across temporary-auth replacements in this Worker.
  // A new Worker receives the verified peer hint from the renderer cache.
  if (!transportStorage || transportStorageBotId !== expectedBot) {
    transportStorage = new MemoryStorage();
    transportStorageBotId = expectedBot;
  }
  const nextCrypto = new WebCryptoProvider({ wasmInput: mtcuteWasmUrl });
  const next = new TelegramClient({
    apiId: Number(session.temp_api_id),
    apiHash: "",
    storage: transportStorage,
    crypto: nextCrypto,
    disableUpdates: false,
    // La consola del navegador no lleva avisos del transporte: nombran al proveedor y sus servidores.
    logLevel: 0,
  });
  let pingRecovery: (() => void) | null = null;
  try {
    await next.importSession({
      primaryDcs: session.temp_primary_dcs as any,
      self: { userId: Number(expectedBot), isBot: true, isPremium: false, usernames: [] } as any,
      authKey: session.temp_auth_key.slice(),
    }, true);
    const restoreConnect = installBoundTempConnectHook(session.temp_session_id, session.temp_session_state, primaryDcId, nextCrypto);
    const endConnectTrace = playTraceSpan("WORKER_MTPROTO_CONNECT");
    try {
      await next.connect();
      await next.startUpdatesLoop();
      pingRecovery = installMtcutePingSocketRecovery(primarySessionConnection(next, primaryDcId), detail => {
        playTrace("WORKER_MTPROTO_PING_SOCKET_RECOVERY", { elapsed_ms: Math.round(detail.elapsedMs) });
      });
      endConnectTrace();
      playTrace("DIRECT_MTPROTO_READY", { elapsed_ms: Date.now() - started });
    } catch (error) {
      endConnectTrace("error");
      throw error;
    } finally {
      restoreConnect();
    }
    assertBoundTempPrimarySession(next, session.temp_session_id, primaryDcId);
    // La sesión se cerró (o se sustituyó por otra) mientras este cliente conectaba: no se activa.
    if (sessionGeneration !== generation || client !== previousClient) {
      throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud Web transport session changed while connecting.");
    }
    if (seamless) {
      // El vigente sigue sirviendo; este releva tras verify_identity + verify (promoteStagedClient).
      const replaced = stagedClient;
      stagedClient = { client: next, primaryDcId, pingRecovery, identityOk: false, readyOk: false };
      if (replaced) {
        replaced.pingRecovery?.();
        void replaced.client.destroy().catch(() => {});
      }
    } else {
      client = next;
      activePingRecovery = pingRecovery;
      activePrimaryDcId = primaryDcId;
      chatId = numericChatId;
      vaultPeerHint = session.vault_peer?.channelId === -(numericChatId + 1_000_000_000_000) ? session.vault_peer : null;
      expectedBotId = expectedBot;
      vaultVerified = false;
      endReplacement();
    }
  } catch (error) {
    pingRecovery?.();
    // Una renovación que no llega a conectar despierta a quien la esperaba (sigue el vigente o falla y se reabre la sesión).
    if (seamless) endReplacement();
    await next.destroy().catch(() => {});
    throw error;
  }
}

function requireConnected(): TelegramClient {
  if (!client || !chatId) throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud Web transport is not initialized.");
  return client;
}

function requireReady(): TelegramClient {
  const active = requireConnected();
  if (!vaultVerified) throw new WorkerTransportError("PEER_NOT_RESOLVED", "Galer Cloud vault peer is not ready.");
  return active;
}

async function verifyIdentity(): Promise<void> {
  const { staged, active } = verificationTarget();
  try {
    const self = await active.getMe();
    if (!self?.isBot || String(self.id) !== expectedBotId) {
      throw new WorkerTransportError("SESSION_INVALID", "Temporary authorization resolved to the wrong transport identity.");
    }
    if (staged) { staged.identityOk = true; promoteStagedClient(staged); }
    playTrace("DIRECT_BACKGROUND_GET_ME_OK");
  } catch (error) {
    abandonStaged(staged);
    playTrace("DIRECT_BACKGROUND_GET_ME_FAILED", { error_name: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}

function vaultChannelId(): number {
  return -(chatId + 1_000_000_000_000);
}

async function acquireVaultPeerForBot(active: TelegramClient): Promise<WebVaultPeerRef> {
  const channelId = vaultChannelId();
  // Telegram explicitly allows bots to use a zero access hash when they only
  // know a channel ID.  Calling the raw method avoids getChat's circular local
  // cache lookup, and Telegram's response seeds mtcute's peer storage.
  const response = await active.call({
    _: "channels.getChannels",
    id: [{ _: "inputChannel", channelId, accessHash: new Long(0, 0) }],
  });
  const raw = response.chats.find(candidate => candidate._ === "channel" && Number(candidate.id) === channelId);
  if (!raw || raw._ !== "channel" || !raw.accessHash) {
    throw new WorkerTransportError("PEER_NOT_RESOLVED", "Galer Cloud did not return a usable vault peer.");
  }
  const stored = await active.resolvePeer(chatId);
  if (stored._ !== "inputPeerChannel" || !stored.accessHash || stored.channelId !== channelId) {
    throw new WorkerTransportError("PEER_NOT_RESOLVED", "Galer Cloud did not persist the acquired vault peer.");
  }
  return {
    channelId,
    accessHash: { low: stored.accessHash.low, high: stored.accessHash.high },
  };
}

async function verifyReady(): Promise<WebVaultPeerRef> {
  const { staged, active } = verificationTarget();
  const started = Date.now();
  const deadline = started + 25_000;
  try {
    let resolved: WebVaultPeerRef | null = null;
    // A real mtcute client always exposes call(). With no persisted hint, use
    // Telegram's bot zero-hash rule immediately instead of depending on the
    // timing or contents of a membership update. Minimal test doubles without
    // call() retain the cached getChat path.
    let forceZeroHashDiscovery = !vaultPeerHint && typeof active.call === "function";
    if (vaultPeerHint) {
      try {
        const hinted = await active.getChat({
          _: "inputPeerChannel",
          channelId: vaultPeerHint.channelId,
          accessHash: new Long(vaultPeerHint.accessHash.low, vaultPeerHint.accessHash.high),
        });
        if (Number(hinted.id) !== chatId) throw new WorkerTransportError("SESSION_INVALID", "Cached vault peer belongs to another chat.");
        resolved = vaultPeerHint;
      } catch (error) {
        if (error instanceof WorkerTransportError) throw error;
        // A stale access hash is a peer bootstrap miss. Reacquire from the
        // membership update instead of treating it as a dead MTProto session.
        if (!(error instanceof MtPeerNotFoundError) && !/CHANNEL_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID/i.test(String(error))) throw error;
        vaultPeerHint = null;
        forceZeroHashDiscovery = true;
      }
    }
    let attempt = 0;
    while (!resolved) {
      attempt += 1;
      try {
        if (forceZeroHashDiscovery) {
          resolved = await acquireVaultPeerForBot(active);
          continue;
        }
        const chat = await active.getChat(chatId);
        if (Number(chat.id) !== chatId) {
          throw new WorkerTransportError("SESSION_INVALID", "Vault verification resolved to another chat.");
        }
        const peer = await active.resolvePeer(chatId);
        if (peer._ !== "inputPeerChannel" || !peer.accessHash || peer.channelId !== vaultChannelId()) {
          throw new WorkerTransportError("PEER_NOT_RESOLVED", "Vault peer has no usable channel access hash.");
        }
        resolved = {
          channelId: peer.channelId,
          accessHash: { low: peer.accessHash.low, high: peer.accessHash.high },
        };
      } catch (error) {
        const retryable = error instanceof MtPeerNotFoundError ||
          (error instanceof WorkerTransportError && error.code === "PEER_NOT_RESOLVED") ||
          /CHANNEL_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID/i.test(String(error));
        if (!retryable) throw error;
        // A cached peer can itself be stale. Do not spend the whole retry
        // window replaying it; the bot zero-hash path is authoritative here.
        const switchingToZeroHash = !forceZeroHashDiscovery;
        forceZeroHashDiscovery = true;
        if (switchingToZeroHash) continue;
        if (Date.now() >= deadline) {
          throw new WorkerTransportError("PEER_NOT_RESOLVED", error instanceof Error ? error.message : String(error));
        }
        const delayMs = Math.min(1_500, 200 * (2 ** Math.min(attempt - 1, 3)), deadline - Date.now());
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    vaultPeerHint = resolved;
    if (staged) {
      // Renovación: la caché de medios del cliente vigente sigue valiendo (mismo bot y vault).
      staged.readyOk = true;
      promoteStagedClient(staged);
    } else {
      vaultVerified = true;
    }
    playTrace("DIRECT_BACKGROUND_GET_CHAT_OK");
    return resolved;
  } catch (error) {
    abandonStaged(staged);
    playTrace("DIRECT_BACKGROUND_GET_CHAT_FAILED", { error_name: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}

function cancelRead(targetRequestId: string): { cancelled: boolean } {
  const controller = activeReads.get(String(targetRequestId || ""));
  controller?.abort();
  return { cancelled: Boolean(controller) };
}

// E70 (Direct B): envío de una parte del catálogo. La identidad (random_id) y el caption los fijó el servidor ANTES del efecto (ticket);
// la subida y el envío están separados para distinguir «sin efecto» (subida) de «efecto posible» (envío). Nunca reintenta por su cuenta.
// E78: progreso de las subidas por partes en curso (random_id → file_id + partes confirmadas). Vive en la memoria del Worker: sobrevive a la
// sustitución del cliente MTProto por renovación de clave y a un reintento del mismo envío; se pierde al recargar la página (entonces se empieza de nuevo).
const resumableUploads = new Map<string, ResumableUploadState>();
async function waitClientReady(timeoutMs = 90_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    // Con una sustitución de cliente en curso, «listo» es el cliente que la termina, no el que puede quedar inválido.
    await waitForReplacement(Math.max(0, timeoutMs - (Date.now() - started)));
    try { requireReady(); return; } catch (error) { if (Date.now() - started > timeoutMs) throw error; await new Promise((resolve) => setTimeout(resolve, 250)); }
  }
}
async function saveBigFilePart(args: { fileId: unknown; index: number; totalParts: number; bytes: Uint8Array }): Promise<void> {
  await waitForReplacement();
  const current = requireReady(); // el cliente VIGENTE en cada parte (tras renovar la clave es otro)
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      current.call({ _: "upload.saveBigFilePart", fileId: args.fileId as Long, filePart: args.index, fileTotalParts: args.totalParts, bytes: args.bytes }, { kind: "upload" } as never),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT upload part")), 60_000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function catalogSend(requestId: string, input: Extract<WebTransportWorkerCommand, { op: "catalog_send" }>["input"]): Promise<WebTransportCatalogSendResult> {
  requireReady();
  if (!(input.file instanceof Blob) || input.file.size <= 0 || input.file.size > WEB_DIRECT_MAX_FILE_BYTES) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_INVALID", retryAfterMs: 0 });
  playTrace("WORKER_CATALOG_SEND_BEGIN", { bytes: input.file.size });
  const receipt = await runDirectSend({
    // Siempre el cliente vigente: durante una subida larga la clave temporal puede renovarse y el cliente MTProto se sustituye.
    // El envío (único efecto) nunca empieza mientras la sustitución está a medias, y el vínculo de una clave nueva espera a que termine.
    client: {
      uploadFile: async (params) => { await waitForReplacement(); return (requireReady() as unknown as DirectSendDeps["client"]).uploadFile(params); },
      sendMedia: (chat, media, params) => runEffect(() => (requireReady() as unknown as DirectSendDeps["client"]).sendMedia(chat, media, params)),
    },
    resumable: {
      savePart: saveBigFilePart, waitReady: () => waitClientReady(),
      newFileId: () => { const bits = crypto.getRandomValues(new Int32Array(2)); return Long.fromBits(bits[0], bits[1], false); },
      load: (randomId) => resumableUploads.get(randomId) ?? null,
      save: (randomId, state) => { if (state) { resumableUploads.set(randomId, state); if (resumableUploads.size > 8) resumableUploads.delete(resumableUploads.keys().next().value as string); } else resumableUploads.delete(randomId); },
      makeInputFile: (state, fileName) => ({ _: "inputFileBig", id: state.fileId as Long, parts: state.totalParts, name: fileName }),
    },
    makeMedia: (uploaded, o) => InputMedia.document(uploaded as never, { fileName: o.fileName, fileMime: o.fileMime, fileSize: o.fileSize, caption: o.caption }),
    toLong: (decimal) => Long.fromString(decimal, false),
    chatId,
    onProgress: (uploadedBytes, totalBytes) => scope.postMessage({ requestId, event: "progress", progress: { uploadedBytes, totalBytes } }),
  }, { file: input.file, filename: input.filename, mime: input.mime || "application/octet-stream", caption: input.caption, randomId: input.randomId, size: input.size });
  playTrace("WORKER_CATALOG_SEND_DONE", { bytes: input.file.size, message_id: receipt.messageId });
  return { ...receipt, senderId: expectedBotId, chatId: String(chatId) };
}

// Sesión de hash de una lectura del catálogo: solo continúa si este trozo empieza justo donde terminó el anterior del mismo mensaje.
function readHashSessionFor(input: WebTransportCatalogReadInput, messageId: number, offset: number): ReadHashSession | null {
  const id = input.hash?.session;
  if (!id) return null;
  const existing = readHashSessions.get(id);
  if (offset === 0) {
    const fresh: ReadHashSession = { hasher: new Sha256(), next: 0, messageId };
    readHashSessions.delete(id);
    readHashSessions.set(id, fresh);
    while (readHashSessions.size > MAX_READ_HASH_SESSIONS) readHashSessions.delete(readHashSessions.keys().next().value as string);
    return fresh;
  }
  if (existing && existing.next === offset && existing.messageId === messageId) return existing;
  readHashSessions.delete(id);
  return null;
}

// Para seguir una lectura tras la sustitución del cliente (renovación de la clave temporal) sin devolver un error a la página.
const READ_REPLACEMENT_WAIT_MS = 20_000;
const MAX_READ_CLIENT_SWITCHES = 2;

// E70 (Direct B): lectura de un rango de un mensaje del vault con partes de hasta 512 KiB.
// El llamador (catalogDirectPort) encadena rangos. Con `hash`, el SHA-256 de los bytes realmente recibidos se calcula aquí: de una vez (WebCrypto)
// si la lectura es un solo trozo; si no, según llegan, en una sesión encadenada.
async function catalogRead(requestId: string, input: WebTransportCatalogReadInput): Promise<WebTransportCatalogReadResult> {
  let active = requireReady();
  const messageId = Number(input.messageId || 0);
  const offset = Math.floor(Number(input.offset));
  const length = Math.floor(Number(input.length));
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new WorkerTransportError("MEDIA_UNAVAILABLE", "Galer Cloud object reference is invalid.");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 4096 !== 0 || !Number.isSafeInteger(length) || length <= 0 || length > WEB_CATALOG_READ_MAX_BYTES) {
    throw new WorkerTransportError("TRANSFER_FAILED", "Galer Cloud catalog read range is invalid.");
  }
  const resolved = await mediaFor(active, messageId);
  active = client ?? active; // la resolución pudo cruzar un relevo de cliente
  const total = resolved.totalBytes;
  const singleShotHash = input.hash?.final === true && offset === 0;
  const hashSession = singleShotHash ? null : readHashSessionFor(input, messageId, offset);
  if (total > 0 && offset >= total) return { buffer: new ArrayBuffer(0), totalBytes: total };
  const want = total > 0 ? Math.min(length, total - offset) : length;
  const controller = new AbortController();
  activeReads.set(requestId, controller);
  const heartbeat = (loadedBytes: number) => scope.postMessage({ requestId, event: "read-progress", loadedBytes });
  // El trozo se calcula sobre una copia del estado: si la lectura falla, la sesión queda como estaba y el reintento del mismo trozo encaja.
  const hasher = hashSession ? hashSession.hasher.clone() : null;
  const audio = input.priority === "audio";
  try {
    const out = new Uint8Array(want);
    let got = 0;
    heartbeat(0);
    await withDataLane(async () => {
      heartbeat(0);
      let switches = 0;
      // Hallazgo E72 (proveedor real): upload.getFile exige que cada petición (limit) sea múltiplo de 4096, divisor de 1 MiB y no cruce un límite de
      // 1 MiB; mtcute además usa `limit` como posición final, no como longitud. Cada sub-lectura es UNA petición de tamaño potencia de dos que no cruza
      // el límite; se acota con `fileSize = fin` (sin `limit`) para que mtcute no pida más trozos. Antes se pedían siempre 512 KiB por rango.
      while (got < want) {
        const pos = offset + got; const boundary = (Math.floor(pos / 1048576) + 1) * 1048576; const remain = want - got;
        let chunk = 4096; while (chunk < Math.min(524288, remain)) chunk *= 2;
        while (chunk > 4096 && pos + chunk > boundary) chunk /= 2;
        const sub = Math.min(remain, chunk); let subGot = 0;
        try {
          for await (const part of active.downloadAsIterable(resolved.media, { abortSignal: controller.signal, stallTimeout: 20_000, partSize: chunk / 1024, offset: pos, fileSize: pos + sub })) {
            const take = Math.min(part.byteLength, sub - subGot);
            if (take > 0) out.set(part.subarray(0, take), got + subGot);
            subGot += take;
            if (subGot >= sub) break;
          }
        } catch (error) {
          // Renovación de la clave a mitad de lectura: se repite esta sub-lectura en el cliente que toma el relevo, sin perder lo ya recibido.
          if (controller.signal.aborted || switches >= MAX_READ_CLIENT_SWITCHES) throw error;
          const next = await clientAfterReplacement(active, READ_REPLACEMENT_WAIT_MS);
          if (!next || controller.signal.aborted) throw error;
          active = next; switches += 1;
          continue;
        }
        hasher?.update(out.subarray(got, got + subGot));
        got += subGot;
        heartbeat(got);
        if (subGot < sub) break;
      }
    }, audio ? "foreground" : "background");
    if (got < want) throw new WorkerTransportError("MEDIA_UNAVAILABLE", `Galer Cloud returned a short object (${got} of ${want} bytes).`);
    let sha256: string | undefined;
    if (singleShotHash) sha256 = await sha256Digest(out);
    else if (hashSession && hasher) {
      const id = input.hash!.session;
      if (readHashSessions.get(id) === hashSession && hashSession.next === offset) {
        hashSession.hasher = hasher;
        hashSession.next = offset + got;
        if (input.hash!.final) { sha256 = hasher.digestHex(); readHashSessions.delete(id); }
      } else readHashSessions.delete(id);
    }
    return { buffer: out.buffer as ArrayBuffer, totalBytes: total || offset + got, ...(sha256 ? { sha256 } : {}) };
  } finally { activeReads.delete(requestId); }
}

async function handle(command: WebTransportWorkerCommand): Promise<unknown> {
  switch (command.op) {
    case "initialize": await initialize(command); return { ready: true };
    case "verify_identity": await verifyIdentity(); return { verified: true };
    case "verify": return verifyReady();
    case "cancel": return cancelRead(command.targetRequestId);
    case "catalog_send": return catalogSend(command.requestId, command.input);
    case "catalog_read": return catalogRead(command.requestId, command.input);
    case "temp_auth_prepare": return tempAuthPrepare(command.requestId, command.dcId);
    case "temp_auth_bind": return tempAuthBind(command.handle, command.binding);
    case "temp_auth_release": return tempAuthRelease(command.handle);
    case "shutdown":
      for (const handle of Array.from(preparedTempAuth.keys())) releaseTempAuth(handle);
      await closeClient();
      return { closed: true };
  }
}

// Los búferes grandes (bytes leídos, clave exportada) se transfieren: sin copia y sin dejar un duplicado en el Worker.
function resultTransfer(command: WebTransportWorkerCommand, result: unknown): Transferable[] {
  if (command.op === "catalog_read") {
    const buffer = (result as WebTransportCatalogReadResult | undefined)?.buffer;
    return buffer instanceof ArrayBuffer && buffer.byteLength > 0 ? [buffer] : [];
  }
  if (command.op === "temp_auth_bind") {
    const key = (result as WebTransportTempAuthBound | undefined)?.authKey;
    return key instanceof Uint8Array && key.buffer instanceof ArrayBuffer ? [key.buffer] : [];
  }
  return [];
}

scope.onmessage = event => {
  const command = event.data;
  if (command.op === "initialize" || command.op === "verify" || command.op === "verify_identity") {
    playTrace("WORKER_REQUEST_RECEIVED", { request_id: command.requestId, operation: command.op });
  }
  void handle(command).then(
    result => scope.postMessage({ requestId: command.requestId, ok: true, result }, resultTransfer(command, result)),
    error => scope.postMessage({
      requestId: command.requestId,
      ok: false,
      error: String((error as any)?.message || error),
      ...(error instanceof WorkerTransportError ? { code: error.code } : {}),
      ...(error instanceof DirectSendError ? { failure: error.failure } : {}),
    }),
  );
};
