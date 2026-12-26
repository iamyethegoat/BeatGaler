// Decide si la biblioteca se puede abrir: resuelve /context antes de montar nada;
// ante un error se ve el estado, nunca se prueba otra fuente (fail-closed).
import type { CatalogApi, CatalogContextResolution } from "./catalogApi";

export type LibraryComposition =
  | { mode: "catalog"; resolution: Extract<CatalogContextResolution, { status: "ready" }> }
  | { mode: "blocked"; resolution: Exclude<CatalogContextResolution, { status: "ready" }> };

export async function chooseLibraryComposition(input: { api: CatalogApi; signal?: AbortSignal }): Promise<LibraryComposition> {
  const resolution = await input.api.resolveContext(input.signal);
  if (resolution.status === "ready") return { mode: "catalog", resolution };
  return { mode: "blocked", resolution };
}

/** Texto de cada estado en que la biblioteca no se puede abrir. */
export const LIBRARY_BLOCKED_COPY: Record<string, string> = {
  reset_required: "This library needs a reset before it can be used.",
  quarantined: "This library is temporarily on hold. Try again later.",
  unauthenticated: "Session expired. Sign in again.",
  offline: "Reconnect to verify your Galer Cloud library.",
  unavailable: "Your library isn't available right now.",
};

export function compositionMessage(c: LibraryComposition): string | null {
  if (c.mode !== "blocked") return null;
  return LIBRARY_BLOCKED_COPY[c.resolution.status] ?? LIBRARY_BLOCKED_COPY.unavailable;
}
