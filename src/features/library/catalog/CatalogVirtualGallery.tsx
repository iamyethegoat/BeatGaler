// T08 / V05 — Gallery virtualizada del catálogo (plan B §§3–7). Un solo scroller (el `[data-library-scroll]` de AppShell, pasado
// por ref), filas absolutas sobre un track de altura acotada, placeholders de frontera con reintento contextual, sin pager y
// sin re-sort/filtro local. Las tarjetas se montan solo en el rango y se desmontan de verdad al salir.
import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import type { CatalogBeatDto } from "./catalogApi";
import type { CatalogQueryStore } from "./catalogQueryStore";
import { ordinalsOfRow, rowPitch, rowTop, type RowGeometry } from "./catalogRowGeometry";
import { useCatalogVirtualRows, type VirtualRowsMeasure } from "./useCatalogVirtualRows";
import { LEGACY_GO_TO_START_ACTION, LEGACY_UNRESOLVABLE_COPY } from "./catalogNavigation";
import { LIBRARY_BLOCKED_COPY } from "./catalogComposition";
import { Button } from "../../../design-system/components";
import "../../../design-system/tokens.css";
import "../../../design-system/system.css";
import "./catalog-gallery.css";

export interface CatalogVirtualGalleryProps {
  store: CatalogQueryStore;
  scrollerRef: RefObject<HTMLElement | null>;
  renderCard: (item: CatalogBeatDto, ordinal: number) => ReactNode;
  tenantKey: string;
  measure?: () => VirtualRowsMeasure;
  geometryOverride?: Partial<RowGeometry>;
  viewportHeightFallback?: number;
  /** E83: tarjetas provisionales de subidas en curso: ocupan los primeros huecos de la rejilla (posición = ordinal + n) y se retiran en el mismo render en que llega la real. */
  /** Ola 4: las de `kind: "folder"` (las pilas de las carpetas) van delante de las subidas y conservan su hueco aunque el primer bloque ya no esté
   *  en memoria: así la rejilla no cambia de columnas al bajar. */
  leadCards?: ReadonlyArray<{ id: string; node: ReactNode; kind?: "folder" }>;
  onGoToStart?: () => void;
  /** Acciones del estado vacío (paridad con la Gallery anterior): «Add beat» en biblioteca vacía y «Clear filters» sin resultados. */
  onAddBeat?: () => void;
  onClearFilters?: () => void;
  onMountCard?: (id: string, ordinal: number) => void;
  onUnmountCard?: (id: string) => void;
  /** Atributos estables (data-*) sobre la celda de cada tarjeta, para pruebas DOM/e2e sin añadir nodos visibles (T16/V08). */
  cardAttributes?: (item: CatalogBeatDto, ordinal: number) => Record<string, string>;
}

const SHARED_EMPTY = { title: "Nothing shared with you yet", line: "When a friend shares a folder with you, its beats show here." } as const;
const STATUS_COPY: Record<string, string> = {
  ...LIBRARY_BLOCKED_COPY,
  empty: "Empty Gallery",
  "no-results": "No beats found",
  integrity: "Something in your library is inconsistent. Reload the Gallery.",
  error: "Couldn't load the Gallery.",
};

// `mediaKey` = referencia de la portada vigente: con la actualización en el sitio (E79) una tarjeta sigue montada cuando PostgreSQL confirma
// un cambio, así que `onMount` (carga perezosa de la portada) se repite también cuando la referencia cambia, no solo al montar.
// El ordinal se entrega al montar (no es dependencia): una tarjeta que cambia de fila se vuelve a montar y su desmontaje anterior ya lo había olvidado.
function Card({ id, ordinal, mediaKey, children, onMount, onUnmount }: { id: string; ordinal: number; mediaKey: string; children: ReactNode; onMount?: (id: string, ordinal: number) => void; onUnmount?: (id: string) => void }) {
  useEffect(() => { onMount?.(id, ordinal); }, [id, mediaKey, onMount]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onUnmount?.(id), [id, onUnmount]);
  return <>{children}</>;
}

