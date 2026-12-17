import { InputMedia, Long, MemoryStorage, MtPeerNotFoundError, SessionConnection, TelegramClient, WebCryptoProvider, networkMiddlewares, type FileDownloadLocation } from "@mtcute/web";
import mtcuteWasmUrl from "@mtcute/wasm/mtcute.wasm?url";
import { installMtcutePingSocketRecovery } from "./mtcutePingSocketRecovery";
import { playTrace, playTraceSpan } from "../playback/playTrace";
import type { WebVaultPeerRef } from "./webVaultPeerCache";
import { DirectSendError, runDirectSend, type DirectSendDeps, type ResumableUploadState } from "../library/catalog/catalogDirectCore";
import { CatalogCipherError, CipherStreamDecryptor, PLAIN_CHUNK_BYTES, cipherSizeOf, plainRangeToCipherRange } from "../library/catalog/catalogFileCipher";
import { Sha256 } from "../library/catalog/catalogSha256";
import { prepareWebTempAuth, type PreparedWebTempAuth, type TempAuthBinding, type TempAuthLongJson, type TempAuthSessionState } from "./webTempAuth";
import {
  createWakeup,
  type WebTransportCatalogReadInput,
  type WebTransportCatalogReadResult,
  type WebTransportTempAuthBound,
  type WebTransportTempAuthPrepared,
  type WebTransportCatalogSendResult,
  type WebTransportVerifiedPeers,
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

// ---- Sesión del Worker: un solo estado ----
/** Cliente MTProto conectado y la recuperación del socket por ping que se suelta con él. */
type ClientSlot = { client: TelegramClient; primaryDcId: number; pingRecovery: (() => void) | null };
/**
 * Cajón (canal de almacenamiento compartido) del arriendo. `peer`: el del canal para el bot del arriendo (la pista de la página o el resuelto
 * aquí). `ready`: su resolución con el cliente del arriendo, en curso o hecha (los escribibles en `verify`; los demás justo después, en segundo
 * plano); un fallo la deja en null y la siguiente lectura lo reintenta.
 */
type DrawerEntry = { chat: number; writable: boolean; peer: WebVaultPeerRef | null; ready: Promise<void> | null };
/**
 * Arriendo de un bot: `transportId` es su `transport_bots.id` (el de los tickets), `botId` su id de Telegram; cajones por chatId en texto.
 * `readOnly` (Ola 3, visitante de un enlace): ningún cajón admite envíos y cada peer se resuelve en la primera lectura de su cajón.
 */
type SessionLease = { sessionId: string; transportId: string; botId: string; drawers: Map<string, DrawerEntry>; readOnly: boolean };
/**
 * La sesión abierta, o null sin sesión: un arriendo y el cliente vigente (`active`). Lecturas y envíos solo con `verified` (cajones escribibles
 * resueltos con ese cliente). Una renovación sin cortes o un relevo a otro bot sustituyen la sesión sin cerrarla (ver `renewal`).
 */
type WorkerSession = SessionLease & { active: ClientSlot; verified: boolean };
let current: WorkerSession | null = null;
// Cambia al cerrar la sesión: invalida lo que estaba en curso (carriles, resolución de medios, una apertura a medias). El relevo la conserva.
let sessionGeneration = 0;
// Peers aprendidos por mtcute: se conservan entre claves temporales del mismo bot en este Worker (un Worker nuevo recibe los de la página).
// Un relevo a otro bot conecta con una memoria nueva y la deja aquí al confirmarse.
let transportStorage: MemoryStorage | null = null;
let transportStorageBotId = "";

function releaseSlot(slot: ClientSlot | null | undefined): Promise<void> {
  slot?.pingRecovery?.();
  return slot ? slot.client.destroy().catch(() => {}) : Promise.resolve();
}

// ---- Renovación sin cortes de la clave temporal (E78) ----
const RENEWAL_WINDOW_MS = 30_000;
const RETIRED_CLIENT_GRACE_MS = 20_000;

/**
 * Relevo del cliente MTProto al renovar la clave temporal, sin cortar lecturas ni envíos. La página lo lleva en tres órdenes:
 * 1. temp_auth_bind con sesión abierta → `bind`: abre la ventana del relevo; desde ahí ningún envío empieza y el vínculo espera a los que van
 *    en curso (C7.8: nunca se corta un envío a medias).
 * 2. initialize con `renewal` → `stage`: el cliente nuevo se conecta al lado del vigente, que sigue sirviendo.
 * 3. verify_identity + verify del cliente nuevo → `confirm`: con las dos, releva al vigente sin tocar lecturas, cachés ni carriles; el anterior
 *    se destruye pasado un margen. Un fallo (`abandon`) cierra la ventana y sigue el vigente (la página decide si reabre).
 * La ventana está acotada: nadie espera más que ella. Si el vínculo invalida al cliente anterior en el proveedor, una lectura que falla espera
 * al relevo (`after`) y sigue en el cliente nuevo desde donde iba.
 * Relevo a otro bot (`handover`, Ola 2): el mismo camino con el arriendo nuevo y una memoria de peers nueva; el cliente anterior sigue sirviendo
 * las lecturas en curso durante el margen (su clave es de otro bot: el vínculo nuevo no la invalida) y una lectura que falla vuelve a resolver
 * su medio en el bot nuevo (las referencias de archivo son por bot).
 */
const renewal = (() => {
  type Staged = ClientSlot & { lease: SessionLease; storage: MemoryStorage; identityOk: boolean; readyOk: boolean };
  let staged: Staged | null = null;
  const retiring = new Set<TelegramClient>();
  let windowUntil = 0;
  const windowEnded = createWakeup();
  let effects = 0;
  const effectsDrained = createWakeup();

  const openWindow = () => { windowUntil = Date.now() + RENEWAL_WINDOW_MS; };
  const endWindow = () => { windowUntil = 0; windowEnded.wakeAll(); };
  /** Espera (acotada) a que termine un relevo en curso; sin relevo, vuelve en el acto. */
  const settle = (maxMs = RENEWAL_WINDOW_MS): Promise<void> =>
    windowUntil > Date.now() ? windowEnded.wait(Math.min(maxMs, windowUntil - Date.now())) : Promise.resolve();

  return {
    settle,
    async bind<T>(operation: () => Promise<T>): Promise<T> {
      openWindow();
      if (effects > 0) await effectsDrained.wait(RENEWAL_WINDOW_MS);
      try { return await operation(); } catch (error) { endWindow(); throw error; }
    },
    /**
     * `connect` entrega el cliente nuevo (ya conectado con `storage`) a `install`, que lo deja preparado para `lease` y suelta al que hubiera
     * antes.
     */
    async stage(lease: SessionLease, storage: MemoryStorage, connect: (install: (slot: ClientSlot) => void) => Promise<void>): Promise<void> {
      openWindow();
      try {
        await connect(slot => {
          const replaced = staged;
          staged = { ...slot, lease, storage, identityOk: false, readyOk: false };
          void releaseSlot(replaced);
        });
      } catch (error) { endWindow(); throw error; }
    },
    /** El cliente que se verifica y su arriendo: los preparados durante un relevo (el vigente ya lo estaba); si no, los vigentes. */
    target(): { staged: Staged | null; client: TelegramClient; lease: SessionLease } {
      const candidate = staged;
      if (candidate) return { staged: candidate, client: candidate.client, lease: candidate.lease };
      const session = requireConnected();
      return { staged: null, client: session.active.client, lease: session };
    },
    confirm(candidate: Staged | null, check: "identityOk" | "readyOk"): void {
      if (!candidate) return;
      candidate[check] = true;
      if (staged !== candidate || !candidate.identityOk || !candidate.readyOk || !current) return;
      staged = null;
      const previous = current.active;
      previous.pingRecovery?.();
      current = { ...candidate.lease, active: { client: candidate.client, primaryDcId: candidate.primaryDcId, pingRecovery: candidate.pingRecovery }, verified: true };
      transportStorage = candidate.storage;
      transportStorageBotId = candidate.lease.botId;
      endWindow();
      if (previous.client !== candidate.client) {
        retiring.add(previous.client);
        setTimeout(() => { if (retiring.delete(previous.client)) void previous.client.destroy().catch(() => {}); }, RETIRED_CLIENT_GRACE_MS);
      }
    },
    abandon(candidate: Staged | null): void {
      if (candidate && staged === candidate) endWindow();
    },
    /** Un envío (efecto: crea un mensaje) no empieza durante un relevo y cuenta como en curso para el vínculo de la clave siguiente. */
    async effect<T>(operation: () => Promise<T>): Promise<T> {
      await settle();
      effects += 1;
      try { return await operation(); } finally { if (--effects === 0) effectsDrained.wakeAll(); }
    },
    /** Tras un fallo de lectura en `previous`: el cliente verificado que tomó el relevo (esperándolo, acotado) o null si no lo hubo. */
    async after(previous: TelegramClient, maxMs: number): Promise<TelegramClient | null> {
      await settle(maxMs);
      const next = current?.verified ? current.active.client : null;
      return next !== previous ? next : null;
    },
    /** Cierre de la sesión: suelta el preparado y los retirados; quien esperaba el relevo despierta sin cliente y falla. */
    reset(): Promise<void>[] {
      const released = [releaseSlot(staged), ...Array.from(retiring, client => client.destroy().catch(() => {}))];
      staged = null;
      retiring.clear();
      endWindow();
      return released;
    },
  };
})();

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
  const bind = async () => {
    const bound = await entry.auth.bind(binding);
    return { authKey: bound.authKey, primaryDcs: bound.primaryDcs, sessionState: bound.sessionState };
  };
  // Con sesión abierta es una renovación: el vínculo puede invalidar la clave del cliente vigente.
  return current ? renewal.bind(bind) : bind();
}

