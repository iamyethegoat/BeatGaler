// Doble de `@mtcute/web` y arnés del Worker de datos real (webTransport.worker.ts) para las pruebas de comportamiento del Worker.
// Montaje: vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);
// Cada TelegramClient tiene su propia conexión principal (DC 2) y su sesión MTProto; `fake.setup` permite a cada prueba sustituir métodos
// (espías compartidos, compuertas) de cada cliente nuevo antes de que el Worker lo use.
import { expect, vi } from "vitest";

export class FakeLong {
  constructor(public low: number, public high: number, public unsigned = false) {}
  static fromString(decimal: string, unsigned: boolean): FakeLong {
    const value = BigInt(decimal);
    return new FakeLong(Number(BigInt.asIntN(32, value)), Number(BigInt.asIntN(32, value >> 32n)), unsigned);
  }
}

export class MtPeerNotFoundError extends Error {}

export class SessionConnection {
  params: any = { isMainConnection: true, isMainDcConnection: true, dc: { id: 2 } };
  _salts = { currentSalt: new FakeLong(0, 0, false) };
  /** Estado de la sesión en el momento de `connect()` (lo que el gancho de la sesión vinculada dejó aplicado). */
  connectSnapshot: any = null;
  _session: any = {
    initConnectionCalled: false,
    _sessionId: new FakeLong(1, 2, false),
    _seqNo: 0,
    _lastMessageId: new FakeLong(0, 0, false),
    _timeOffset: 0,
    queuedAcks: [],
    recentOutgoingMsgIds: new Set(),
    recentIncomingMsgIds: new Set(),
    lastSessionCreatedUid: new FakeLong(0, 0, false),
    resetState() {
      this._sessionId = new FakeLong(9, 9, false);
      this._seqNo = 0;
      this._lastMessageId = new FakeLong(0, 0, false);
      this.initConnectionCalled = false;
    },
  };
  connect(): void {
    const session = this._session;
    this.connectSnapshot = {
      low: session._sessionId.low,
      high: session._sessionId.high,
      unsigned: session._sessionId.unsigned,
      seqNo: session._seqNo,
      lastMessageId: session._lastMessageId,
      timeOffset: session._timeOffset,
      serverSalt: this._salts.currentSalt,
      queuedAcks: [...session.queuedAcks],
      initConnectionCalled: session.initConnectionCalled,
    };
  }
}

export const AUDIO_BYTES = 200_000;

/** Mensajes de un cajón con un audio cada uno; el documento de Telegram del mensaje N es el N (`raw.id`). */
export function vaultMessages(ids: number[], fileSize = AUDIO_BYTES): any[] {
  return ids.map(id => ({ id, text: "", media: { type: "audio", mimeType: "audio/mpeg", fileSize, messageId: id, raw: { id } } }));
}

export class TelegramClient {
  readonly options: any;
  readonly storage: unknown;
  readonly connection = new SessionConnection();
  readonly mt: any;
  destroyed = false;
  importSession = vi.fn(async (_session: unknown, _force?: boolean) => undefined);
  connect = vi.fn(async () => { this.connection.connect(); });
  startUpdatesLoop = vi.fn(async () => undefined);
  destroy = vi.fn(async () => { this.destroyed = true; });
  getMe = vi.fn(async (): Promise<any> => ({ id: 4242, isBot: true }));
  getChat = vi.fn(async (_peer?: unknown): Promise<any> => ({ id: -1001234567890 }));
  resolvePeer = vi.fn(async (_peer?: unknown): Promise<any> => ({ _: "inputPeerChannel", channelId: 1234567890, accessHash: new FakeLong(42, 0) }));
  getMessages = vi.fn(async (_chat: unknown, ids: number[]): Promise<any[]> => vaultMessages(ids));
  [method: string]: any;

  constructor(options: any) {
    this.options = options;
    this.storage = options?.storage;
    // Como en mtcute: las conexiones del cliente llevan su proveedor criptográfico en `params.crypto` (el gancho de la sesión vinculada lo usa).
    this.connection.params.crypto = options?.crypto;
    this.mt = { network: { _dcConnections: new Map([[2, { main: { _connections: [this.connection] } }]]) } };
    fake.clients.push(this);
    fake.setup?.(this);
  }
}

