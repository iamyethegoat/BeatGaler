// E70 — Direct B (Web): tipos y fachada LIGERA del puerto navegador ↔ Telegram.
// Este módulo no importa mtcute, el Worker ni el control de sesión: catalogTransfer y catalogMediaClient solo lo conocen a él, de modo que la
// Gallery no paga ningún coste de arranque. La implementación real (catalogDirectPort.ts) se carga con `import()` en el primer uso.

/**
 * Ola 2 (BGE1): clave y parte de una lectura o un envío. La CryptoKey no es exportable y viaja en cada mensaje al Worker, que no guarda claves.
 * `partIndex` es el `part_index` del catálogo (un mensaje de Telegram del slot) y `partPlainSize`, sus bytes en claro.
 */
export interface DirectCipher { key: CryptoKey; keyId: string; partIndex: number; partPlainSize: number }
/**
 * Clave de un envío. `declaredSha256`: SHA-256 de los bytes cifrados que fijó el servidor; si lo subido no coincide, no se envía
 * (PART_BYTES_MISMATCH). `plainPartSha256s`: SHA-256 en claro de cada parte de subida (UPLOAD_PART_PLAIN_BYTES), de la misma pasada que fijó
 * lo declarado; cada parte se compara ANTES de cifrarla: si el archivo cambió, ni se cifra ni se sube.
 */
export type DirectSendCipher = DirectCipher & { declaredSha256: string; plainPartSha256s: readonly string[] };
export interface DirectSendRequest {
  /** Datos EN CLARO: el Worker los cifra con `cipher` mientras sube. */
  blob: Blob;
  filename: string;
  mime: string;
  caption: string;
  randomId: string;
  chatId: string;
  /** Bot del ticket (`transport_bots.id`). Si ya no es el del arriendo vigente, el Worker falla sin efecto (SESSION_BOT_MISMATCH). */
  transportId: string;
  /** Tamaño cifrado (= cipherSizeOf(blob.size)). */
  size: number;
  cipher: DirectSendCipher;
}
export interface DirectSendResult { messageId: number; documentId: string | null; /** Cifrado. */ size: number; senderId: string; chatId: string }
/** Objeto guardado: `documentId` y `size` (cifrado) los fija PostgreSQL; si el mensaje no coincide, MEDIA_MISMATCH. */
export interface DirectReadRef { chatId: string; messageId: number; documentId: string; size: number; mime?: string | null; cipher: DirectCipher }
/**
 * Prioridad de una lectura en el plano de datos. "audio": lo que el usuario va a oír ya (reproducción, siguiente pista); pasa delante de
 * las lecturas de fondo y tiene carriles reservados. "background" (por defecto): portadas, prefijos, precargas; nunca ocupa todos los carriles.
 */
export type DirectReadPriority = "audio" | "background";
export interface DirectReadOptions {
  /** Rango EN CLARO dentro de la parte. Cualquier rango vale; leer trozos enteros (múltiplos de 65.520) no desperdicia bytes. */
  offset?: number;
  length?: number;
  /** SHA-256 de los bytes CIFRADOS recibidos; solo para la parte entera leída desde 0. */
  hash?: boolean;
  signal?: AbortSignal;
  /** Por defecto "background". Ver DirectReadPriority. */
  priority?: DirectReadPriority;
}
export interface DirectReadResult {
  /** Datos en claro, ya autenticados (GCM). */
  blob: Blob;
  /** SHA-256 de los bytes CIFRADOS realmente recibidos (solo si se pidió y se leyó la parte completa); si no, null. */
  sha256: string | null;
  /**
   * Los mismos datos sin pasar por Blob, cuando la lectura llegó en un solo trozo (≤ 16 MiB cifrados): quien necesite un Uint8Array los usa
   * directamente (sin `blob.arrayBuffer()`, que copia). Solo lectura. Ausente en lecturas de varios trozos.
   */
  bytes?: Uint8Array;
}
/** Arriendo Direct vigente: el ticket de envío lo nombra y el servidor ata la parte a su bot. */
export interface DirectLease { sessionId: string; transportId: string }
export type DirectUnavailableReason = "UNSUPPORTED" | "SESSION" | "CLOSED";

export class DirectUnavailableError extends Error {
  constructor(readonly reason: DirectUnavailableReason, message?: string) { super(message ?? `direct transport unavailable (${reason})`); this.name = "DirectUnavailableError"; }
}

/**
 * Espera máxima a la sesión Direct ANTES de iniciar una operación. E77: Direct B es el ÚNICO transporte de archivos; si la sesión no está lista
 * en el plazo, la operación falla con un error claro (DIRECT_UNAVAILABLE) y sin efectos: nunca se usa el Cloud para mover bytes. La apertura
 * sigue en segundo plano y jamás se interrumpe una transferencia ya iniciada. Sin `maxWaitMs` espera la apertura completa.
 */
