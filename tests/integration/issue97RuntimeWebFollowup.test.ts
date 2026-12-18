import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

describe("Issue #97 production runtime follow-up", () => {
  it("keeps visible cloud cards playable while authority is still checking", () => {
    const card = source("src/components/BeatCard.tsx");
    expect(card).toContain("if (!playbackInteractive || playbackBlocked) {");
    expect(card).toContain("onPlay(beat);");
  });

  it("keeps a remembered cache hidden until the session confirms user.id", () => {
    const experienceGate = source("src/features/auth/AuthExperienceGate.tsx");

    expect(experienceGate).not.toContain("optimisticRememberedSession");
    expect(experienceGate.indexOf("if (account?.id) return <React.Fragment key={account.id}>{children}</React.Fragment>;")).toBeLessThan(
      experienceGate.indexOf('if (checking) return <main className="bg-auth-shell bg-root bg-dark"'),
    );
    expect(experienceGate).toContain("setActiveWebAccountId(null);");

    const webSession = source("src/features/auth/webSession.ts");
    expect(webSession).toContain("let restoreBeatGalerSessionInFlight: Promise<BeatGalerAccount | null> | null = null;");
    expect(webSession).toContain("if (restoreBeatGalerSessionInFlight) return restoreBeatGalerSessionInFlight;");
    expect(webSession).toContain("restoreBeatGalerSessionInFlight = pending;");
    expect(webSession).toContain("pending.then(clear, clear);");
  });

  it("keeps Gallery behind authentication and preserves Direct startup ordering", () => {
    const main = source("src/main.tsx");
    const experience = source("src/app/WebExperience.tsx");
    const galleryEntry = source("src/app/WebGalleryEntry.tsx");
    const galleryWorkspace = source("src/app/WebGalleryWorkspace.tsx");
    const experienceGate = source("src/features/auth/AuthExperienceGate.tsx");
    const webSignIn = source("src/features/auth/webSignIn.ts");
    const webSession = source("src/features/auth/webSession.ts");
    const workerClient = source("src/features/cloud/webTransportWorkerClient.ts");
    const controller = source("src/features/cloud/webTransportController.ts");
    const sessionControl = source("src/features/cloud/webTransportSession.ts");
    const csrfToken = source("src/lib/webCsrfToken.ts");

    expect(main).toContain('import WebExperience from "./app/WebExperience";');
    expect(main).not.toContain("preconnectRememberedWebDirect();");
    expect(main).not.toContain('void import("./features/playback/webStartupPlaybackCoordinator").then(');
    expect(main).not.toContain("new WebGalerCloudTransport");

    expect(experience).toContain('"/": () => <LandingPage />');
    expect(galleryEntry).toContain('<AuthExperienceGate initialPhase={initialPhase} onAuthenticated={accountReady} onClose={backToLanding}>');
    expect(experienceGate).toContain('if (account?.id) return <React.Fragment key={account.id}>{children}</React.Fragment>;');
    // T25: la Gallery no monta App ni esta preconexión (comportamiento en webGalleryWorkspaceComposition.behavior.test.tsx).
    expect(galleryWorkspace).not.toContain("preconnectRememberedWebDirect");
    expect(galleryWorkspace).not.toContain("<App />");

    expect(webSignIn).toContain('import("../library/catalog/catalogDirectPort")');
    expect(webSignIn).not.toContain("webRememberedDirectPreconnect");
    for (const file of ["src/features/auth/webSession.ts", "src/features/auth/AuthExperienceGate.tsx"]) {
      expect(source(file)).not.toContain("webRememberedDirectPreconnect");
      expect(source(file)).not.toContain("webStartupPlaybackCoordinator");
    }

    expect(csrfToken).toContain('WEB_CSRF_COOKIE_NAME = "__Host-beatgaler_csrf"');
    expect(csrfToken).toContain("window.sessionStorage.getItem(WEB_CSRF_SESSION_KEY)");
    expect(csrfToken).toContain("readWebCookieValue(document.cookie, WEB_CSRF_COOKIE_NAME)");

    expect(workerClient).toContain("prewarm(): void {");
    expect(workerClient).toContain('playTrace("WORKER_PREWARM_BEGIN")');
    expect(workerClient).toContain("this.ensureWorker();");

    expect(sessionControl).toContain('import { readWebCsrfToken } from "../../lib/webCsrfToken";');
    expect(sessionControl).toContain("const csrf = readWebCsrfToken();");
    expect(sessionControl).toContain('if (csrf) headers["X-BeatGaler-CSRF"] = csrf;');
    expect(sessionControl).toContain('credentials: "include"');
    expect(sessionControl).toContain("export async function bindWebTransportSession(bootstrap: WebTransportSessionPublic");
    expect(sessionControl).not.toContain("startupBeatIds");

    const reserveIndex = controller.indexOf("bootstrap = await this.api.reserve();");
    const bindIndex = controller.indexOf("this.api.bind(bootstrap!)");
    const initializeIndex = controller.indexOf('observePlayStep("DIRECT_INITIALIZE"');
    // Publicar la sesión y arrancar su verificación en segundo plano es UNA sentencia: el texto no expresa un orden dentro de ella (la
    // sesión queda disponible sin esperar la verificación lo prueba webTransportControllerLifecycle.behavior); aquí se fija el paso entero.
    const publishIndex = controller.indexOf('this.state = { name: "open", session, vault: this.verifyInBackground(session) };', initializeIndex);
    const readyIndex = controller.indexOf('playTrace("CONTROLLER_SESSION_DATA_PLANE_READY"', publishIndex);
    // Tras cada espera del arranque (reserva, vínculo, Worker) hay una llamada a ensureOpening antes del paso siguiente.
    const guardedBetween = (from: number, to: number) => { const at = controller.indexOf("ensureOpening();", from); return at > from && at < to; };
    expect(reserveIndex).toBeGreaterThanOrEqual(0);
    expect(controller).not.toContain("startupBeatIds");
    expect(reserveIndex).toBeLessThan(bindIndex);
    expect(bindIndex).toBeLessThan(initializeIndex);
    expect(initializeIndex).toBeLessThan(publishIndex);
    expect(publishIndex).toBeLessThan(readyIndex);
    expect(guardedBetween(reserveIndex, bindIndex)).toBe(true);
    expect(guardedBetween(bindIndex, initializeIndex)).toBe(true);
    expect(guardedBetween(initializeIndex, publishIndex)).toBe(true);
    expect(controller).toContain('observePlayStep("DIRECT_BACKGROUND_GET_ME"');
    expect(controller).toContain('observePlayStep("DIRECT_BACKGROUND_GET_CHAT"');
    expect(controller).not.toContain('observePlayStep("DIRECT_VERIFY"');
    expect(controller).toContain('const ensureOpening = () => { if (this.state !== opening) throw new Error("Galer Cloud Web transport startup was superseded."); };');
    expect(controller).toContain("if (bootstrap) await this.api.stop(bootstrap.session_id).catch(() => {});");
  });

  it("keeps the retired beat-topic resolution out of the Cloud", () => {
    const server = source("cloud-server/server-core.js");
    expect(server).not.toContain("function storedBeatTopicCandidates(");
    expect(server).not.toContain("adoptCanonicalBeatTopic(");
  });
});
