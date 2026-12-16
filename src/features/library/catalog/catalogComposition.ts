// T08 — Frontera de composición por autoridad (plan B §3, NATIVO r2.1 §2). Resuelve /context antes de elegir adaptador;
// POSTGRES nunca construye WebGalerCloudTransport para metadata ni cae a otra fuente ante error (fail-closed: estado visible).
import type { CatalogApi, CatalogContextResolution } from "./catalogApi";

export type LibraryComposition =
  | { mode: "catalog"; resolution: Extract<CatalogContextResolution, { status: "ready" }> }
  | { mode: "blocked"; resolution: Exclude<CatalogContextResolution, { status: "ready" }> };

export async function chooseLibraryComposition(input: { api: CatalogApi; signal?: AbortSignal }): Promise<LibraryComposition> {
  const resolution = await input.api.resolveContext(input.signal);
  if (resolution.status === "ready") return { mode: "catalog", resolution };
  return { mode: "blocked", resolution };
}

/** Texto de cada estado en que la biblioteca no se puede abrir (plan B §7 y C12-r4 §2), sin pager ni fallback. */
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
