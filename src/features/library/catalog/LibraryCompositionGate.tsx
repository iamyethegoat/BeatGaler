// Puerta de la galería, según diga catalogComposition: si la biblioteca se puede abrir
// monta el workspace del catálogo (Gallery virtualizada, sin pager ni cache global de beats); un contexto bloqueado o
// desconocido muestra el estado con su texto (fail-closed). El cambio de autoridad/cuenta remonta de forma controlada mediante la clave de composición.
import { useEffect, type ReactNode } from "react";
import { compositionMessage, type LibraryComposition } from "./catalogComposition";
import { dismissBeatGalerStartupLoader } from "../../startup/startupLoader";

// Estado bloqueado visible: también retira el overlay de arranque.
function BlockedState({ composition }: { composition: Extract<LibraryComposition, { mode: "blocked" }> }) {
  useEffect(() => { dismissBeatGalerStartupLoader(); }, []);
  return (
    <main className="bg-product-gallery" data-catalog-mode="postgres" data-library-composition="blocked" data-blocked-status={composition.resolution.status} role="status" aria-live="polite">
      <p className="bg-catalog-state">{compositionMessage(composition)}</p>
    </main>
  );
}

export type LibraryCompositionState = { status: "resolving" } | { status: "resolved"; composition: LibraryComposition; key: string };

export interface LibraryCompositionGateProps {
  state: LibraryCompositionState;
  /** La galería. Solo se monta con `mode: catalog`. */
  catalog: (composition: Extract<LibraryComposition, { mode: "catalog" }>) => ReactNode;
}

export function LibraryCompositionGate({ state, catalog }: LibraryCompositionGateProps) {
  if (state.status === "resolving") {
    return <main className="bg-product-gallery" data-catalog-mode="resolving" aria-busy="true" aria-label="Checking your library" data-library-composition="resolving" />;
  }
  const c = state.composition;
  if (c.mode === "catalog") return <div data-library-composition="catalog" data-catalog-epoch={c.resolution.context.authority_epoch} key={state.key}>{catalog(c)}</div>;
  // blocked: unknown/reset/quarantine/unauthenticated/offline → estado visible, sin fallback
  return <BlockedState composition={c} key={state.key} />;
}
