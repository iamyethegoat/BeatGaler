// webTransportLease, no webTransportSession: el controlador también sirve al visitante de un enlace, que no carga la sesión web del dueño.
import { isSessionLeaseInvalid, type WebTransportSession, type WebTransportSessionPublic } from "./webTransportLease";
import { playTrace, observePlayStep } from "../playback/playTrace";

export interface WebTransportRuntime {
  initialize(session: WebTransportSession): Promise<void>;
  replaceCredentials(session: WebTransportSession): Promise<void>;
  verifyIdentity(session: WebTransportSession): Promise<void>;
  verifyReady(session: WebTransportSession): Promise<void>;
  /** Irrevocably terminates the Worker without waiting for graceful cleanup. */
  abortImmediately?(): void;
  shutdown(): Promise<void>;
}

export interface WebTransportControlApi {
  reserve(): Promise<WebTransportSessionPublic>;
  bind(bootstrap: WebTransportSessionPublic): Promise<WebTransportSession>;
  /** La sesión con una clave temporal nueva si toca renovar la de `session` (el mismo arriendo, o uno nuevo con `handover`); null si no. */
  renew(session: WebTransportSession): Promise<WebTransportSession | null>;
  /** Suelta el arriendo `sessionId` en el servidor. */
  stop(sessionId: string): Promise<void>;
}

function isPeerResolutionFailure(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "PEER_NOT_RESOLVED");
}

async function verifyIdentityAndVault(identity: Promise<void>, vault: Promise<void>): Promise<void> {
  const [identityResult, vaultResult] = await Promise.allSettled([identity, vault]);
  // A peer cache miss must never mask a simultaneous invalid auth/session.
  if (identityResult.status === "rejected") throw identityResult.reason;
  if (vaultResult.status === "rejected") throw vaultResult.reason;
}

/**
 * Estado de la sesión Direct, uno solo. Transiciones:
 *   idle → opening → open (o idle si la apertura falla) · open → renewing → open (o idle si la renovación falla)
 *   open → idle si la verificación cierra la sesión · cualquiera → closed (final; `abandoned`: sin avisar al servidor).
 * `open.vault`: verificación de identidad y vault de la sesión en curso, hecha, o por repetir porque el peer del vault no se resolvió.
 * `renewing.session`: la sesión vigente mientras se renueva; null si cae entretanto (connect() sigue esperando a que la renovación acabe).
 */
type OpenState = { name: "open"; session: WebTransportSession; vault: Promise<void> | "ready" | "peer-missing" };
type RenewingState = { name: "renewing"; session: WebTransportSession | null; renewed: Promise<void> };
/** `reserved`: el arriendo que la apertura ya reservó (el servidor puede haberlo vinculado aunque la respuesta no haya llegado). */
type OpeningState = { name: "opening"; opened: Promise<WebTransportSession>; reserved: string | null };
type ControllerState = { name: "idle" } | OpeningState | OpenState | RenewingState | { name: "closed"; abandoned: boolean };
const IDLE: ControllerState = { name: "idle" };