function tempAuthRelease(handle: string): { released: boolean } {
  if (releaseTempAuth(handle)) return { released: true };
  // Aún preparándose (o ya liberada): se marca para destruirla al terminar el handshake.
  releasedTempAuthHandles.add(handle);
  if (releasedTempAuthHandles.size > 32) releasedTempAuthHandles.delete(releasedTempAuthHandles.values().next().value as string);
  return { released: false };
}

// ---- SHA-256 de las lecturas del catálogo (bytes cifrados), calculado en el Worker según llegan ----
// `object`: chat, mensaje y documento. No lleva el bot: los bytes son los mismos aunque un relevo cambie de bot a mitad de la descarga.
type ReadHashSession = { hasher: Sha256; next: number; object: string };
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

async function closeSession(): Promise<void> {
  sessionGeneration += 1;
  vaultMedia.clear();
  readHashSessions.clear();
  for (const controller of activeReads.values()) controller.abort();
  activeReads.clear();
  foregroundLaneWaiters.splice(0).forEach(waiter => waiter.resolve(false));
  backgroundLaneWaiters.splice(0).forEach(waiter => waiter.resolve(false));
  activeDataLanes = 0;
  activeBackgroundLanes = 0;
  const closing = current;
  current = null;
  await Promise.all([releaseSlot(closing?.active), ...renewal.reset()]);
}

