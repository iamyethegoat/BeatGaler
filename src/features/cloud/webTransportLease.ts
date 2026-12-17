// Arriendo de un bot del plano directo (Direct B), sin saber quién lo pide: valida el bootstrap, vincula una clave temporal generada en el
// navegador y renueva con relevo. La petición al servidor se inyecta: la del dueño (sesión, CSRF) vive en webTransportSession.ts; la del
// visitante de un enlace (sin cuenta ni cookie), en src/share/shareTransport.ts. Este módulo no importa la sesión web.
import { observePlayStep } from "../playback/playTrace";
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

/** Cajón de almacenamiento compartido: los OPEN admiten envíos (`writable`); los SEALED solo se leen. */
interface WebTransportDrawerPublic { chatId: string; writable: boolean }
/** Ola 2: la renovación devolvió un arriendo NUEVO (otro bot) que sustituye a `replaces`. */
interface WebTransportHandover { replaces: string; session_id: string; expected_bot_id: string; dc_id: number }

/** Bootstrap de una reserva, renovación o vínculo: un arriendo de un bot, nunca su token. */
export interface WebTransportSessionPublic {
  ok?: boolean;
  mode: "galer-direct-temp-mtproto";
  /** `ds-<uuid>`: el arriendo. */
  session_id: string;
  user_id?: string | null;
  /** `transport_bots.id` del bot del arriendo. */
  transport_id: string;
  transport_user_id: string | null;
  transport_username?: string | null;
  generation: number;
  credential_version: number;
  heartbeat_interval_ms: number;
  heartbeat_timeout_ms: number;
  token_rotation_enabled: boolean;
  lease_state?: "RESERVED" | "ACTIVE" | null;
  temp_auth_required: boolean;
  temp_auth: WebTransportTempAuthPublic;
  drawers: WebTransportDrawerPublic[];
  handover?: WebTransportHandover | null;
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

/**
 * Cómo habla con el servidor quien pide el arriendo. `request` manda a la ruta de sesión `{sessionId}` (comprobar o renovar) o
 * `{sessionId, tempAuthMetadata, rebind?}` (vincular) y devuelve el bootstrap; un error lleva `code` (p. ej. SESSION_LEASE_INVALID).
 * `prepareTempAuth`: dónde corre el handshake de la clave temporal (el Worker de datos, para no bloquear la página).
 */
export interface LeaseBindOptions {
  request: <T>(body: Record<string, unknown>) => Promise<T>;
  prepareTempAuth: (dcId: number) => Promise<PreparedWebTempAuth>;
}

const TEMP_AUTH_TRANSIENT_MAX_ATTEMPTS = 2;

/** El servidor ya no reconoce el arriendo (soltado, caducado, ajeno o vinculado por otra pestaña): se arregla con otro, no repitiendo. */
export function isSessionLeaseInvalid(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "SESSION_LEASE_INVALID";
}

export function isTransientWebTempAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /invalid nonce hash from server/i.test(message);
}

function assertNoPermanentCredentials(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of ["bot_token", "telegram_api_id", "telegram_api_hash", "api_hash", "credential_envelope"]) {
    if (serialized.includes(`\"${forbidden}\"`)) {
      throw new Error("Galer Cloud refused an unsafe transport credential response.");
    }
  }
}

const DRAWER_CHAT_RE = /^-100[0-9]{1,15}$/;

function validateBootstrap(response: WebTransportSessionPublic): WebTransportSessionPublic {
  assertNoPermanentCredentials(response);
  if (response?.mode !== "galer-direct-temp-mtproto") {
    throw new Error("Galer Cloud returned an unsupported Direct transport mode.");
  }
  const drawers = response.drawers;
  if (!Array.isArray(drawers) || !drawers.every(d => typeof d?.chatId === "string" && DRAWER_CHAT_RE.test(d.chatId) && typeof d.writable === "boolean")) {
    throw new Error("Galer Cloud returned an invalid storage drawer list.");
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
 * Vincula a `lease` una clave temporal nueva generada en el navegador (apertura o renovación) y reintenta los fallos transitorios del handshake.
 * La respuesta tiene que ser el mismo arriendo: un cambio de arriendo solo llega por la comprobación de la renovación (`handover`).
 * `rebind`: el primer vínculo de una apertura va sin él (el servidor lo rechaza con SESSION_LEASE_INVALID si otra pestaña ya vinculó esa
 * reserva); la renovación, o repetir el vínculo que el servidor ya aceptó, lo lleva.
 */
async function bindTemporarySession(
  lease: Pick<WebTransportSessionPublic, "session_id" | "generation" | "transport_id" | "temp_auth" | "handover">,
  options: LeaseBindOptions,
  renewal: boolean,
): Promise<WebTransportSession> {
  let lastError: unknown = null;
  let serverBound = renewal;
  for (let attempt = 1; attempt <= TEMP_AUTH_TRANSIENT_MAX_ATTEMPTS; attempt += 1) {
    let prepared: PreparedWebTempAuth | null = null;
    try {
      prepared = await observePlayStep("TEMP_AUTH_PREPARE", () => options.prepareTempAuth(lease.temp_auth.dc_id), renewal ? { attempt, renewal } : { attempt });
      const response = validateBootstrap(await options.request<WebTransportSessionPublic>({
        sessionId: lease.session_id,
        tempAuthMetadata: prepared.metadata,
        ...(serverBound ? { rebind: true } : {}),
      }));
      serverBound = true;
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
        handover: lease.handover ?? null,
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
export async function bindLease(bootstrap: WebTransportSessionPublic, options: LeaseBindOptions): Promise<WebTransportSession> {
  return bindTemporarySession(validateBootstrap(bootstrap), options, false);
}

/**
 * Comprobación de la renovación (`{sessionId}`): el mismo arriendo o, si el bot dejó de ser elegible, uno nuevo con `handover`, que se acepta
 * solo si sustituye a ESTA sesión. Cualquier otro cambio de arriendo se rechaza.
 */
export async function checkLeaseRenewal(session: WebTransportSession, options: Pick<LeaseBindOptions, "request">): Promise<WebTransportSessionPublic> {
  const checked = validateBootstrap(await options.request<WebTransportSessionPublic>({ sessionId: session.session_id }));
  const changed = checked.session_id !== session.session_id || checked.transport_id !== session.transport_id;
  if ((changed || checked.handover) && (checked.handover?.replaces !== session.session_id || checked.handover.session_id !== checked.session_id)) {
    throw new Error("Galer Cloud changed the Direct lease during temporary-auth renewal.");
  }
  return checked;
}

/** Vincula una clave nueva al arriendo que devolvió `checkLeaseRenewal` (el mismo, o el del relevo). */
export function bindLeaseRenewal(checked: WebTransportSessionPublic, options: LeaseBindOptions): Promise<WebTransportSession> {
  return bindTemporarySession(checked, options, true);
}
