import type { WebTransportSession, WebTransportSessionPublic } from "./webTransportSession";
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
  /** Credenciales nuevas si toca renovar la clave temporal de `session`; null si no. */
  heartbeat(session: WebTransportSession): Promise<{ credentialRefresh: WebTransportSession | null }>;
  stop(): Promise<void>;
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

/** Owns the Direct session lifecycle of the Web data-plane Worker: open, background verification, key renewal and close. */
export class WebTransportController {
  private session: WebTransportSession | null = null;
  private connectPromise: Promise<WebTransportSession> | null = null;
  private refreshPromise: Promise<void> | null = null;
  private verificationPromise: Promise<void> | null = null;
  private peerResolutionFailed = false;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private abandoned = false;
  private lifecycleGeneration = 0;

  constructor(
    private readonly runtime: WebTransportRuntime,
    private readonly api: WebTransportControlApi,
  ) {}

  private isCurrentLifecycle(generation: number): boolean {
    return !this.closed && generation === this.lifecycleGeneration;
  }

  /** Sesión activa ahora mismo (null tras un cierre, una caducidad o una renovación fallida). No abre nada. */
  get currentSession(): WebTransportSession | null {
    return this.closed ? null : this.session;
  }

  async connect(): Promise<WebTransportSession> {
    if (this.closed) throw new Error("Galer Cloud Web transport is closed.");
    if (this.refreshPromise) {
      playTrace("CONTROLLER_CONNECT_REFRESH_WAIT");
      await this.refreshPromise;
    }
    if (this.session) {
      playTrace("CONTROLLER_CONNECT_REUSE");
      return this.session;
    }
    if (this.connectPromise) {
      playTrace("CONTROLLER_CONNECT_JOIN");
      return this.connectPromise;
    }
    playTrace("CONTROLLER_CONNECT_NEW");
    const lifecycleGeneration = this.lifecycleGeneration;
    this.connectPromise = this.openSession(lifecycleGeneration).finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  private async openSession(lifecycleGeneration: number): Promise<WebTransportSession> {
    const started = Date.now();
    let bootstrap: WebTransportSessionPublic | null = null;

    playTrace("CONTROLLER_SESSION_PREPARE_BEGIN");
    try {
      bootstrap = await this.api.reserve();
      if (!this.isCurrentLifecycle(lifecycleGeneration)) throw new Error("Galer Cloud Web transport startup was superseded.");

      const session = await observePlayStep("DIRECT_PREPARE", () => this.api.bind(bootstrap!));
      if (!this.isCurrentLifecycle(lifecycleGeneration)) throw new Error("Galer Cloud Web transport startup was superseded.");
      playTrace("CONTROLLER_SESSION_PREPARE_DONE", { elapsed_ms: Date.now() - started });

      const initializeStarted = Date.now();
      await observePlayStep("DIRECT_INITIALIZE", () => this.runtime.initialize(session));
      if (!this.isCurrentLifecycle(lifecycleGeneration)) throw new Error("Galer Cloud Web transport startup was superseded.");
      playTrace("CONTROLLER_SESSION_INITIALIZE_DONE", { elapsed_ms: Date.now() - initializeStarted });

      // Session-only commands are available now. Vault reads wait for the
      // background identity and peer verification separately.
      this.session = session;
      this.scheduleHeartbeat(session.heartbeat_interval_ms);
      this.startBackgroundVerification(session, lifecycleGeneration);
      playTrace("CONTROLLER_SESSION_DATA_PLANE_READY", { total_ms: Date.now() - started });
      return session;
    } catch (error) {
      await this.runtime.shutdown().catch(() => {});
      // Un controlador abandonado no avisa al servidor: el aviso tardío podría cerrar la sesión nueva.
      if (this.abandoned) bootstrap = null;
      if (bootstrap) await this.api.stop().catch(() => {});
      throw error;
    }
  }

  private startBackgroundVerification(session: WebTransportSession, lifecycleGeneration = this.lifecycleGeneration): void {
    const verification = (async () => {
      try {
        await verifyIdentityAndVault(
          observePlayStep("DIRECT_BACKGROUND_GET_ME", () => this.runtime.verifyIdentity(session)),
          observePlayStep("DIRECT_BACKGROUND_GET_CHAT", () => this.runtime.verifyReady(session)),
        );
        this.peerResolutionFailed = false;
        if (this.session === session && this.isCurrentLifecycle(lifecycleGeneration)) playTrace("CONTROLLER_BACKGROUND_VERIFY_READY");
      } catch (error) {
        playTrace("CONTROLLER_BACKGROUND_VERIFY_FAILED", {
          error_name: error instanceof Error ? error.name : "unknown",
        });
        if (isPeerResolutionFailure(error)) {
          this.peerResolutionFailed = true;
          playTrace("CONTROLLER_PEER_RESOLUTION_DEFERRED");
        } else {
          await this.failClosedSession(session);
        }
        throw error;
      }
    })();
    this.verificationPromise = verification;
    void verification.catch(() => {});
    void verification.finally(() => {
      if (this.verificationPromise === verification) this.verificationPromise = null;
    }).catch(() => {});
  }

  private async waitUntilVerified(): Promise<void> {
    if (this.peerResolutionFailed && !this.verificationPromise && this.session) {
      this.startBackgroundVerification(this.session);
    }
    const verification = this.verificationPromise;
    if (verification) await verification;
    if (!this.session) throw new Error("Galer Cloud Web transport verification failed.");
  }

  /** Vault RPCs share this boundary; session-only focus/identity can proceed. */
  async waitForVaultPeerReady(): Promise<void> {
    while (!this.closed) {
      const session = await this.connect();
      await this.waitUntilVerified();
      if (this.session !== session || this.refreshPromise) continue;
      playTrace("CONTROLLER_VAULT_PEER_READY");
      return;
    }
    throw new Error("Galer Cloud Web transport is closed.");
  }

  private async failClosedSession(session: WebTransportSession): Promise<void> {
    if (this.session !== session) return;
    this.lifecycleGeneration += 1;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.session = null;
    this.peerResolutionFailed = false;
    await this.runtime.shutdown().catch(() => {});
    await this.api.stop().catch(() => {});
  }

  private scheduleHeartbeat(milliseconds: number): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.closed || !this.session) return;
    const delay = Math.max(1000, Number(milliseconds) || 60_000);
    this.heartbeatTimer = setTimeout(() => { void this.sendHeartbeat(); }, delay);
  }

  private async sendHeartbeat(): Promise<void> {
    const session = this.session;
    if (!session || this.closed) return;
    try {
      const response = await this.api.heartbeat(session);
      if (response.credentialRefresh) await this.applyCredentialRefresh(response.credentialRefresh);
      this.scheduleHeartbeat(this.session?.heartbeat_interval_ms || session.heartbeat_interval_ms);
    } catch {
      this.scheduleHeartbeat(Math.min(5000, session.heartbeat_interval_ms));
    }
  }

  private async applyCredentialRefresh(session: WebTransportSession): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    const lifecycleGeneration = this.lifecycleGeneration;
    const refresh = (async () => {
      playTrace("CONTROLLER_CREDENTIAL_REFRESH_BEGIN");
      try {
        await this.runtime.replaceCredentials(session);
        await verifyIdentityAndVault(
          this.runtime.verifyIdentity(session),
          this.runtime.verifyReady(session),
        );
        if (!this.isCurrentLifecycle(lifecycleGeneration)) {
          throw new Error("Galer Cloud Web transport refresh was superseded.");
        }
        this.session = session;
        playTrace("CONTROLLER_CREDENTIAL_REFRESH_READY");
      } catch (error) {
        playTrace("CONTROLLER_CREDENTIAL_REFRESH_FAILED", {
          error_name: error instanceof Error ? error.name : "unknown",
        });
        if (isPeerResolutionFailure(error) && this.isCurrentLifecycle(lifecycleGeneration)) {
          this.session = session;
          this.peerResolutionFailed = true;
          throw error;
        }
        if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
        this.heartbeatTimer = null;
        if (this.isCurrentLifecycle(lifecycleGeneration)) this.lifecycleGeneration += 1;
        this.session = null;
        this.peerResolutionFailed = false;
        await this.runtime.shutdown().catch(() => {});
        throw error;
      }
    })();
    this.refreshPromise = refresh.finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  /** La página se congela: corta el Worker en el acto y no avisa al servidor. Este controlador no se reutiliza. */
  abandon(): void {
    this.closed = true;
    this.abandoned = true;
    this.lifecycleGeneration += 1;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.session = null;
    this.verificationPromise = null;
    this.runtime.abortImmediately?.();
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifecycleGeneration += 1;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    const session = this.session;
    this.session = null;
    const connect = this.connectPromise;
    const refresh = this.refreshPromise;
    const verification = this.verificationPromise;
    this.verificationPromise = null;
    if (connect) await connect.catch(() => {});
    if (refresh) await refresh.catch(() => {});
    if (verification) await verification.catch(() => {});
    await this.runtime.shutdown().catch(() => {});
    if (session) await this.api.stop().catch(() => {});
  }
}