export const fake = {
  /** Clientes creados por el Worker, en orden. */
  clients: [] as TelegramClient[],
  /** Se llama con cada cliente nuevo, antes de que el Worker lo use. */
  setup: null as ((client: TelegramClient) => void) | null,
  lastClient: (): TelegramClient => fake.clients[fake.clients.length - 1],
};

export const mtcuteModule = {
  TelegramClient,
  Long: FakeLong,
  SessionConnection,
  MtPeerNotFoundError,
  WebCryptoProvider: class { constructor(public readonly options: unknown) {} },
  MemoryStorage: class {},
  InputMedia: { document: (file: unknown, options: object) => ({ type: "document", file, ...options }) },
  /** Middlewares de red por defecto de mtcute (las sesiones de solo lectura añaden la suya detrás). */
  networkMiddlewares: { basic: () => [fakeBasicMiddleware] },
};

/** El middleware por defecto del doble: deja pasar la petición. */
export const fakeBasicMiddleware = (ctx: unknown, next: (ctx: unknown) => Promise<unknown>) => next(ctx);

export const long = (low: number, high = 0) => ({ low, high, unsigned: false });

/** Cajón escribible de la sesión de prueba. */
export const DRAWER_CHAT = "-1001234567890";

/** Sesión temporal vinculada válida (lo que la página manda en `initialize`): un arriendo del bot 4242 con un cajón escribible. */
export function boundSession(overrides: Record<string, unknown> = {}) {
  return {
    session_id: "ds-00000000-0000-4000-8000-000000000001",
    transport_id: "tb-4242",
    drawers: [{ chatId: DRAWER_CHAT, writable: true, peer: null }] as Array<{ chatId: string; writable: boolean; peer: unknown }>,
    transport_user_id: "4242",
    expected_bot_id: "4242",
    temp_api_id: 12345,
    temp_auth_key: new Uint8Array(256).fill(7),
    temp_session_id: long(123456, 789),
    temp_session_state: {
      seqNo: 2,
      lastMessageId: long(333, 444),
      timeOffset: 5,
      serverSalt: long(55, 66),
      queuedAcks: [] as ReturnType<typeof long>[],
      bindMsgId: long(111, 222),
      lastSessionCreatedUid: long(0, 0),
    },
    temp_primary_dcs: { main: { id: 2 } } as Record<string, { id: number }>,
    ...overrides,
  };
}

// ---------- Worker real en el hilo de la prueba ----------
/** Todo lo que el Worker publica (postMessage), en orden. */
export const posted: any[] = [];
const transfers = new WeakMap<object, unknown[]>();
const originalOnMessage = globalThis.onmessage;

/** Carga el Worker real; `onPost` ve cada mensaje publicado (p. ej. para hacer de página). */
export async function loadWorker(onPost?: (message: any) => void): Promise<void> {
  vi.stubGlobal("postMessage", (message: any, transfer?: unknown[]) => {
    posted.push(message);
    if (transfer?.length) transfers.set(message, transfer);
    onPost?.(message);
  });
  await import("../../src/features/cloud/webTransport.worker");
}

export function unloadWorker(): void {
  globalThis.onmessage = originalOnMessage;
  vi.unstubAllGlobals();
}

export function dispatch(data: any): void {
  (globalThis.onmessage as any)?.({ data });
}

/** Respuesta final (ok/error) a una petición, si ya llegó. */
export function responseOf(requestId: string): any {
  return posted.findLast(message => message.requestId === requestId && "ok" in message);
}

/** Búferes transferidos (no copiados) con un mensaje publicado. */
export function transferOf(message: object): unknown[] {
  return transfers.get(message) ?? [];
}

export async function awaitResponse(requestId: string, timeout = 1000): Promise<any> {
  await vi.waitFor(() => expect(responseOf(requestId)).toBeTruthy(), { timeout });
  return responseOf(requestId);
}

/** Manda una orden al Worker y espera su respuesta final. */
export async function request(data: any, timeout = 1000): Promise<any> {
  dispatch(data);
  return awaitResponse(data.requestId, timeout);
}