export interface DirectReadyOptions { maxWaitMs?: number }
/** Plazo de una apertura de sesión Direct (reserva, clave temporal, conexión y verificación). Pasado, la apertura falla. */
export const DIRECT_OPEN_TIMEOUT_MS = 25_000;
// La espera de una lectura cubre una apertura completa: nunca se rinde antes de que la propia apertura acabe (bien o mal).
export const DIRECT_WAIT = Object.freeze({ readMs: DIRECT_OPEN_TIMEOUT_MS, sendMs: 30_000 });
// Margen para cargar el módulo del transporte antes de que empiece la apertura (fachada diferida).
const DIRECT_LOAD_SLACK_MS = 5_000;
export const DIRECT_UNAVAILABLE_MESSAGE = "Couldn't connect to Galer Cloud from this browser. Check your connection and try again; nothing was transferred.";
const LATE = Symbol("late");
/** Resuelve con el valor de `p` o con LATE si pasa `ms`; no cancela `p`. */
export function settleWithin<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return new Promise<T | typeof LATE>((resolve, reject) => {
    const timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
export const isLate = (v: unknown): v is typeof LATE => v === LATE;

export interface DirectPort {
  /** true si hay sesión Direct verificada para el vault; false → la operación no puede hacerse ahora (sin efectos externos previos). */
  ready(signal?: AbortSignal, options?: DirectReadyOptions): Promise<boolean>;
  send(input: DirectSendRequest, options?: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void }): Promise<DirectSendResult>;
  read(ref: DirectReadRef, options?: DirectReadOptions): Promise<DirectReadResult>;
  /** Arriendo de la sesión abierta, o null sin sesión. */
  lease(): DirectLease | null;
  /**
   * El servidor ya no reconoce el arriendo `sessionId` (SESSION_LEASE_INVALID: soltado, caducado o de otra pestaña): si sigue siendo el de
   * la sesión abierta, se deja y se abre otra sesión (arriendo nuevo). true si hay sesión lista. Solo los puertos con sesión propia lo tienen.
   */
  reopen?(sessionId: string, signal?: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
}

export function directEnvironmentSupported(): boolean {
  return typeof Worker === "function" && typeof WebSocket === "function" && typeof WebAssembly === "object";
}

/**
 * Fachada que difiere la carga del transporte real hasta que haga falta (y solo si el servidor anuncia el plano directo).
 * E73: una sola carga y una sola apertura compartidas por todos los llamadores (preconexión, subida, lectura, prefijos). La apertura, su plazo
 * (DIRECT_OPEN_TIMEOUT_MS) y la espera tras un fallo viven en el puerto real: una espera acotada nunca dura más que la apertura en curso
 * (cada rango de un streaming termina cuando ella termina, no paga el plazo entero otra vez) ni se rinde antes de tiempo si la apertura
 * aún puede acabar dentro de su propio plazo.
 */
export function createLazyDirectPort({ enabled, load }: { enabled: () => boolean; load: () => Promise<DirectPort> }): DirectPort {
  let real: Promise<DirectPort> | null = null;
  let loaded: DirectPort | null = null; // el puerto ya cargado: `lease()` es síncrono
  const port = (): Promise<DirectPort> => {
    if (real) return real;
    const loading = load();
    real = loading;
    loading.then((p) => { if (real === loading) loaded = p; }, () => { if (real === loading) real = null; }); // una carga fallida se reintenta en la siguiente llamada
    return loading;
  };
  return Object.freeze({
    async ready(signal?: AbortSignal, options?: DirectReadyOptions) {
      if (!enabled() || !directEnvironmentSupported()) return false;
      if (signal?.aborted) throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
      const started = Date.now();
      const budget = options?.maxWaitMs;
      const opened = (async () => {
        try {
          const loaded = await port();
          // La carga del módulo cuenta contra la espera; el resto se le pasa al puerto real.
          return await loaded.ready(signal, budget == null ? undefined : { maxWaitMs: Math.max(0, budget - (Date.now() - started)) });
        } catch (error) {
          if (signal?.aborted) throw error;
          return false;
        }
      })();
      if (budget == null) return opened;
      void opened.catch(() => {});
      const settled = await settleWithin(opened, Math.min(budget, DIRECT_OPEN_TIMEOUT_MS + DIRECT_LOAD_SLACK_MS));
      return isLate(settled) ? false : settled;
    },
    async send(input: DirectSendRequest, options?: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void }) { return (await port()).send(input, options); },
    async read(ref: DirectReadRef, options?: DirectReadOptions) { return (await port()).read(ref, options); },
    lease: () => loaded?.lease() ?? null,
    async reopen(sessionId: string, signal?: AbortSignal) { return (await loaded?.reopen?.(sessionId, signal)) ?? false; },
    async close() { const p = real; real = null; loaded = null; if (p) await (await p.catch(() => null))?.close().catch(() => {}); },
  });
}