/** Owns the Direct session lifecycle of the Web data-plane Worker: open, background verification, key renewal and close. */
export class WebTransportController {
  private state: ControllerState = IDLE;
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly runtime: WebTransportRuntime,
    private readonly api: WebTransportControlApi,
  ) {}

  /** Sesión activa ahora mismo (null tras un cierre, una caducidad o una renovación fallida). No abre nada. */
  get currentSession(): WebTransportSession | null {
    return this.state.name === "open" || this.state.name === "renewing" ? this.state.session : null;
  }

  async connect(): Promise<WebTransportSession> {
    for (;;) {
      const state = this.state;
      switch (state.name) {
        case "closed":
          throw new Error("Galer Cloud Web transport is closed.");
        case "renewing":
          playTrace("CONTROLLER_CONNECT_REFRESH_WAIT");
          await state.renewed;
          continue;
        case "open":
          playTrace("CONTROLLER_CONNECT_REUSE");
          return state.session;
        case "opening":
          playTrace("CONTROLLER_CONNECT_JOIN");
          return state.opened;
        case "idle": {
          playTrace("CONTROLLER_CONNECT_NEW");
          const opening = { name: "opening", reserved: null } as OpeningState;
          this.state = opening;
          opening.opened = this.openSession(opening).finally(() => { if (this.state === opening) this.state = IDLE; });
          return opening.opened;
        }
      }
    }
  }

  private async openSession(opening: OpeningState): Promise<WebTransportSession> {
    const started = Date.now();
    let bootstrap: WebTransportSessionPublic | null = null;
    const ensureOpening = () => { if (this.state !== opening) throw new Error("Galer Cloud Web transport startup was superseded."); };

    playTrace("CONTROLLER_SESSION_PREPARE_BEGIN");
    try {
      bootstrap = await this.api.reserve();
      ensureOpening();
      opening.reserved = bootstrap.session_id;

      let session: WebTransportSession;
      try {
        session = await observePlayStep("DIRECT_PREPARE", () => this.api.bind(bootstrap!));
      } catch (error) {
        // Otra pestaña de esta sesión web vinculó antes la misma reserva (o caducó): se pide otra reserva, una vez, y se vincula esa. La
        // primera ya no es de esta pestaña: nunca se suelta desde aquí.
        if (!isSessionLeaseInvalid(error)) throw error;
        bootstrap = null; opening.reserved = null;
        ensureOpening();
        bootstrap = await this.api.reserve();
        ensureOpening();
        opening.reserved = bootstrap.session_id;
        session = await observePlayStep("DIRECT_PREPARE", () => this.api.bind(bootstrap!));
      }
      ensureOpening();
      playTrace("CONTROLLER_SESSION_PREPARE_DONE", { elapsed_ms: Date.now() - started });

      const initializeStarted = Date.now();
      await observePlayStep("DIRECT_INITIALIZE", () => this.runtime.initialize(session));
      ensureOpening();
      playTrace("CONTROLLER_SESSION_INITIALIZE_DONE", { elapsed_ms: Date.now() - initializeStarted });

      // Session-only commands are available now. Vault reads wait for the
      // background identity and peer verification separately.
      this.state = { name: "open", session, vault: this.verifyInBackground(session) };
      this.scheduleRenewalCheck(session.heartbeat_interval_ms);
      playTrace("CONTROLLER_SESSION_DATA_PLANE_READY", { total_ms: Date.now() - started });
      return session;
    } catch (error) {
      await this.runtime.shutdown().catch(() => {});
      // Un controlador abandonado no avisa al servidor: el aviso tardío podría cerrar la sesión nueva.
      if (this.state.name === "closed" && this.state.abandoned) bootstrap = null;
      if (bootstrap) await this.api.stop(bootstrap.session_id).catch(() => {});
      throw error;
    }
  }

  /** Verifica identidad y vault de `session` sin frenar los comandos de sesión. Un fallo que no sea un peer sin resolver cierra la sesión. */
  private verifyInBackground(session: WebTransportSession): Promise<void> {
    const settle = (vault: "ready" | "peer-missing") => {
      if (this.state.name === "open" && this.state.session === session) this.state.vault = vault;
    };
    const verification = (async () => {
      try {
        await verifyIdentityAndVault(
          observePlayStep("DIRECT_BACKGROUND_GET_ME", () => this.runtime.verifyIdentity(session)),
          observePlayStep("DIRECT_BACKGROUND_GET_CHAT", () => this.runtime.verifyReady(session)),
        );
        settle("ready");
        if (this.currentSession === session) playTrace("CONTROLLER_BACKGROUND_VERIFY_READY");
      } catch (error) {
        playTrace("CONTROLLER_BACKGROUND_VERIFY_FAILED", {
          error_name: error instanceof Error ? error.name : "unknown",
        });
        if (isPeerResolutionFailure(error)) {
          settle("peer-missing");
          playTrace("CONTROLLER_PEER_RESOLUTION_DEFERRED");
        } else {
          await this.failClosed(session);
        }
        throw error;
      }
    })();
    void verification.catch(() => {});
    return verification;
  }

  /** Vault RPCs share this boundary; session-only focus/identity can proceed. */
  async waitForVaultPeerReady(): Promise<void> {
    for (;;) {
      const session = await this.connect();
      const state = this.state;
      if (state.name === "open" && state.session === session) {
        const vault = state.vault === "peer-missing" ? (state.vault = this.verifyInBackground(session)) : state.vault;
        if (vault !== "ready") await vault;
        if (this.state === state && state.vault === "ready") {
          playTrace("CONTROLLER_VAULT_PEER_READY");
          return;
        }
      }
      if (!this.currentSession) throw new Error("Galer Cloud Web transport verification failed.");
    }
  }

  /** La verificación cerró la sesión: nadie la usa más, se corta el Worker y se avisa al servidor. */
  private async failClosed(session: WebTransportSession): Promise<void> {
    const state = this.state;
    if (this.currentSession !== session) return;
    this.stopRenewalCheck();
    if (state.name === "renewing") state.session = null;
    else this.state = IDLE;
    await this.runtime.shutdown().catch(() => {});
    await this.api.stop(session.session_id).catch(() => {});
  }

  private stopRenewalCheck(): void {
    if (this.renewalTimer) clearTimeout(this.renewalTimer);
    this.renewalTimer = null;
  }

  private scheduleRenewalCheck(milliseconds: number): void {
    this.stopRenewalCheck();
    if (!this.currentSession) return;
    const delay = Math.max(1000, Number(milliseconds) || 60_000);
    this.renewalTimer = setTimeout(() => { void this.checkRenewal(); }, delay);
  }

  /**
   * Comprueba la renovación ahora, sin esperar al temporizador (Ola 3: el bot del visitante está en FLOOD y el servidor puede darle relevo).
   * Solo con la sesión abierta; durante una apertura o una renovación no hace nada.
   */
  renewNow(): Promise<void> {
    if (this.state.name !== "open") return Promise.resolve();
    this.stopRenewalCheck();
    return this.checkRenewal();
  }

  private async checkRenewal(): Promise<void> {
    const session = this.currentSession;
    if (!session) return;
    try {
      const renewed = await this.api.renew(session);
      if (renewed) await this.applyRenewal(session, renewed);
      this.scheduleRenewalCheck(this.currentSession?.heartbeat_interval_ms || session.heartbeat_interval_ms);
    } catch (error) {
      // El arriendo ya no vale (soltado o caducado): repetir la renovación no lo arregla. Se cierra la sesión y la siguiente operación abre otra.
      if (isSessionLeaseInvalid(error)) { await this.failClosed(session); return; }
      this.scheduleRenewalCheck(Math.min(5000, session.heartbeat_interval_ms));
    }
  }

  /**
   * Pasa la sesión abierta a la clave temporal de `next` (el mismo arriendo o, con `handover`, el que lo sustituye con otro bot): el Worker
   * releva su cliente sin cortes y la sesión nueva solo se publica verificada. Si falla, la sesión cae y se corta el Worker; la siguiente apertura es una sesión nueva. Solo se aplica a la sesión
   * abierta que se renovó (`renewedFrom`): si mientras tanto cayó, se cerró o la sustituyó otra, la renovación se descarta.
   */
  private applyRenewal(renewedFrom: WebTransportSession, next: WebTransportSession): Promise<void> {
    const state = this.state;
    if (state.name !== "open" || state.session !== renewedFrom) return Promise.resolve();
    const renewing = { name: "renewing", session: state.session } as RenewingState;
    this.state = renewing;
    const stillRenewing = () => this.state === renewing && renewing.session !== null;
    renewing.renewed = (async () => {
      playTrace("CONTROLLER_CREDENTIAL_REFRESH_BEGIN");
      try {
        await this.runtime.replaceCredentials(next);
        await verifyIdentityAndVault(this.runtime.verifyIdentity(next), this.runtime.verifyReady(next));
        if (!stillRenewing()) throw new Error("Galer Cloud Web transport refresh was superseded.");
        this.state = { name: "open", session: next, vault: "ready" };
        playTrace("CONTROLLER_CREDENTIAL_REFRESH_READY");
      } catch (error) {
        playTrace("CONTROLLER_CREDENTIAL_REFRESH_FAILED", {
          error_name: error instanceof Error ? error.name : "unknown",
        });
        if (isPeerResolutionFailure(error) && stillRenewing()) {
          this.state = { name: "open", session: next, vault: "peer-missing" };
          throw error;
        }
        this.stopRenewalCheck();
        renewing.session = null;
        await this.runtime.shutdown().catch(() => {});
        if (this.state === renewing) this.state = IDLE;
        throw error;
      }
    })();
    return renewing.renewed;
  }

  /** Corta el Worker en el acto y no avisa al servidor (su arriendo ya no vale, o lo suelta quien llama). Este controlador no se reutiliza. */
  abandon(): void {
    this.state = { name: "closed", abandoned: true };
    this.stopRenewalCheck();
    this.runtime.abortImmediately?.();
  }

  /**
   * La página se va (recarga, cierre, navegación o caché atrás/adelante): corta el Worker en el acto y suelta en el servidor el arriendo de
   * este controlador, también el de una apertura a medias. Sin esto cada recarga dejaba un arriendo vivo hasta caducar y unas pocas seguidas
   * agotaban el tope por usuario. `api.stop` tiene que poder llegar con la página ya cerrada (`keepalive`). Este controlador no se reutiliza.
   */
  leave(): void {
    const state = this.state;
    const sessionId = state.name === "opening" ? state.reserved : this.currentSession?.session_id ?? null;
    this.abandon();
    if (sessionId) void this.api.stop(sessionId).catch(() => {});
  }

  async disconnect(): Promise<void> {
    const state = this.state;
    if (state.name === "closed") return;
    const session = this.currentSession;
    this.state = { name: "closed", abandoned: false };
    this.stopRenewalCheck();
    const pending = state.name === "opening" ? state.opened : state.name === "renewing" ? state.renewed : state.name === "open" ? state.vault : null;
    if (pending instanceof Promise) await pending.catch(() => {});
    await this.runtime.shutdown().catch(() => {});
    if (session) await this.api.stop(session.session_id).catch(() => {});
  }
}
