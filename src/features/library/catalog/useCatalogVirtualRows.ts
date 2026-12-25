// T08 / V05 — Hook de filas virtuales: un ResizeObserver de geometría, listener de scroll pasivo + rAF, rango de filas por V03,
// compensación de ancla en layout effect (antes de paint, sin smooth) y aviso de viewport al store para protección/prefetch.
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CatalogQueryStore, CatalogStoreSnapshot } from "./catalogQueryStore";
import {
  DECLARED_TILE_HEIGHT, DEFAULT_ROW_GAP, assertGeometry, captureAnchor, estimateColumnsForViewportWidth,
  readColumnsFromTemplate, rowOf, rowPitch, scrollTopForAnchor, visibleRowRange, type RowAnchor, type RowGeometry, type RowRange,
} from "./catalogRowGeometry";

export interface VirtualRowsMeasure { columns: number | null; rowHeight: number | null; rowGap: number | null; padTop: number | null; viewportHeight: number | null; viewportWidth: number | null }
export interface UseCatalogVirtualRowsOptions {
  store: CatalogQueryStore;
  snapshot: CatalogStoreSnapshot;
  scrollerRef: RefObject<HTMLElement | null>;
  trackRef: RefObject<HTMLElement | null>;
  sampleCardRef?: RefObject<HTMLElement | null>;
  measure?: () => VirtualRowsMeasure;          // inyectable para fixtures sin layout
  geometryOverride?: Partial<RowGeometry>;
  viewportHeightFallback?: number;
  /** E83: tarjetas provisionales (subidas en curso) que ocupan los primeros huecos de la MISMA rejilla; posición = ordinal + lead. */
  lead?: number;
}
export interface VirtualRowsState {
  geometry: RowGeometry;
  viewportHeight: number;
  originRow: number;
  range: RowRange;
  firstResidentRow: number;
  lastResidentRow: number;
  rowsResident: number;
}

function defaultMeasure(scroller: HTMLElement | null, track: HTMLElement | null, card: HTMLElement | null): VirtualRowsMeasure {
  if (!scroller || typeof getComputedStyle !== "function") return { columns: null, rowHeight: null, rowGap: null, padTop: null, viewportHeight: null, viewportWidth: null };
  const cs = track ? getComputedStyle(track) : null;
  const columns = cs ? readColumnsFromTemplate(cs.gridTemplateColumns) : null;
  const rowGap = cs ? Number.parseFloat(cs.rowGap || cs.gap || "") : NaN;
  const padTop = cs ? Number.parseFloat(cs.paddingTop || "") : NaN;
  const rowHeight = card ? card.getBoundingClientRect().height : NaN; // border-box sin transform de hover (tarjeta patrón)
  return {
    columns, rowHeight: Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : null, rowGap: Number.isFinite(rowGap) ? rowGap : null,
    padTop: Number.isFinite(padTop) ? padTop : null, viewportHeight: scroller.clientHeight || null, viewportWidth: scroller.clientWidth || null,
  };
}

