import { getBeatGalerAuthToken, getResolvedCloudApiBase } from "../auth/webSession";
import { readWebCsrfToken } from "../auth/webSessionBootstrap";
import { getWebClientId } from "../../lib/webClientId";
import type { PreparedWebTempAuth } from "./webTempAuth";
import { bindLease, bindLeaseRenewal, checkLeaseRenewal, type LeaseBindOptions, type WebTransportSession, type WebTransportSessionPublic } from "./webTransportLease";

// Sesión Direct del DUEÑO (galería): la petición con su sesión web (bearer, CSRF y cookie). Arriendo, vínculo y relevo son de
// webTransportLease.ts, que comparte con el visitante de un enlace (src/share/shareTransport.ts).
export {
  isSessionLeaseInvalid,
  isTransientWebTempAuthError,
  type WebTransportSession,
  type WebTransportSessionPublic,
  type WebTransportTempAuthPublic,
} from "./webTransportLease";

const WEB_TRANSPORT_CONTROL_REQUEST_TIMEOUT_MS = 70_000;

async function transportRequest<T>(path: string, body: Record<string, unknown>, keepalive = false): Promise<T> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
  const csrf = readWebCsrfToken();
  if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEB_TRANSPORT_CONTROL_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${getResolvedCloudApiBase()}${path}`, {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify(webTransportRequestBody(body)),
      signal: controller.signal,
      ...(keepalive ? { keepalive } : {}),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload?.error || `Galer Cloud HTTP ${response.status}`), { status: response.status, code: typeof payload?.code === "string" ? payload.code : null });
    return payload as T;
  } catch (error) {
    if ((error as { name?: string } | null)?.name === "AbortError") {
      throw new Error("Galer Cloud transport control request timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * E70: solicitud de control del plano directo del catálogo (mismo bearer, CSRF y tiempo de espera que las rutas de sesión). `keepalive`: la
 * petición llega aunque la página se cierre (soltar el arriendo al salir).
 */
export function catalogDirectControlRequest<T>(path: string, body: Record<string, unknown>, { keepalive = false }: { keepalive?: boolean } = {}): Promise<T> { return transportRequest<T>(path, body, keepalive); }

export function webTransportRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, beatgalerUserId: getWebClientId() };
}

/**
 * E70 (Direct B): el catálogo vincula una clave temporal propia a la sesión reservada en `startPath` (sin lease legacy ni INDEX).
 * `prepareTempAuth`: dónde corre el handshake de la clave temporal (el Worker de datos, para no bloquear la página).
 */
export interface TemporarySessionOptions {
  startPath: string;
  prepareTempAuth: (dcId: number) => Promise<PreparedWebTempAuth>;
}

/** Las peticiones del dueño van a `startPath` con su sesión; el vínculo de una clave nombra además la instalación del navegador. */
function ownerLeaseOptions({ startPath, prepareTempAuth }: TemporarySessionOptions): LeaseBindOptions {
  return {
    prepareTempAuth,
    request: body => transportRequest(startPath, body.tempAuthMetadata ? { ...body, browserClientId: getWebClientId() } : body),
  };
}

/** Creates and binds a fresh, memory-only temporary MTProto authorization to an already reserved lease. */
export async function bindWebTransportSession(bootstrap: WebTransportSessionPublic, options: TemporarySessionOptions): Promise<WebTransportSession> {
  return bindLease(bootstrap, ownerLeaseOptions(options));
}

/**
 * Renovación: comprueba el arriendo (`{sessionId}`) y vincula una clave nueva al que devuelva el servidor. Si el bot dejó de ser elegible, el
 * servidor da un arriendo nuevo con `handover`; se acepta solo si sustituye a ESTA sesión. Cualquier otro cambio de arriendo se rechaza.
 */
export async function renewWebTransportSession(session: WebTransportSession, options: TemporarySessionOptions): Promise<WebTransportSession> {
  const lease = ownerLeaseOptions(options);
  return bindLeaseRenewal(await checkLeaseRenewal(session, lease), lease);
}
