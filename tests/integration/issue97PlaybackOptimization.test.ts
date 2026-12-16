import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

// Ola 1: las aserciones de texto sobre la reproducción legacy (carriles, prefijos de arranque, caché de rutas, precalentamiento, leases de
// operación) se fueron con ese código. El orden de apertura/verificación de la sesión Direct se prueba por comportamiento en
// tests/component-dom/webTransportController*.test.ts.
describe("Issue #97 definitive Web startup + playback architecture", () => {
  it("keeps login prewarm off public startup and Gallery mount", () => {
    const main = source("src/main.tsx");
    const experience = source("src/app/WebExperience.tsx");
    const galleryEntry = source("src/app/WebGalleryEntry.tsx");
    const workspace = source("src/app/WebGalleryWorkspace.tsx");
    const authGate = source("src/features/auth/AuthExperienceGate.tsx");
    const webSignIn = source("src/features/auth/webSignIn.ts");

    expect(main).not.toContain("preconnectRememberedWebDirect();");
    expect(main).not.toContain("prewarmDirectRuntime");
    expect(experience).toContain('path === "/" ? <LandingPage />');
    expect(galleryEntry).toContain('<AuthExperienceGate initialPhase={initialPhase} onAuthenticated={accountReady} onClose={backToLanding}>');
    expect(authGate).toContain('if (account?.id) return <React.Fragment key={account.id}>{children}</React.Fragment>;');
    expect(workspace).not.toContain("preconnectRememberedWebDirect");
    expect(workspace).not.toContain("prewarmDirectRuntime");

    expect(webSignIn).not.toContain("webRememberedDirectPreconnect");
    expect(webSignIn).not.toContain("webStartupPlaybackCoordinator");
    for (const file of ["src/features/auth/webSession.ts", "src/features/auth/AuthExperienceGate.tsx"]) {
      expect(source(file)).not.toContain("webRememberedDirectPreconnect");
      expect(source(file)).not.toContain("webStartupPlaybackCoordinator");
    }
  });
});
