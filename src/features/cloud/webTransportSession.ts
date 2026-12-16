import { observePlayStep } from "../playback/playTrace";
import { getBeatGalerAuthToken, getResolvedCloudApiBase } from "../auth/webSession";
import { readWebCsrfToken } from "../auth/webSessionBootstrap";
import { getWebClientId } from "../../lib/webClientId";
// Solo tipos: el handshake (mtcute) corre en el Worker de datos; esta ruta no arrastra mtcute al hilo de la página.
import type {
  PreparedWebTempAuth,
  TempAuthBinding,
  TempAuthLongJson,
  TempAuthSessionState,
} from "./webTempAuth";

export interface WebTransportTempAuthPublic {
  version: 1;
  dc_id: number;
  api_id: number;
  expected_bot_id: string;
  expires_at: number | null;
  binding: TempAuthBinding | null;
}

export interface WebTransportSessionPublic {
  ok?: boolean;
  mode: "galer-direct-temp-mtproto";
  session_id: string;
  user_id?: string | null;
  transport_id: string;
  transport_user_id: string | null;
  transport_username: string | null;
  chat_id: string;
  resolver_chat_id: string | null;
  generation: number;
  credential_version: number;
  heartbeat_interval_ms: number;
  heartbeat_timeout_ms: number;
  token_rotation_enabled: boolean;
  lease_state?: "ASSIGNING" | "ACTIVE" | "STOPPING" | null;
  temp_auth_required: boolean;
  temp_auth: WebTransportTempAuthPublic;
}

export interface WebTransportSession extends WebTransportSessionPublic {
  temp_auth_required: false;
  temp_auth: WebTransportTempAuthPublic & {
    expires_at: number;
    binding: TempAuthBinding;
  };
  /** Client-generated temporary key. It is never serialized back to Galer Cloud. */
  temp_auth_key: Uint8Array;
  /** MTProto session id that the temporary key was cryptographically bound to. */
  temp_session_id: TempAuthLongJson;
  /** MTProto counters/salt/ACK state needed to continue the bound session in the Worker. */
  temp_session_state: TempAuthSessionState;
  temp_primary_dcs: unknown;
}

const TEMP_AUTH_TRANSIENT_MAX_ATTEMPTS = 2;
const WEB_TRANSPORT_CONTROL_REQUEST_TIMEOUT_MS = 70_000;

export function isTransientWebTempAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /invalid nonce hash from server/i.test(message);
}

async function transportRequest<T>(path: string, body: Record<string, unknown>): Promise<T> {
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
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || `Galer Cloud HTTP ${response.status}`);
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

/** E70: solicitud de control del plano directo del catálogo (mismo bearer, CSRF y tiempo de espera que las rutas de sesión). */
export function catalogDirectControlRequest<T>(path: string, body: Record<string, unknown>): Promise<T> { return transportRequest<T>(path, body); }

export function webTransportRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, beatgalerUserId: getWebClientId() };
}

function assertNoPermanentCredentials(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of ["bot_token", "telegram_api_id", "telegram_api_hash", "api_hash", "credential_envelope"]) {
    if (serialized.includes(`\"${forbidden}\"`)) {
      throw new Error("Galer Cloud refused an unsafe transport credential response.");
    }
  }
}

function validateBootstrap(response: WebTransportSessionPublic): WebTransportSessionPublic {
  assertNoPermanentCredentials(response);
  if (response?.mode !== "galer-direct-temp-mtproto") {
    throw new Error("Galer Cloud returned an unsupported Direct transport mode.");
  }
  const dcId = Number(response?.temp_auth?.dc_id || 0);
  const apiId = Number(response?.temp_auth?.api_id || 0);
  if (
    !Number.isInteger(dcId) || dcId < 1 || dcId > 5 ||
    !Number.isInteger(apiId) || apiId <= 0 ||
    !response?.temp_auth?.expected_bot_id
  ) {
    throw new Error("Galer Cloud returned incomplete temporary authorization metadata.");
  }
  return response;
}

/**
 * E70 (Direct B): el catálogo vincula una clave temporal propia a la sesión reservada en `startPath` (sin lease legacy ni INDEX).
 * `prepareTempAuth`: dónde corre el handshake de la clave temporal (el Worker de datos, para no bloquear la página).
 */
export interface TemporarySessionOptions {
  startPath: string;
  prepareTempAuth: (dcId: number) => Promise<PreparedWebTempAuth>;
}

/** Vincula a `lease` una clave temporal nueva generada en el navegador (apertura o renovación) y reintenta los fallos transitorios del handshake. */
async function bindTemporarySession(
  lease: Pick<WebTransportSessionPublic, "session_id" | "generation" | "transport_id" | "temp_auth">,
  options: TemporarySessionOptions,
  renewal: boolean,
): Promise<WebTransportSession> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= TEMP_AUTH_TRANSIENT_MAX_ATTEMPTS; attempt += 1) {
    let prepared: PreparedWebTempAuth | null = null;
    try {
      prepared = await observePlayStep("TEMP_AUTH_PREPARE", () => options.prepareTempAuth(lease.temp_auth.dc_id), renewal ? { attempt, renewal } : { attempt });
      const response = validateBootstrap(await transportRequest<WebTransportSessionPublic>(options.startPath, {
        browserClientId: getWebClientId(),
        tempAuthMetadata: prepared.metadata,
      }));
      if (
        response.session_id !== lease.session_id ||
        response.generation !== lease.generation ||
        response.transport_id !== lease.transport_id ||
        response.temp_auth.api_id !== lease.temp_auth.api_id
      ) {
        throw new Error(renewal
          ? "Galer Cloud changed the Direct lease during temporary-auth renewal."
          : "Galer Cloud changed the Direct lease while binding temporary authorization.");
      }
      const binding = response.temp_auth.binding;
      const expiresAt = Number(response.temp_auth.expires_at || 0);
      if (!binding || expiresAt !== prepared.metadata.expiresAt) {
        throw new Error(renewal ? "Galer Cloud returned an incomplete renewal binding." : "Galer Cloud returned an incomplete temporary authorization binding.");
      }
      const imported = await observePlayStep("TEMP_AUTH_BIND", () => prepared!.bind(binding), { attempt });
      return {
        ...response,
        temp_auth_required: false,
        temp_auth: { ...response.temp_auth, expires_at: expiresAt, binding },
        temp_auth_key: imported.authKey,
        temp_session_id: prepared.metadata.tempSessionId,
        temp_session_state: imported.sessionState,
        temp_primary_dcs: imported.primaryDcs,
      } as WebTransportSession;
    } catch (error) {
      lastError = error;
      if (!isTransientWebTempAuthError(error) || attempt >= TEMP_AUTH_TRANSIENT_MAX_ATTEMPTS) throw error;
      console.warn(`[web/temp-auth] transient ${renewal ? "renewal" : "handshake"} failure; retrying with fresh temp auth attempt=${attempt + 1}`);
    } finally {
      if (prepared) await observePlayStep("TEMP_AUTH_DESTROY", () => prepared!.destroy(), { attempt }).catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Creates and binds a fresh, memory-only temporary MTProto authorization to an already reserved lease. */
export async function bindWebTransportSession(bootstrap: WebTransportSessionPublic, options: TemporarySessionOptions): Promise<WebTransportSession> {
  return bindTemporarySession(validateBootstrap(bootstrap), options, false);
}

/** Renueva la clave temporal de la sesión vigente (misma reserva). */
export async function renewWebTransportSession(session: WebTransportSession, options: TemporarySessionOptions): Promise<WebTransportSession> {
  return bindTemporarySession(session, options, true);
}