export function useCatalogVirtualRows(o: UseCatalogVirtualRowsOptions): VirtualRowsState & { onScroll: () => void } {
  const { store, snapshot, scrollerRef, trackRef, sampleCardRef } = o;
  const lead = Math.max(0, o.lead ?? 0);
  const [, setTick] = useState(0);
  const [measured, setMeasured] = useState<VirtualRowsMeasure>({ columns: null, rowHeight: null, rowGap: null, padTop: null, viewportHeight: null, viewportWidth: null });
  const anchorRef = useRef<RowAnchor | null>(null);
  const prevKey = useRef<string>("");
  const rafRef = useRef<number | null>(null);

  const geometry = useMemo<RowGeometry>(() => {
    return assertGeometry({
      columns: o.geometryOverride?.columns ?? measured.columns ?? estimateColumnsForViewportWidth(measured.viewportWidth ?? 1440),
      rowHeight: o.geometryOverride?.rowHeight ?? measured.rowHeight ?? DECLARED_TILE_HEIGHT,
      rowGap: o.geometryOverride?.rowGap ?? measured.rowGap ?? DEFAULT_ROW_GAP,
      padTop: o.geometryOverride?.padTop ?? measured.padTop ?? 0,
    });
  }, [measured, o.geometryOverride]);
  const viewportHeight = measured.viewportHeight ?? o.viewportHeightFallback ?? 800;

  // Origen físico = primera fila residente; top de fila relativo a ella (track = intervalo residente, no toda la biblioteca).
  const firstResidentRow = snapshot.firstOrdinal === 0 ? 0 : rowOf(snapshot.firstOrdinal + lead, geometry.columns);
  const lastOfItems = snapshot.endOrdinal > snapshot.firstOrdinal ? rowOf(snapshot.endOrdinal - 1 + lead, geometry.columns) : firstResidentRow - 1;
  const lastResidentRow = snapshot.firstOrdinal === 0 && lead > 0 ? Math.max(lastOfItems, rowOf(lead - 1, geometry.columns)) : lastOfItems;
  const originRow = firstResidentRow;
  const scrollTop = scrollerRef.current?.scrollTop ?? 0;
  const range = visibleRowRange({ scrollTop, viewportHeight, originRow, geometry, firstResidentRow, lastResidentRow });
  // Lo último pintado, para el scroll: solo vuelve a renderizar cuando cambian las filas visibles, y nunca mide con datos anteriores.
  const painted = { viewportHeight, originRow, geometry, firstResidentRow, lastResidentRow, firstOrdinal: snapshot.firstOrdinal, endOrdinal: snapshot.endOrdinal, lead, range };
  const paintedRef = useRef(painted);
  paintedRef.current = painted;

  // Medición: un ResizeObserver sobre scroller/track/tarjeta patrón. Se monta una vez; cuando la tarjeta patrón cambia (otra fila arriba)
  // solo se cambia lo observado. Antes se rehacía en cada cambio de filas: un getComputedStyle + getBoundingClientRect justo después de
  // tocar el DOM (layout forzado de toda la Gallery) y un ResizeObserver nuevo, cuya primera llamada volvía a medir.
  const observer = useRef<{ ro: ResizeObserver | null; sample: HTMLElement | null; measure: () => void } | null>(null);
  useLayoutEffect(() => {
    const doMeasure = () => {
      const m = o.measure ? o.measure() : defaultMeasure(scrollerRef.current, trackRef.current, sampleCardRef?.current ?? null);
      setMeasured((prev) => (JSON.stringify(prev) === JSON.stringify(m) ? prev : m));
    };
    doMeasure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => doMeasure());
    if (ro && scrollerRef.current) ro.observe(scrollerRef.current);
    if (ro && trackRef.current) ro.observe(trackRef.current);
    const sample = sampleCardRef?.current ?? null;
    if (ro && sample) ro.observe(sample);
    observer.current = { ro, sample, measure: doMeasure };
    return () => { ro?.disconnect(); observer.current = null; };
  }, [scrollerRef, trackRef, sampleCardRef, o.measure]);
  useLayoutEffect(() => {
    const current = observer.current;
    const sample = sampleCardRef?.current ?? null;
    if (!current || current.sample === sample) return;
    if (current.sample) current.ro?.unobserve(current.sample);
    current.sample = sample;
    if (!sample) return;
    // Con ResizeObserver, su primera llamada al observar ya mide; sin él (fixtures), se mide aquí.
    if (current.ro) current.ro.observe(sample); else current.measure();
  }); // every commit: the sample is a new node whenever its row is (another column count), and comparing two nodes costs nothing

  // Compensación de ancla antes de paint cuando cambian origen/columnas/filas (prepend, evict, resize).
  const key = `${snapshot.queryGeneration}|${geometry.columns}|${snapshot.firstOrdinal}|${snapshot.endOrdinal}|${geometry.rowHeight}|${geometry.rowGap}|${lead}`;
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (prevKey.current && prevKey.current !== key && anchorRef.current && anchorRef.current.ordinal >= snapshot.firstOrdinal && anchorRef.current.ordinal < snapshot.endOrdinal) {
      const sameGen = prevKey.current.split("|")[0] === String(snapshot.queryGeneration);
      if (sameGen) {
        const target = scrollTopForAnchor(anchorRef.current, originRow, geometry, lead);
        if (Math.abs(target - scroller.scrollTop) >= 1) scroller.scrollTop = target;
      }
    }
    prevKey.current = key;
  }, [key, originRow, geometry, lead, scrollerRef, snapshot.firstOrdinal, snapshot.endOrdinal, snapshot.queryGeneration]);

  // A new query whose first block replaces the previous query's cards (catalogQueryStore `previous`) starts at its top, as it did when
  // the Gallery went empty in between; before paint, so the swap and the jump are one frame.
  const wasPrevious = useRef(false);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (wasPrevious.current && !snapshot.previous && scroller && scroller.scrollTop > 0) { anchorRef.current = null; scroller.scrollTop = 0; }
    wasPrevious.current = snapshot.previous;
  }, [snapshot.previous, scrollerRef]);

  // Scroll pasivo + rAF: recalcular rango, capturar ancla y avisar al store (protección + prefetch).
  const onScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn: FrameRequestCallback) => setTimeout(() => fn(0), 16) as unknown as number;
    rafRef.current = raf(() => {
      rafRef.current = null;
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const { viewportHeight, originRow, geometry, firstResidentRow, lastResidentRow, firstOrdinal, endOrdinal, lead, range } = paintedRef.current;
      anchorRef.current = captureAnchor({
        scrollTop: scroller.scrollTop, originRow, geometry, lead, ordinalAt: (i) => store.itemAt(i)?.id ?? null, firstResidentOrdinal: firstOrdinal, lastResidentOrdinal: endOrdinal - 1,
      });
      const r = visibleRowRange({ scrollTop: scroller.scrollTop, viewportHeight, originRow, geometry, firstResidentRow, lastResidentRow });
      const perViewport = Math.max(1, Math.ceil(viewportHeight / rowPitch(geometry))) * geometry.columns;
      const firstO = Math.max(0, r.start * geometry.columns - lead);
      store.observeViewport({ firstOrdinal: firstO, lastOrdinal: Math.max(firstO, r.end * geometry.columns - 1 - lead), perViewport });
      if (r.start !== range.start || r.end !== range.end) setTick((t) => t + 1);
    });
  }, [store, scrollerRef]);

  return { geometry, viewportHeight, originRow, range, firstResidentRow, lastResidentRow, rowsResident: Math.max(0, lastResidentRow - firstResidentRow + 1), onScroll };
}