export function CatalogVirtualGallery(props: CatalogVirtualGalleryProps) {
  const { store, scrollerRef, renderCard, tenantKey } = props;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const sampleRef = useRef<HTMLDivElement | null>(null);
  const leadCards = (props.leadCards ?? []).filter((card) => card.kind === "folder" || snapshot.firstOrdinal === 0);
  const lead = leadCards.length;
  const rows = useCatalogVirtualRows({ store, snapshot, scrollerRef, trackRef, sampleCardRef: sampleRef, lead, measure: props.measure, geometryOverride: props.geometryOverride, viewportHeightFallback: props.viewportHeightFallback });
  const { geometry, originRow, range, firstResidentRow, lastResidentRow } = rows;
  const P = rowPitch(geometry);

  // Listener de scroll pasivo sobre el scroller externo (único).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const handler = () => rows.onScroll();
    el.addEventListener("scroll", handler, { passive: true });
    return () => el.removeEventListener("scroll", handler);
  }, [scrollerRef, rows.onScroll]);

  const residentRows = Math.max(0, lastResidentRow - firstResidentRow + 1);
  const before = snapshot.hasBefore || snapshot.loadingBackward;
  const after = snapshot.hasAfter || snapshot.loadingForward;
  const height = geometry.padTop + residentRows * P + (before ? P : 0) + (after ? P : 0);
  const rowOffset = before ? P : 0; // placeholder anterior ocupa una fila física
  const topOf = (globalRow: number) => rowTop(globalRow, originRow, geometry) + rowOffset;
  const total = snapshot.totalMatched;
  const { filters } = snapshot;
  /** Nothing to show without a search or a tag: the place itself has no beats, so there is no filter to clear. */
  const bare = snapshot.status === "no-results" && !filters.q.trim() && !filters.includeTags.length && !filters.excludeTags.length;
  // Every beat is in a folder: the piles are the Gallery.
  const allInFolders = bare && filters.loose === true;
  const folderEmpty = bare && Boolean(filters.folder || filters.grant);
  // Ola 6: the «Shared» tag on with nothing shared with me: what fills it, instead of «No beats found».
  const sharedEmpty = bare && filters.shared === "only" && !filters.grant;
  const statusLike = !["ready", "loading", "resolving", "idle"].includes(snapshot.status) && !(lead > 0 && snapshot.status === "empty") && !allInFolders;
  const error = snapshot.edgeError;

  return (
    <>
    {/* Avisos de recarga/enlace antiguo fuera del track (V09: dentro se superponían a las filas absolutas). */}
    {snapshot.staleReset && <div role="status" className="bg-root bg-catalog-track-notice" data-catalog-stale-reset="true">Your library changed; the start was reloaded with your filters.</div>}
    {snapshot.legacy && snapshot.legacy.resolution === "last" && <div role="status" className="bg-root bg-catalog-track-notice" data-catalog-legacy="last">The position in the old link no longer exists; the last block was opened.</div>}
    <div ref={trackRef} className="bg-root bg-catalog-track" role="feed" aria-busy={snapshot.status === "loading" || snapshot.status === "resolving" || snapshot.loadingForward || snapshot.loadingBackward}
      data-catalog-generation={snapshot.queryGeneration} data-catalog-previous={snapshot.previous ? "true" : undefined} data-catalog-revision={snapshot.revision ?? ""} data-resident-rows={residentRows} style={{ height: statusLike ? undefined : height }}>
      {statusLike && (
        <div className="bg-catalog-status" role="status" data-catalog-state={snapshot.status}>
          <b>{snapshot.status === "error" && error?.code === "LEGACY_OFFSET_UNRESOLVABLE" ? LEGACY_UNRESOLVABLE_COPY : sharedEmpty ? SHARED_EMPTY.title : folderEmpty ? "Empty folder" : STATUS_COPY[snapshot.status] ?? STATUS_COPY.error}</b>
          {snapshot.status === "empty" && props.onAddBeat && <><p>Add a beat to start your library.</p><Button icon="plus" onClick={() => props.onAddBeat?.()}>Add beat</Button></>}
          {snapshot.status === "no-results" && !folderEmpty && <p>{sharedEmpty ? SHARED_EMPTY.line : "Try another word or tag."}</p>}
          {snapshot.status === "no-results" && !folderEmpty && props.onClearFilters && <Button onClick={() => props.onClearFilters?.()}>Clear filters</Button>}
          {(snapshot.status === "error" || snapshot.status === "offline" || snapshot.status === "unavailable") && (
            error?.code === "LEGACY_OFFSET_UNRESOLVABLE" || error?.code === "LEGACY_OFFSET_INVALID"
              ? <Button onClick={() => props.onGoToStart?.()}>{LEGACY_GO_TO_START_ACTION}</Button>
              : <Button onClick={() => { void store.retry(); }}>Retry</Button>
          )}
        </div>
      )}
      {!statusLike && before && (
        <div className="bg-catalog-placeholder" data-catalog-placeholder="before" style={{ top: geometry.padTop, height: geometry.rowHeight }} aria-hidden={!error}>
          {error && error.direction === "backward" ? <Button size={36} onClick={() => { void store.retry(); }}>Retry</Button> : null}
        </div>
      )}
      {/* Rows are keyed by place, not by query: when a new sort or filter lands, a card that keeps its row keeps its node (and its cover). */}
      {!statusLike && Array.from({ length: Math.max(0, range.end - range.start) }, (_, k) => range.start + k).map((globalRow) => {
        const positions = ordinalsOfRow(globalRow, geometry.columns, Number.MAX_SAFE_INTEGER);
        const ordinals = positions.filter((p) => p >= lead).map((p) => p - lead).filter((i) => i >= snapshot.firstOrdinal && i < snapshot.endOrdinal);
        return (
          <div key={`${geometry.columns}:${globalRow}`} className="bg-catalog-row" role="presentation" data-catalog-row={globalRow} style={{ top: topOf(globalRow), height: geometry.rowHeight }}>
            {positions.filter((p) => p < lead).map((p) => (
              <article key={`lead:${leadCards[p].id}`} className="lab-gallery-item" {...{ [leadCards[p].kind === "folder" ? "data-folder-card" : "data-pending-import"]: leadCards[p].id }}>{leadCards[p].node}</article>
            ))}
            {ordinals.map((ordinal, col) => {
              const item = store.itemAt(ordinal);
              if (!item) return <div key={`gap-${ordinal}`} aria-hidden="true" />;
              const ref = globalRow === range.start && col === 0 ? sampleRef : undefined;
              return (
                <article key={`${tenantKey}:${item.id}`} ref={ref} className="lab-gallery-item" data-catalog-ordinal={ordinal} aria-posinset={ordinal + 1} aria-setsize={total ?? -1} {...(props.cardAttributes ? props.cardAttributes(item, ordinal) : {})}>
                  <Card id={item.id} ordinal={ordinal} mediaKey={item.artwork ? `${item.artwork.fileId}:${item.artwork.revision}` : ""} onMount={props.onMountCard} onUnmount={props.onUnmountCard}>{renderCard(item, ordinal)}</Card>
                </article>
              );
            })}
          </div>
        );
      })}
      {!statusLike && after && (
        <div className="bg-catalog-placeholder" data-catalog-placeholder="after" style={{ top: geometry.padTop + rowOffset + residentRows * P, height: geometry.rowHeight }} aria-hidden={!error}>
          {error && error.direction === "forward" ? <Button size={36} onClick={() => { void store.retry(); }}>Retry</Button> : null}
        </div>
      )}
    </div>
    </>
  );
}
