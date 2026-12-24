// API pública de los enlaces (`/share/v1`, contrato §3.3 de la Ola 3): sin sesión ni cookie. El visitante es un secreto por pestaña
// que viaja en el cuerpo; el token, solo en el cuerpo de un POST (nunca en la URL de la petición). Solo tipos de otros módulos:
// esta entrada no arrastra la galería, `webSession` ni `webFetchBoundary`.
import type { MediaEncryption, MediaAccess } from "../features/library/catalog/catalogMediaClient";
import type { WebTransportSessionPublic } from "../features/cloud/webTransportSession";
import type { PreparedWebTempAuth } from "../features/cloud/webTempAuth";

import { readWebCsrfToken } from "../lib/webCsrfToken";
import type { ReportInput, SubmitReport } from "../features/moderation/reportForm";

export type ShareKind = "PACK" | "LINK";
/** Un visitante solo pide el MP3 y su portada (stems y proyecto, solo con una compra). */
export type ShareSlot = "MASTER" | "ARTWORK";
/** Lo que puede entregar una compra (features/store): además, el WAV y los stems (`FILES:n`) y el proyecto. */
export type MediaSlot = ShareSlot | "PROJECT" | `FILES:${number}`;

export interface ShareFile { slot: ShareSlot; filename: string; mime: string; plainSize: number }
export interface ShareBeat {
  beatId: string; name: string; bpm: number | null; key: string | null; color: string | null; color2: string | null; hasArtwork: boolean;
  files: ShareFile[];
}
export interface SharePage { ownerId?: string; kind: ShareKind; /** LINK: el nombre del beat. */ title: string; ownerName: string | null; expiresAt: string | null; beats: ShareBeat[] }
/** `media.toAccessDto` sin `epoch` ni `revisionLibrary`; `cacheKey = keyId:revision`. La clave llega en base64url. */
export type ShareMediaAccess = Omit<MediaAccess, "encryption" | "epoch" | "revisionLibrary"> & { encryption: MediaEncryption<string> | null };
export interface ShareAccessItem { beatId: string; slot: MediaSlot; /** null = no disponible. */ access: ShareMediaAccess | null }
export interface ShareOpen {
  page: SharePage;
  /** Arriendo VISITOR en RESERVED; null si el servidor está ocupado (entonces llega `sessionRetryAfterMs`). */
  session: WebTransportSessionPublic | null;
  sessionRetryAfterMs?: number;
  /** MASTER del primer beat y ARTWORK de los 12 primeros con portada. */
  prefetch: ShareAccessItem[];
}

const TOKEN_PATH_RE = /^\/([pl])\/([A-Za-z0-9_-]{22})\/?$/;
const VISITOR_KEY = "bg:share-visitor:v1";
const VISITOR_RE = /^[A-Za-z0-9_-]{43}$/;
const API_BASE = "/beatgaler-api/share/v1";

/** `/p/<token>` (pack) o `/l/<token>` (enlace de un beat); cualquier otra ruta no es un enlace. */
export function parseSharePath(pathname: string): { kind: ShareKind; token: string } | null {
  const match = TOKEN_PATH_RE.exec(pathname);
  return match ? { kind: match[1] === "p" ? "PACK" : "LINK", token: match[2] } : null;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let memoryVisitor: string | null = null;
/** 32 bytes aleatorios por pestaña (`sessionStorage`); sin almacenamiento, en memoria. */
export function shareVisitor(storage: Pick<Storage, "getItem" | "setItem"> | null = safeSessionStorage()): string {
  try {
    const stored = storage?.getItem(VISITOR_KEY);
    if (stored && VISITOR_RE.test(stored)) return stored;
  } catch { /* almacenamiento bloqueado: queda en memoria */ }
  memoryVisitor ??= base64url(crypto.getRandomValues(new Uint8Array(32)));
  try { storage?.setItem(VISITOR_KEY, memoryVisitor); } catch { /* queda en memoria */ }
  return memoryVisitor;
}
function safeSessionStorage(): Storage | null {
  try { return typeof sessionStorage === "undefined" ? null : sessionStorage; } catch { return null; }
}

export class ShareApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterMs: number | null = null, readonly detail: Record<string, unknown> = {}) {
    super(code);
    this.name = "ShareApiError";
  }
}
export const isShareNotFound = (error: unknown) => error instanceof ShareApiError && error.status === 404;

export interface ShareApi {
  reportContent: SubmitReport;
  open(): Promise<ShareOpen>;
  /** Sin `sessionId`: reserva. Con `sessionId`: renueva (el mismo arriendo o relevo). Con `tempAuthMetadata`: vincula. */
  session(input?: { sessionId?: string; tempAuthMetadata?: PreparedWebTempAuth["metadata"]; rebind?: boolean }): Promise<WebTransportSessionPublic>;
  stop(sessionId: string): Promise<{ released: boolean }>;
  report(sessionId: string, retryAfterMs: number): Promise<{ accepted: boolean }>;
  access(items: { beatId: string; slot: MediaSlot }[]): Promise<{ items: ShareAccessItem[] }>;
  played(beatId: string): Promise<{ counted: boolean }>;
  /** Tras terminar una descarga: cuenta solo si la puerta deja descargar ese beat. */
  downloaded(beatId: string): Promise<{ counted: boolean }>;
}

/** Cliente de un enlace: el token y el visitante van en cada cuerpo; sin credenciales del navegador. */
export function createShareApi({ token, visitor = shareVisitor(), fetchImpl = (...args) => fetch(...args) }: {
  token: string; visitor?: string; fetchImpl?: typeof fetch;
}): ShareApi {
  async function post<T>(path: string, body: Record<string, unknown>, keepalive = false): Promise<T> {
    const response = await fetchImpl(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-BeatGaler-Share": "1" },
      body: JSON.stringify({ ...body, visitor }),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      ...(keepalive ? { keepalive } : {}),
    });
    const payload = await response.json().catch(() => null);
    if (response.ok && payload) return payload as T;
    const retryAfterS = Number(response.headers.get("Retry-After"));
    throw new ShareApiError(response.status, typeof payload?.code === "string" ? payload.code : "UNAVAILABLE",
      Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS * 1000 : null,
      payload?.detail && typeof payload.detail === "object" ? payload.detail : {});
  }
  async function reportContent(input: ReportInput, key: string) {
    const csrf = readWebCsrfToken();
    const response = await fetchImpl("/beatgaler-api/catalog/v1/public/reports", {
      method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "X-BeatGaler-Client": "web", "Idempotency-Key": key, ...(csrf ? { "X-BeatGaler-CSRF": csrf } : {}) },
      body: JSON.stringify(input), signal: AbortSignal.timeout(20_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new ShareApiError(response.status, payload?.code ?? "UNAVAILABLE", null, payload?.detail ?? {});
    return payload;
  }
  return {
    reportContent,
    open: () => post("/open", { token }),
    session: (input = {}) => post("/session", { token, ...input }),
    // Se manda también al cerrar la página: `keepalive` deja que llegue.
    stop: sessionId => post("/session/stop", { sessionId }, true),
    report: (sessionId, retryAfterMs) => post("/session/report", { token, sessionId, code: "FLOOD_WAIT", retryAfterMs }),
    access: items => post("/access", { token, items }),
    played: beatId => post("/played", { token, beatId }),
    downloaded: beatId => post("/downloaded", { token, beatId }),
  };
}