// ---- Medios de los cajones por bot, chat y mensaje ----
// Promesa compartida: lecturas simultáneas del mismo mensaje lo piden una vez. Un mensaje inexistente o no descargable queda recordado
// (no cambia al repetir); un fallo de red no. Una renovación sin cortes (mismo bot) conserva lo resuelto; las referencias de archivo son por
// bot, de ahí la clave `${botId}:${chatId}:${messageId}`. `cipherSize` y `documentId` son los del mensaje (se comparan con los de PostgreSQL).
type VaultMedia = { media: FileDownloadLocation; cipherSize: number; documentId: string };
const vaultMedia = new Map<string, Promise<VaultMedia>>();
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

async function resolveVaultMedia(active: TelegramClient, chat: number, messageId: number): Promise<VaultMedia> {
  const generation = sessionGeneration;
  let messages: Awaited<ReturnType<TelegramClient["getMessages"]>>;
  for (let attempt = 1; ; attempt += 1) {
    try {
      messages = await active.getMessages(chat, [messageId]);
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
  const documentId = (media as unknown as { raw?: { id?: { toString(): string } } }).raw?.id;
  return {
    media,
    cipherSize: Math.max(0, Number((media as { fileSize?: number }).fileSize || 0)),
    documentId: documentId === undefined || documentId === null ? "" : String(documentId.toString()),
  };
}

function mediaFor(active: TelegramClient, botId: string, chat: number, messageId: number): Promise<VaultMedia> {
  const key = `${botId}:${chat}:${messageId}`;
  let entry = vaultMedia.get(key);
  if (entry) vaultMedia.delete(key);
  else {
    const pending = resolveVaultMedia(active, chat, messageId);
    entry = pending;
    pending.catch(error => {
      const permanent = error instanceof WorkerTransportError && (error.code === "ROUTE_MISSING" || error.code === "MEDIA_UNAVAILABLE");
      if (!permanent && vaultMedia.get(key) === pending) vaultMedia.delete(key);
    });
  }
  vaultMedia.set(key, entry);
  while (vaultMedia.size > MAX_VAULT_MEDIA_ENTRIES) vaultMedia.delete(vaultMedia.keys().next().value as string);
  return entry;
}

const DRAWER_CHAT_RE = /^-100[0-9]{1,15}$/;

/** El arriendo que manda la página, o null si falta algo: id, bot y al menos un cajón con chat de canal válido. */
function leaseOf(session: Partial<InitializeCommand["session"]>, readOnly: boolean): SessionLease | null {
  const drawers = new Map<string, DrawerEntry>();
  for (const drawer of Array.isArray(session.drawers) ? session.drawers : []) {
    const chat = Number(drawer?.chatId);
    if (typeof drawer?.chatId !== "string" || !DRAWER_CHAT_RE.test(drawer.chatId) || !Number.isSafeInteger(chat) || typeof drawer.writable !== "boolean") return null;
    const peer = drawer.peer?.channelId === channelIdOf(chat) ? drawer.peer : null;
    drawers.set(drawer.chatId, { chat, writable: drawer.writable && !readOnly, peer, ready: null });
  }
  const sessionId = typeof session.session_id === "string" ? session.session_id : "";
  const transportId = typeof session.transport_id === "string" ? session.transport_id : "";
  const botId = session.expected_bot_id ? String(session.expected_bot_id) : "";
  return drawers.size > 0 && sessionId && transportId && botId ? { sessionId, transportId, botId, drawers, readOnly } : null;
}

/** Renovación del mismo arriendo: conserva los peers ya resueltos como pistas (la verificación del cliente nuevo los vuelve a comprobar). */
function renewedLease(lease: SessionLease, previous: SessionLease): SessionLease {
  for (const [chatId, entry] of lease.drawers) entry.peer ??= previous.drawers.get(chatId)?.peer ?? null;
  return lease;
}

async function initialize(command: InitializeCommand): Promise<void> {
  const started = Date.now();
  playTrace("WORKER_INITIALIZE_BEGIN");
  const session: Partial<InitializeCommand["session"]> = command.session ?? {};
  try {
    const primaryDcId = Number((session.temp_primary_dcs as any)?.main?.id || 0);
    const lease = leaseOf(session, command.readOnly === true);
    const valid = lease !== null &&
      Number.isInteger(session.temp_api_id) && Number(session.temp_api_id) > 0 && session.temp_auth_key instanceof Uint8Array &&
      session.temp_auth_key.byteLength === 256 && isTempAuthLongJson(session.temp_session_id) &&
      isTempAuthSessionState(session.temp_session_state) && Number.isInteger(primaryDcId) && primaryDcId >= 1 &&
      primaryDcId <= 5 && Boolean(session.temp_primary_dcs);
    // Sin cortes (ver `renewal`), con la sesión vigente ya verificada: una renovación de clave del mismo arriendo, mismo bot y mismo DC, o un
    // relevo (`handover`) a otro arriendo, que la página solo manda si sustituye al vigente. Una sesión nueva o cualquier otro caso cierra la
    // sesión como siempre.
    const sameLease = lease !== null && current !== null && !command.handover && lease.sessionId === current.sessionId &&
      lease.botId === current.botId && lease.transportId === current.transportId && current.active.primaryDcId === primaryDcId;
    if (valid && lease && command.renewal === true && current?.verified && lease.readOnly === current.readOnly && (sameLease || command.handover === true)) {
      const storage = sameLease ? storageFor(lease.botId) : new MemoryStorage();
      const staged = sameLease ? renewedLease(lease, current) : lease;
      await renewal.stage(staged, storage, install => connectClient(command.session, lease, primaryDcId, storage, install));
    } else {
      await closeSession();
      if (!valid || !lease) {
        throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud returned incomplete temporary transport authorization.");
      }
      await connectClient(command.session, lease, primaryDcId, storageFor(lease.botId), active => { current = { ...lease, active, verified: false }; });
    }
  } finally {
    if (session.temp_auth_key instanceof Uint8Array) session.temp_auth_key.fill(0);
  }
  playTrace("WORKER_INITIALIZE_DONE", { elapsed_ms: Date.now() - started });
}

// Keep mtcute's learned peers across temporary-auth replacements of the same bot in this Worker.
// A new Worker receives the verified peer hints from the renderer cache.
function storageFor(botId: string): MemoryStorage {
  if (!transportStorage || transportStorageBotId !== botId) {
    transportStorage = new MemoryStorage();
    transportStorageBotId = botId;
  }
  return transportStorage;
}

/** Un FLOOD_WAIT por encima de esto se avisa a la página (la del visitante lo informa y pide relevo); mtcute espera los menores. */
const FLOOD_REPORT_MIN_MS = 5_000;
const FLOOD_WAIT_RE = /^FLOOD(?:_PREMIUM)?_WAIT_([0-9]+)$/;
type RpcMiddleware = (ctx: unknown, next: (ctx: unknown) => Promise<unknown>) => Promise<unknown>;

/**
 * Ola 3: middleware de red de una sesión de solo lectura, el más interno (ve cada respuesta de Telegram antes de que mtcute decida esperar):
 * avisa con el evento `flood` de cada FLOOD_WAIT de más de 5 s. Las descargas lo esperan en silencio dentro de mtcute; así la página se entera.
 */
function floodWatch(lease: SessionLease): RpcMiddleware {
  return async (ctx, next) => {
    const result = await next(ctx);
    const rpc = result as { _?: string; errorMessage?: string } | null;
    const match = rpc?._ === "mt_rpc_error" ? FLOOD_WAIT_RE.exec(String(rpc.errorMessage)) : null;
    const retryAfterMs = match ? Number(match[1]) * 1000 : 0;
    if (retryAfterMs > FLOOD_REPORT_MIN_MS) scope.postMessage({ event: "flood", sessionId: lease.sessionId, botId: lease.botId, retryAfterMs });
    return result;
  };
}

/** Conecta un cliente MTProto con la clave temporal vinculada de `session` (ya validada) para `lease` y lo entrega a `install`. */
async function connectClient(
  session: InitializeCommand["session"],
  lease: SessionLease,
  primaryDcId: number,
  storage: MemoryStorage,
  install: (slot: ClientSlot) => void,
): Promise<void> {
  const started = Date.now();
  const expectedBot = String(session.expected_bot_id);
  const previousClient = current?.active.client ?? null;
  const generation = sessionGeneration;
  const nextCrypto = new WebCryptoProvider({ wasmInput: mtcuteWasmUrl });
  const next = new TelegramClient({
    apiId: Number(session.temp_api_id),
    apiHash: "",
    storage,
    crypto: nextCrypto,
    disableUpdates: false,
    // La consola del navegador no lleva avisos del transporte: nombran al proveedor y sus servidores.
    logLevel: 0,
    ...(lease.readOnly ? { network: { middlewares: [...networkMiddlewares.basic(), floodWatch(lease)] as never } } : {}),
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
    if (sessionGeneration !== generation || (current?.active.client ?? null) !== previousClient) {
      throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud Web transport session changed while connecting.");
    }
    install({ client: next, primaryDcId, pingRecovery });
  } catch (error) {
    pingRecovery?.();
    await next.destroy().catch(() => {});
    throw error;
  }
}

function requireConnected(): WorkerSession {
  if (!current) throw new WorkerTransportError("SESSION_INVALID", "Galer Cloud Web transport is not initialized.");
  return current;
}

function requireReady(): WorkerSession {
  const session = requireConnected();
  if (!session.verified) throw new WorkerTransportError("PEER_NOT_RESOLVED", "Galer Cloud vault peer is not ready.");
  return session;
}

/** El cajón que pide una lectura o un envío, si es del arriendo; si no, null y no se toca: nunca se lee ni se envía fuera de los cajones de la sesión. Compara el texto exacto. */
function drawerOf(lease: SessionLease, chatId: string): DrawerEntry | null {
  return lease.drawers.get(String(chatId)) ?? null;
}

async function verifyIdentity(): Promise<void> {
  const { staged, client, lease } = renewal.target();
  try {
    const self = await client.getMe();
    if (!self?.isBot || String(self.id) !== lease.botId) {
      throw new WorkerTransportError("SESSION_INVALID", "Temporary authorization resolved to the wrong transport identity.");
    }
    renewal.confirm(staged, "identityOk");
    playTrace("DIRECT_BACKGROUND_GET_ME_OK");
  } catch (error) {
    renewal.abandon(staged);
    playTrace("DIRECT_BACKGROUND_GET_ME_FAILED", { error_name: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}

/** Id del canal de Telegram de un chat (los chats de canal llevan el prefijo -100). */
function channelIdOf(chatId: number): number {
  return -(chatId + 1_000_000_000_000);
}

async function acquireVaultPeerForBot(active: TelegramClient, chatId: number): Promise<WebVaultPeerRef> {
  const channelId = channelIdOf(chatId);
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

const PEER_RESOLUTION_DEADLINE_MS = 25_000;

/**
 * Resuelve con `active` el peer del canal de un cajón y lo deja en la memoria de mtcute (la pista de la página si vale; si no, la regla del hash
 * cero de los bots, con reintentos acotados). Lo resuelto queda en `entry.peer`.
 */
async function resolveDrawerPeer(active: TelegramClient, entry: DrawerEntry): Promise<WebVaultPeerRef> {
  const { chat: chatId } = entry;
  const deadline = Date.now() + PEER_RESOLUTION_DEADLINE_MS;
  let resolved: WebVaultPeerRef | null = null;
  // A real mtcute client always exposes call(). With no persisted hint, use
  // Telegram's bot zero-hash rule immediately instead of depending on the
  // timing or contents of a membership update. Minimal test doubles without
  // call() retain the cached getChat path.
  const hint = entry.peer;
  let forceZeroHashDiscovery = !hint && typeof active.call === "function";
  if (hint) {
    try {
      const hinted = await active.getChat({
        _: "inputPeerChannel",
        channelId: hint.channelId,
        accessHash: new Long(hint.accessHash.low, hint.accessHash.high),
      });
      if (Number(hinted.id) !== chatId) throw new WorkerTransportError("SESSION_INVALID", "Cached vault peer belongs to another chat.");
      resolved = hint;
    } catch (error) {
      if (error instanceof WorkerTransportError) throw error;
      // A stale access hash is a peer bootstrap miss. Reacquire from the
      // membership update instead of treating it as a dead MTProto session.
      if (!(error instanceof MtPeerNotFoundError) && !/CHANNEL_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID/i.test(String(error))) throw error;
      entry.peer = null;
      forceZeroHashDiscovery = true;
    }
  }
  let attempt = 0;
  while (!resolved) {
    attempt += 1;
    try {
      if (forceZeroHashDiscovery) {
        resolved = await acquireVaultPeerForBot(active, chatId);
        continue;
      }
      const chat = await active.getChat(chatId);
      if (Number(chat.id) !== chatId) {
        throw new WorkerTransportError("SESSION_INVALID", "Vault verification resolved to another chat.");
      }
      const peer = await active.resolvePeer(chatId);
      if (peer._ !== "inputPeerChannel" || !peer.accessHash || peer.channelId !== channelIdOf(chatId)) {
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
  entry.peer = resolved;
  return resolved;
}

/** Peer del cajón listo para `active` (una resolución compartida por las lecturas simultáneas; un fallo se reintenta en la siguiente). */
function drawerReady(active: TelegramClient, entry: DrawerEntry, fresh = false): Promise<void> {
  if (!entry.ready || fresh) {
    const pending = resolveDrawerPeer(active, entry).then(() => {});
    entry.ready = pending;
    pending.catch(() => { if (entry.ready === pending) entry.ready = null; });
  }
  return entry.ready;
}

type DrawerList = Array<[string, DrawerEntry]>;
const peersOf = (drawers: DrawerList): WebTransportVerifiedPeers => drawers.flatMap(([chatId, entry]) => entry.peer ? [{ chatId, peer: entry.peer }] : []);

/**
 * Cajones de solo lectura (SEALED): se resuelven en segundo plano tras `verify`, sin retrasar el primer Play (una lectura comparte la resolución
 * en curso), y sus peers van a la página, que los recuerda por bot como los escribibles. Un fallo no se avisa: lo reintenta su primera lectura.
 */
function resolveSealedDrawers(active: TelegramClient, botId: string, sealed: DrawerList): void {
  if (!sealed.length) return;
  void Promise.allSettled(sealed.map(([, entry]) => drawerReady(active, entry))).then(() => {
    const peers = peersOf(sealed);
    if (peers.length) scope.postMessage({ event: "drawer-peers", botId, peers });
  });
}

/** Resuelve los cajones escribibles del arriendo con el cliente que se verifica y devuelve sus peers (la página los recuerda por bot). */
async function verifyReady(): Promise<WebTransportVerifiedPeers> {
  const { staged, client: active, lease } = renewal.target();
  try {
    const drawers: DrawerList = Array.from(lease.drawers);
    const writable = drawers.filter(([, entry]) => entry.writable);
    await Promise.all(writable.map(([, entry]) => drawerReady(active, entry, true)));
    // En una renovación del mismo bot, la caché de medios del cliente vigente sigue valiendo.
    if (staged) renewal.confirm(staged, "readyOk");
    else requireConnected().verified = true;
    playTrace("DIRECT_BACKGROUND_GET_CHAT_OK");
    // Solo lectura (visitante): cada cajón se resuelve en su primera lectura; resolverlos todos gastaría el cupo del bot VISITOR compartido.
    if (!lease.readOnly) resolveSealedDrawers(active, lease.botId, drawers.filter(([, entry]) => !entry.writable));
    return peersOf(writable);
  } catch (error) {
    renewal.abandon(staged);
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
// E78: progreso de las subidas por partes en curso (bot y random_id → file_id, partes confirmadas y SHA de lo cifrado). Vive en la memoria del Worker: sobrevive a la
// sustitución del cliente MTProto por renovación de clave y a un reintento del mismo envío; se pierde al recargar la página (entonces se empieza de nuevo).
const resumableUploads = new Map<string, ResumableUploadState>();
async function waitClientReady(timeoutMs = 90_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    // Con un relevo de cliente en curso, «listo» es el cliente que lo termina, no el que puede quedar inválido.
    await renewal.settle(Math.max(0, timeoutMs - (Date.now() - started)));
    try { requireReady(); return; } catch (error) { if (Date.now() - started > timeoutMs) throw error; await new Promise((resolve) => setTimeout(resolve, 250)); }
  }
}
async function saveBigFilePart(client: TelegramClient, args: { fileId: unknown; index: number; totalParts: number; bytes: Uint8Array }): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      client.call({ _: "upload.saveBigFilePart", fileId: args.fileId as Long, filePart: args.index, fileTotalParts: args.totalParts, bytes: args.bytes }, { kind: "upload" } as never),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT upload part")), 60_000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function catalogSend(requestId: string, input: Extract<WebTransportWorkerCommand, { op: "catalog_send" }>["input"]): Promise<WebTransportCatalogSendResult> {
  // Sesión de solo lectura (visitante): ningún envío, sin tocar Telegram.
  if (current?.readOnly) throw new DirectSendError({ kind: "PERMANENT", code: "ROUTE_MISSING", retryAfterMs: 0 });
  const session = requireReady();
  // Ticket de otro bot (el arriendo cambió con un relevo): sin efecto; quien envía pide un ticket nuevo, que el servidor ata al bot vigente.
  if (String(input.transportId) !== session.transportId) throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "SESSION_BOT_MISMATCH", retryAfterMs: 1_000 });
  // Solo a un cajón escribible del arriendo; nunca a otro destino por un valor mal formado.
  const writableChat = (lease: SessionLease): number | null => {
    const drawer = drawerOf(lease, input.chatId);
    return drawer?.writable ? drawer.chat : null;
  };
  const chat = writableChat(session);
  if (chat === null) throw new DirectSendError({ kind: "PERMANENT", code: "ROUTE_MISSING", retryAfterMs: 0 });
  // Tope sobre el tamaño CIFRADO (el que llega a Telegram); el núcleo comprueba que corresponde al archivo en claro.
  if (!(input.file instanceof Blob) || input.file.size <= 0 || !Number.isSafeInteger(input.size) || input.size > WEB_DIRECT_MAX_FILE_BYTES) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_INVALID", retryAfterMs: 0 });
  playTrace("WORKER_CATALOG_SEND_BEGIN", { bytes: input.size });
  // Todo el envío va por la sesión con la que empezó (su bot y su cajón, los del recibo) y con su cliente VIGENTE: durante una subida larga la
  // clave temporal puede renovarse y el cliente MTProto se sustituye. Si esa sesión ya no está (o un relevo cambió de bot), falla SIN efecto
  // (ni sube por otra ni llama a sendMedia) y quien envía reintenta (C7.8). El envío (único efecto) nunca empieza durante un relevo, y el
  // vínculo de una clave nueva espera a que termine (ver `renewal`).
  const sameSession = (): WorkerSession | null => {
    const now = current;
    return now?.verified && now.botId === session.botId && now.transportId === session.transportId && writableChat(now) === chat ? now : null;
  };
  const changed = () => new DirectSendError({ kind: "UPLOAD_FAILED", code: "SESSION_CHANGED", retryAfterMs: 5_000 });
  const uploadClient = async (): Promise<TelegramClient> => {
    await renewal.settle();
    const now = sameSession();
    if (!now) throw changed();
    return now.active.client;
  };
  // El núcleo trata cualquier fallo de sendMedia como incierto: el «sin efecto» de una sesión cambiada se devuelve tal cual.
  let sessionChanged: DirectSendError | null = null;
  const receipt = await runDirectSend({
    client: {
      uploadFile: async (params) => ((await uploadClient()) as unknown as DirectSendDeps["client"]).uploadFile(params),
      sendMedia: (target, media, params) => renewal.effect(() => {
        const now = sameSession();
        if (!now) throw (sessionChanged = changed());
        return (now.active.client as unknown as DirectSendDeps["client"]).sendMedia(target, media, params);
      }),
    },
    resumable: {
      savePart: async (args) => saveBigFilePart(await uploadClient(), args), waitReady: () => waitClientReady(),
      newFileId: () => { const bits = crypto.getRandomValues(new Int32Array(2)); return Long.fromBits(bits[0], bits[1], false); },
      // Las partes subidas son del bot que las subió: el progreso se guarda por bot y random_id.
      load: (randomId) => resumableUploads.get(`${session.botId}:${randomId}`) ?? null,
      save: (randomId, state) => {
        const key = `${session.botId}:${randomId}`;
        if (state) { resumableUploads.set(key, state); if (resumableUploads.size > 8) resumableUploads.delete(resumableUploads.keys().next().value as string); } else resumableUploads.delete(key);
      },
      makeInputFile: (state, fileName) => ({ _: "inputFileBig", id: state.fileId as Long, parts: state.totalParts, name: fileName }),
    },
    makeMedia: (uploaded, o) => InputMedia.document(uploaded as never, { fileName: o.fileName, fileMime: o.fileMime, fileSize: o.fileSize, caption: o.caption }),
    toLong: (decimal) => Long.fromString(decimal, false),
    chatId: chat,
    onProgress: (uploadedBytes, totalBytes) => scope.postMessage({ requestId, event: "progress", progress: { uploadedBytes, totalBytes } }),
  }, { file: input.file, filename: input.filename, mime: input.mime || "application/octet-stream", caption: input.caption, randomId: input.randomId, size: input.size, cipher: input.cipher })
    .catch((error: unknown) => { throw sessionChanged ?? error; });
  playTrace("WORKER_CATALOG_SEND_DONE", { bytes: input.size, message_id: receipt.messageId });
  return { ...receipt, senderId: session.botId, chatId: String(chat) };
}

// Sesión de hash de una lectura del catálogo: solo continúa si este trozo empieza justo donde terminó el anterior del mismo objeto.
function readHashSessionFor(input: WebTransportCatalogReadInput, object: string, cipherOffset: number): ReadHashSession | null {
  const id = input.hash?.session;
  if (!id) return null;
  const existing = readHashSessions.get(id);
  if (cipherOffset === 0) {
    const fresh: ReadHashSession = { hasher: new Sha256(), next: 0, object };
    readHashSessions.delete(id);
    readHashSessions.set(id, fresh);
    while (readHashSessions.size > MAX_READ_HASH_SESSIONS) readHashSessions.delete(readHashSessions.keys().next().value as string);
    return fresh;
  }
  if (existing && existing.next === cipherOffset && existing.object === object) return existing;
  readHashSessions.delete(id);
  return null;
}

// Para seguir una lectura tras la sustitución del cliente (renovación de la clave temporal o relevo de bot) sin devolver un error a la página.
const READ_REPLACEMENT_WAIT_MS = 20_000;
const MAX_READ_CLIENT_SWITCHES = 2;
// Sub-lecturas (getFile) de una lectura en vuelo a la vez (Ola 2, puerta G-ENC B-2; se revisa tras B-3).
const READ_SUBREADS_INFLIGHT = 8;
const SUBREAD_MAX_BYTES = 512 * 1024;
const MIB = 1024 * 1024;
const DOCUMENT_ID_RE = /^-?[0-9]{1,20}$/;

type SubRead = { pos: number; chunk: number; sub: number };
/**
 * Hallazgo E72 (proveedor real): upload.getFile exige que cada petición (limit) sea múltiplo de 4096, divisor de 1 MiB y no cruce un límite de
 * 1 MiB; mtcute además usa `limit` como posición final, no como longitud. Cada sub-lectura es UNA petición de tamaño potencia de dos (≤ 512 KiB)
 * que no cruza el límite; se acota con `fileSize = fin` (sin `limit`) para que mtcute no pida más trozos.
 */
function subReadPlan(offset: number, length: number): SubRead[] {
  const plan: SubRead[] = [];
  for (let got = 0; got < length;) {
    const pos = offset + got; const boundary = (Math.floor(pos / MIB) + 1) * MIB; const remain = length - got;
    let chunk = 4096; while (chunk < Math.min(SUBREAD_MAX_BYTES, remain)) chunk *= 2;
    while (chunk > 4096 && pos + chunk > boundary) chunk /= 2;
    const sub = Math.min(remain, chunk);
    plan.push({ pos, chunk, sub });
    got += sub;
  }
  return plan;
}

/** Rango cifrado (trozos enteros de BGE1) de una lectura, o TRANSFER_FAILED si el rango en claro no cumple el contrato. */
function cipherRangeOf(input: WebTransportCatalogReadInput) {
  const cipher = input.cipher;
  const plainSize = Number(cipher?.partPlainSize);
  const offset = Number(input.offset);
  const length = Number(input.length);
  const end = offset + length;
  const valid = Boolean(cipher && typeof cipher.key === "object" && cipher.key !== null && typeof cipher.keyId === "string") &&
    Number.isInteger(cipher.partIndex) && cipher.partIndex >= 0 && Number.isSafeInteger(plainSize) && plainSize > 0 &&
    Number(input.cipherSize) === cipherSizeOf(plainSize) &&
    Number.isSafeInteger(offset) && offset >= 0 && offset % PLAIN_CHUNK_BYTES === 0 && Number.isSafeInteger(length) && length > 0 &&
    end <= plainSize && (end % PLAIN_CHUNK_BYTES === 0 || end === plainSize);
  if (!valid) throw new WorkerTransportError("TRANSFER_FAILED", "Galer Cloud catalog read range is invalid.");
  const range = plainRangeToCipherRange(offset, length, plainSize);
  if (range.cipherLength > WEB_CATALOG_READ_MAX_BYTES) throw new WorkerTransportError("TRANSFER_FAILED", "Galer Cloud catalog read range is too large.");
  return range;
}

/** Fallos de BGE1: los de los bytes (etiqueta, truncado, de más, longitud) son DECRYPT_FAILED, permanente; el resto, de la petición. */
function readFailure(error: unknown): unknown {
  if (!(error instanceof CatalogCipherError)) return error;
  if (error.code === "BAD_INPUT" || error.code === "UNSUPPORTED") return new WorkerTransportError("TRANSFER_FAILED", error.message);
  return new WorkerTransportError("DECRYPT_FAILED", `Galer Cloud stored object failed its integrity check (${error.code}).`);
}

/** De dónde se lee: el cliente, el bot y el medio resuelto con ese bot. */
type ReadSource = { client: TelegramClient; botId: string; resolved: VaultMedia };

/** Medio de la lectura con el cliente y el arriendo dados: peer del cajón listo, mensaje resuelto y comprobado contra PostgreSQL. */
async function readSourceFor(lease: SessionLease, client: TelegramClient, input: WebTransportCatalogReadInput, messageId: number): Promise<ReadSource> {
  const drawer = drawerOf(lease, input.chatId);
  if (!drawer) throw new WorkerTransportError("MEDIA_UNAVAILABLE", "Galer Cloud object belongs to another storage chat.");
  await drawerReady(client, drawer).catch((error: unknown) => {
    if (error instanceof WorkerTransportError && error.code === "PEER_NOT_RESOLVED") throw new WorkerTransportError("PEER_NOT_RESOLVED", "Galer Cloud storage for this file is not reachable right now.");
    throw error;
  });
  const resolved = await mediaFor(client, lease.botId, drawer.chat, messageId);
  // Quien tiene la clave puede cifrar contenido válido: el mensaje tiene que ser el documento y el tamaño que fijó PostgreSQL.
  if (resolved.documentId !== input.documentId || resolved.cipherSize !== Number(input.cipherSize)) {
    throw new WorkerTransportError("MEDIA_MISMATCH", "Galer Cloud stored object does not match the catalog.");
  }
  return { client, botId: lease.botId, resolved };
}

// E70 (Direct B) + Ola 2 (BGE1): lectura de un rango EN CLARO de una parte cifrada. El rango se lleva a trozos enteros, sus bytes cifrados se
// piden con sub-lecturas en paralelo (hasta READ_SUBREADS_INFLIGHT) y cada respuesta entra EN ORDEN en el descifrador en una microtarea, después
// de pedir la siguiente (subtle.decrypt trabaja en el hilo que llama: solo descifra el Worker). El llamador (catalogDirectPort) encadena rangos.
// Con `hash`, el SHA-256 de los bytes cifrados recibidos se calcula aquí según llegan, en una sesión encadenada entre llamadas.
async function catalogRead(requestId: string, input: WebTransportCatalogReadInput): Promise<WebTransportCatalogReadResult> {
  const session = requireReady();
  const messageId = Number(input.messageId || 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || !DOCUMENT_ID_RE.test(String(input.documentId))) {
    throw new WorkerTransportError("MEDIA_UNAVAILABLE", "Galer Cloud object reference is invalid.");
  }
  const range = cipherRangeOf(input);
  const { cipher } = input;
  let source = await readSourceFor(session, session.active.client, input, messageId);
  // La resolución pudo cruzar una renovación de clave del mismo bot: se lee con el cliente vigente.
  if (current?.verified && current.botId === source.botId) source = { ...source, client: current.active.client };
  const hashSession = readHashSessionFor(input, `${input.chatId}:${messageId}:${input.documentId}`, range.cipherOffset);
  const controller = new AbortController();
  activeReads.set(requestId, controller);
  let received = 0;
  const heartbeat = () => scope.postMessage({ requestId, event: "read-progress", loadedBytes: received });
  // El hash se calcula sobre una copia del estado: si la lectura falla, la sesión queda como estaba y el reintento del mismo rango encaja.
  const hasher = hashSession ? hashSession.hasher.clone() : null;
  const decryptor = new CipherStreamDecryptor(cipher.key, cipher.keyId, cipher.partIndex, cipher.partPlainSize, Number(input.offset), Number(input.length));
  const out = new Uint8Array(range.keep);
  let at = 0;
  let failure: unknown = null;
  // Relevo de cliente a mitad de lectura (como mucho MAX_READ_CLIENT_SWITCHES por lectura): una sub-lectura que falla espera al cliente que lo
  // toma y se repite en él sin perder lo recibido; un solo cambio para todas las que fallan a la vez. Con otro bot, el medio se vuelve a resolver.
  let switches = 0;
  let switching: Promise<ReadSource | null> | null = null;
  const switchFrom = (failed: ReadSource): Promise<ReadSource | null> => {
    if (source !== failed) return Promise.resolve(source);
    switching ??= (async (): Promise<ReadSource | null> => {
      if (switches >= MAX_READ_CLIENT_SWITCHES) return null;
      switches += 1;
      const next = await renewal.after(failed.client, READ_REPLACEMENT_WAIT_MS);
      const now = current;
      if (!next || controller.signal.aborted || !now?.verified) return null;
      return now.botId === failed.botId ? { ...failed, client: next } : readSourceFor(now, next, input, messageId);
    })().then(
      replacement => { switching = null; if (replacement) source = replacement; return replacement; },
      error => { switching = null; throw error; },
    );
    return switching;
  };
  const fetchSub = async (x: SubRead): Promise<Uint8Array> => {
    for (let from = source; ;) {
      const bytes = new Uint8Array(x.sub);
      let got = 0;
      try {
        for await (const part of from.client.downloadAsIterable(from.resolved.media, { abortSignal: controller.signal, stallTimeout: 20_000, partSize: x.chunk / 1024, offset: x.pos, fileSize: x.pos + x.sub })) {
          const take = Math.min(part.byteLength, x.sub - got);
          if (take > 0) bytes.set(part.subarray(0, take), got);
          got += take;
          if (got >= x.sub) break;
        }
      } catch (error) {
        if (controller.signal.aborted) throw error;
        const next = await switchFrom(from);
        if (!next || controller.signal.aborted) throw error;
        from = next;
        continue;
      }
      if (got < x.sub) throw new WorkerTransportError("MEDIA_UNAVAILABLE", `Galer Cloud returned a short object (${got} of ${x.sub} bytes at ${x.pos}).`);
      received += got;
      heartbeat();
      return bytes;
    }
  };
  try {
    heartbeat();
    await withDataLane(async () => {
      heartbeat();
      const plan = subReadPlan(range.cipherOffset, range.cipherLength);
      const inflight: Array<Promise<Uint8Array> | null> = [];
      const launch = (consumed: number) => {
        while (inflight.length < plan.length && inflight.length < consumed + READ_SUBREADS_INFLIGHT) {
          const pending = fetchSub(plan[inflight.length]);
          pending.catch(() => {});
          inflight.push(pending);
        }
      };
      let decrypted: Promise<void> = Promise.resolve();
      launch(0);
      for (let index = 0; index < plan.length && failure === null; index += 1) {
        const bytes = await inflight[index]!;
        inflight[index] = null;
        launch(index + 1); // el getFile siguiente se pide ANTES de descifrar este
        hasher?.update(bytes);
        const opened = Promise.resolve().then(() => decryptor.push(bytes));
        opened.catch(error => { failure ??= error; controller.abort(); });
        decrypted = decrypted.then(() => opened).then(pieces => { for (const piece of pieces) { out.set(piece, at); at += piece.byteLength; } });
        decrypted.catch(() => {});
      }
      await decrypted;
      decryptor.finish();
    }, input.priority === "audio" ? "foreground" : "background");
    if (at !== range.keep) throw new WorkerTransportError("DECRYPT_FAILED", "Galer Cloud stored object ended early.");
    let sha256: string | undefined;
    if (hashSession && hasher) {
      const id = input.hash!.session;
      if (readHashSessions.get(id) === hashSession && hashSession.next === range.cipherOffset) {
        hashSession.hasher = hasher;
        hashSession.next = range.cipherOffset + range.cipherLength;
        if (input.hash!.final) {
          if (hashSession.next === Number(input.cipherSize)) sha256 = hasher.digestHex();
          readHashSessions.delete(id);
        }
      } else readHashSessions.delete(id);
    }
    return { buffer: out.buffer as ArrayBuffer, totalBytes: cipher.partPlainSize, ...(sha256 ? { sha256 } : {}) };
  } catch (error) {
    controller.abort(); // las sub-lecturas que siguen en vuelo no sirven ya
    throw readFailure(failure ?? error);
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
      await closeSession();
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
