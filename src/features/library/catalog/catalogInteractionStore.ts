import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import type { Beat } from "../../../types";
// T13 / V07-A — InteractionStore por cuenta (plan B §3; r4 §4 y §6; MATRIZ-V V07 §11–§12; RV4).
// Selección GLOBAL server-side: el navegador guarda solo token (selectionId), selectionVersion (CAS), count y flags de los DTO residentes;
// nunca un Set creciente de IDs. Select All = conjunto READY del query/revisión + defaultSelected=true; individual = default=false +
// INCLUDE/EXCLUDE_IDS; Shift = INCLUDE_RANGE por extremos beatId (jamás índices de ventana). Cambiar filtros borra la selección con aviso
// condicional; cambiar sort la conserva y reinicia solo el ancla; una revisión externa deja la selección en CONFLICT y deshabilita comandos.
// Bulk desde Drawer: operación durable sobre la selección congelada, reporte por lote (total/confirmados/no ejecutados/conflicto/cancelados);
// COMPLETED solo si todo confirmado. Facetas: cache acotada por scope/q/revisión. Rename: preview (ACTIVE/TRASH) →
// confirmación → operación durable → progreso; un resultado parcial nunca se presenta como éxito total. Sin reorden manual Web.
import { useSyncExternalStore } from "react";
import { errorNotice, infoNotice, successNotice, type Notice } from "../../../lib/notice";
import { sleep as wait, trimOldest } from "../../../lib/async";
import { querySetQueryOf } from "./catalogQueryIdentity";
import { isSharedKey } from "./catalogSharedItems";
import { CatalogApiError, type CatalogApi, type CatalogFacetsPage, type CatalogQueryFilters, type CatalogSort, type CatalogState } from "./catalogApi";
import { type CatalogBeatSharing, type CatalogBulkKind, type CatalogBulkOperation, type CatalogBulkStatus, type CatalogBulkTagsOp, type CatalogCommandsApi, type CatalogMetadataPatch, type CatalogRenamePreview, type CatalogSelection, normalizeTagKey } from "./catalogCommandsApi";

export interface InteractionQuery { filters: CatalogQueryFilters; sort: CatalogSort; revision: string }
export type SelectionStatus = "none" | "preparing" | "active" | "pending" | "conflict" | "frozen";
export interface SelectionState {
  status: SelectionStatus;
  selectionId: string | null;
  selectionVersion: string | null;
  setId: string | null;
  sort: CatalogSort | null;
  defaultSelected: boolean;
  count: number;
  baseRevision: string | null;
  flags: Record<string, boolean>;
  anchor: { beatId: string; ordinal: number | null } | null;
  notice: Notice | null;
  error: string | null;
}
interface BulkReport { total: number; confirmed: number; notExecuted: number; cancelled: number; conflictBatchSeq: string | number | null; completed: boolean }
export interface BulkState { operationId: string; kind: CatalogBulkKind; status: CatalogBulkStatus; report: BulkReport; expectedRevision: string | null; error: string | null }
type RenameStage = "name" | "preview" | "running" | "done" | "partial" | "error";
interface RenameState { from: string; to: string; stage: RenameStage; preview: CatalogRenamePreview | null; operation: BulkState | null; error: string | null }
export interface InteractionSnapshot { selection: SelectionState; bulk: BulkState | null; rename: RenameState | null; facetsCacheSize: number; accountId: string }

export interface InteractionStoreOptions {
  commands: CatalogCommandsApi;
  api: Pick<CatalogApi, "facets">;
  accountId: () => string;
  consumerId?: string;
  idempotencyKey?: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollMs?: number;
  setReadyTimeoutMs?: number;
  facetsCacheMax?: number;
}

export const SELECTION_CLEARED_NOTICE = infoNotice("Selection cleared because the filters changed");
const TERMINAL: ReadonlySet<CatalogBulkStatus> = new Set(["COMPLETED", "PARTIAL", "CONFLICT", "CANCELLED", "FAILED", "BLOCKED"]);
const BLOCKED_NOTICE = "The operation was blocked and did not finish. Check your connection or try again.";
const emptySelection = (): SelectionState => ({ status: "none", selectionId: null, selectionVersion: null, setId: null, sort: null, defaultSelected: false, count: 0, baseRevision: null, flags: {}, anchor: null, notice: null, error: null });
const reportOf = (op: CatalogBulkOperation): BulkReport => ({ total: op.progress.total, confirmed: op.progress.confirmed, notExecuted: op.progress.notExecuted, cancelled: op.progress.cancelled, conflictBatchSeq: op.progress.conflictBatchSeq, completed: op.status === "COMPLETED" && op.progress.confirmed === op.progress.total });
const bulkOf = (op: CatalogBulkOperation): BulkState => ({ operationId: op.operationId, kind: op.kind, status: op.status, report: reportOf(op), expectedRevision: op.expectedRevision, error: op.status === "BLOCKED" ? BLOCKED_NOTICE : null });
/** Tope del servidor por lectura (cloud-server/catalog/commands.js). */
const FLAGS_PER_READ = 240;
const messageOf = (error: unknown): string => (error instanceof CatalogApiError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error));

export function createCatalogInteractionStore(options: InteractionStoreOptions) {
  const { commands, api } = options;
  const newKey = options.idempotencyKey ?? defaultIdempotencyKey;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? wait;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxPollMs = options.maxPollMs ?? 10 * 60_000;
  const setReadyTimeoutMs = options.setReadyTimeoutMs ?? 60_000;
  const facetsCacheMax = options.facetsCacheMax ?? 8;
  const consumerId = options.consumerId ?? `web-${Math.random().toString(36).slice(2, 10)}`;

  let snapshot: InteractionSnapshot = { selection: emptySelection(), bulk: null, rename: null, facetsCacheSize: 0, accountId: options.accountId() };
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };
  const set = (patch: Partial<InteractionSnapshot>) => { snapshot = { ...snapshot, ...patch }; emit(); };
  const setSelection = (patch: Partial<SelectionState>) => set({ selection: { ...snapshot.selection, ...patch } });
  let generation = 0; // invalida respuestas tardías tras teardown (cambio de cuenta)
  let selectionGeneration = 0; // además, las de la selección: limpiarla o cambiar los filtros no corta operaciones ni tags en marcha
  const facets = new Map<string, { page: CatalogFacetsPage; at: number }>();
  let currentQuery: InteractionQuery | null = null;

  const assertCurrent = (current: boolean) => {
    if (!current || snapshot.accountId !== options.accountId()) throw Object.assign(new Error("interaction store was torn down"), { code: "STORE_TORN_DOWN" });
  };
  const assertAccount = (gen: number) => assertCurrent(gen === generation);
  const assertSelection = (gen: number) => assertCurrent(gen === selectionGeneration);
  const requireCommandsEnabled = () => {
    const s = snapshot.selection;
    if (s.status === "conflict") throw new CatalogApiError(409, "SELECTION_CONFLICT", "Your library changed: review the selection before running a command.", { base_revision: s.baseRevision });
    if (s.status !== "active" || !s.selectionId || !s.selectionVersion) throw new CatalogApiError(409, "SELECTION_INVALID", "There is no confirmed selection.", { status: s.status });
    return { selectionId: s.selectionId, selectionVersion: s.selectionVersion };
  };

  // ---- conjuntos READY (preparación visible; una por cuenta) ----
  async function ensureReadySet(query: InteractionQuery, gen: number): Promise<{ setId: string; memberCount: number }> {
    // Ola 6: the sets are only mine; the «Shared» view selects nothing (it would select my beats with the same search and tags).
    if (query.filters.shared) throw new CatalogApiError(409, "SHARED_NOT_SELECTABLE", "Shared beats can't be selected.", {});
    const created = await commands.createQuerySet(querySetQueryOf(query.filters, query.sort), { id: consumerId, kind: "SELECTION" });
    assertSelection(gen);
    let setState = created; const started = now();
    while (setState.status === "BUILDING") {
      if (now() - started > setReadyTimeoutMs) throw new CatalogApiError(503, "QUERY_SET_BUILDING_BUSY", "Preparing the selection is taking too long; try again.", { setId: setState.setId });
      await sleep(pollIntervalMs); assertSelection(gen);
      setState = await commands.getQuerySet(setState.setId); assertSelection(gen);
    }
    if (setState.status !== "READY") throw new CatalogApiError(409, "CURSOR_STALE", `The selection set ended as ${setState.status}; select again.`, { status: setState.status, setId: setState.setId });
    return { setId: setState.setId, memberCount: setState.memberCount };
  }
  function adoptSelection(sel: CatalogSelection, extra: Partial<SelectionState> = {}) {
    setSelection({ status: sel.status === "CONFLICT" ? "conflict" : sel.status === "FROZEN" ? "frozen" : "active", selectionId: sel.selectionId, selectionVersion: sel.selectionVersion, setId: sel.setId, sort: sel.sort, defaultSelected: sel.defaultSelected, count: sel.count, baseRevision: sel.baseRevision, error: null, ...(sel.flags ? { flags: { ...snapshot.selection.flags, ...sel.flags } } : {}), ...extra });
  }
  async function applyOp(op: Parameters<CatalogCommandsApi["applySelectionOp"]>[1]["op"], gen: number) {
    const { selectionId, selectionVersion } = requireCommandsEnabled();
    setSelection({ status: "pending" });
    try {
      const sel = await commands.applySelectionOp(selectionId, { selectionVersion, op, idempotencyKey: newKey() });
      assertSelection(gen); adoptSelection(sel);
    } catch (error) {
      if ((error as { code?: string }).code === "STORE_TORN_DOWN") return;
      if (error instanceof CatalogApiError && error.code === "SELECTION_CONFLICT") { setSelection({ status: "conflict", error: error.message }); return; }
      setSelection({ status: "active", error: messageOf(error) });
      throw error;
    }
  }

  async function selectAll(query: InteractionQuery): Promise<void> {
    const gen = selectionGeneration; currentQuery = query;
    if (snapshot.selection.selectionId) await releaseQuietly(snapshot.selection.selectionId);
    setSelection({ ...emptySelection(), status: "preparing", notice: null });
    try {
      const { setId } = await ensureReadySet(query, gen);
      const sel = await commands.createSelection({ setId, sort: query.sort, defaultSelected: true, consumerId }); assertSelection(gen);
      adoptSelection(sel, { anchor: null });
    } catch (error) {
      if ((error as { code?: string }).code === "STORE_TORN_DOWN") return;
      setSelection({ ...emptySelection(), error: messageOf(error) }); throw error;
    }
  }
  // Selection clicks run one at a time and in order: the server compares versions (CAS), so two at once would lose one.
  let toggles: Promise<void> = Promise.resolve();
  async function ensureSelection(query: InteractionQuery, gen: number): Promise<void> {
    if (snapshot.selection.selectionId) return;
    setSelection({ status: "preparing", notice: null });
    try {
      const { setId } = await ensureReadySet(query, gen);
      const sel = await commands.createSelection({ setId, sort: query.sort, defaultSelected: false, consumerId }); assertSelection(gen);
      adoptSelection(sel);
    } catch (error) { if ((error as { code?: string }).code !== "STORE_TORN_DOWN") setSelection({ ...emptySelection(), error: messageOf(error) }); throw error; }
  }
  /** A click on a card. The card answers at once and the server confirms in order, so fast clicks are never lost.
   *  With Shift it selects from the anchor (the last card clicked without Shift) to this one, in the order of the Gallery;
   *  `residentIds` are the cards on screen, whose marks are read again after a range. */
  function toggle(beatId: string, { shiftKey = false, ordinal = null, query, residentIds }: { shiftKey?: boolean; ordinal?: number | null; query: InteractionQuery; residentIds?: () => string[] }): Promise<void> {
    if (isSharedKey(beatId)) return Promise.resolve(); // Ola 6: a friend's beat is not in my selection
    const gen = selectionGeneration; currentQuery = query;
    const before = snapshot.selection;
    const range = shiftKey && before.anchor && before.anchor.beatId !== beatId ? before.anchor : null; // el ancla permanece fija hasta un clic sin Shift (semántica Windows conservada)
    const selected = isSelected(beatId);
    const mark = (value: boolean) => setSelection({ flags: { ...snapshot.selection.flags, [beatId]: value } });
    if (!range) setSelection({ anchor: { beatId, ordinal }, flags: { ...before.flags, [beatId]: !selected }, ...(before.status === "none" ? { status: "preparing" as const, notice: null } : {}) });
    const run = async () => {
      if (gen !== selectionGeneration) return;
      try {
        await ensureSelection(query, gen);
        if (range) {
          await applyOp({ kind: "INCLUDE_RANGE", fromBeatId: range.beatId, toBeatId: beatId }, gen);
          if (residentIds && gen === selectionGeneration && snapshot.selection.status === "active") await refreshFlags(residentIds());
          return;
        }
        await applyOp(selected ? { kind: "EXCLUDE_IDS", beatIds: [beatId] } : { kind: "INCLUDE_IDS", beatIds: [beatId] }, gen);
        if (gen === selectionGeneration) mark(snapshot.selection.status === "conflict" ? selected : !selected);
      } catch (error) {
        if ((error as { code?: string }).code === "STORE_TORN_DOWN") return;
        if (!range && gen === selectionGeneration && snapshot.selection.status !== "none") mark(selected);
        throw error;
      }
    };
    const result = toggles.then(run);
    toggles = result.catch(() => {});
    return result;
  }
  async function releaseQuietly(selectionId: string) { try { await commands.releaseSelection(selectionId); } catch { /* ya liberada / congelada */ } }
  async function clearSelection(): Promise<void> {
    const s = snapshot.selection;
    selectionGeneration++; // los clics de selección aún en cola no vuelven a crear una selección
    setSelection({ ...emptySelection() }); // count 0 inmediato, sin enumerar IDs
    if (s.selectionId && s.status !== "frozen") await releaseQuietly(s.selectionId);
  }
  /** Cambiar búsqueda/include/exclude borra la selección; aviso solo si había count > 0. */
  async function onFiltersChanged(query: InteractionQuery): Promise<void> {
    currentQuery = query;
    const had = snapshot.selection.count > 0 && snapshot.selection.status !== "none";
    const prev = snapshot.selection.selectionId;
    selectionGeneration++; // cancela preparaciones en vuelo
    setSelection({ ...emptySelection(), notice: had ? SELECTION_CLEARED_NOTICE : null });
    if (prev) await releaseQuietly(prev);
  }
  /** Cambiar sort conserva la membresía y reinicia solo el ancla Shift. */
  function onSortChanged(sort: CatalogSort): void { if (currentQuery) currentQuery = { ...currentQuery, sort }; setSelection({ anchor: null, sort }); }
  /** Revisión externa: la selección queda en conflicto visible; comandos deshabilitados hasta revisar/reseleccionar. */
  function onRevisionChanged(revision: string): void {
    if (currentQuery) currentQuery = { ...currentQuery, revision };
    const s = snapshot.selection;
    if (s.status === "active" && s.baseRevision !== null && s.baseRevision !== revision) setSelection({ status: "conflict", error: "Your library changed on another device; review the selection." });
  }
  function dismissNotice(): void { setSelection({ notice: null }); }
  /** Flags para los DTO residentes (RV4): el store de ventana solo transporta `selected` de solo lectura; aquí viven token/count. */
  async function refreshFlags(residentIds: string[]): Promise<void> {
    const gen = selectionGeneration; const s = snapshot.selection;
    if (!s.selectionId || s.status === "none" || s.status === "preparing") return;
    const mine = residentIds.filter((id) => !isSharedKey(id));
    const flags: Record<string, boolean> = {};
    let sel: CatalogSelection;
    let asked = 0;
    do {
      const batch = mine.slice(asked, asked + FLAGS_PER_READ); asked += FLAGS_PER_READ;
      sel = await commands.getSelection(s.selectionId, batch); assertSelection(gen);
      for (const id of batch) flags[id] = sel.flags?.[id] ?? sel.defaultSelected;
    } while (asked < mine.length);
    // Acotado a residentes: un seleccionado evictado sigue seleccionado en el servidor
    setSelection({ flags, count: sel.count, status: sel.stale || sel.status === "CONFLICT" ? "conflict" : s.status === "frozen" ? "frozen" : "active", selectionVersion: sel.selectionVersion });
  }
  const isSelected = (beatId: string): boolean => (snapshot.selection.status === "none" || isSharedKey(beatId) ? false : snapshot.selection.flags[beatId] ?? snapshot.selection.defaultSelected);

  // ---- bulk desde Drawer (operación durable sobre la selección congelada) ----
  async function pollBulk(operationId: string, gen: number): Promise<BulkState> {
    const started = now();
    for (;;) {
      const op = await commands.getOperation(operationId); assertAccount(gen);
      const state = bulkOf(op);
      set({ bulk: state, rename: snapshot.rename && snapshot.rename.operation?.operationId === operationId ? { ...snapshot.rename, operation: state } : snapshot.rename });
      if (TERMINAL.has(op.status)) return state;
      if (now() - started > maxPollMs) return { ...state, error: "The operation is still running; check again later." };
      await sleep(pollIntervalMs); assertAccount(gen);
    }
  }
  /** `onAccepted`: el servidor ya tiene la operación; lo que sigue es esperar a que la termine. */
  async function startBulk(kind: Exclude<CatalogBulkKind, "TAG_RENAME">, patch?: CatalogMetadataPatch, tagsOp?: CatalogBulkTagsOp, sharing?: CatalogBeatSharing, onAccepted?: () => void): Promise<BulkState> {
    const gen = generation;
    const { selectionId, selectionVersion } = requireCommandsEnabled();
    if (kind === "BULK_PATCH" && !sharing && !tagsOp && (!patch || Object.keys(patch).length === 0)) throw new CatalogApiError(400, "INPUT_INVALID", "There are no changes to apply.", { reason: "EMPTY_PATCH" });
    const op = await commands.createBulkOperation({ kind, selectionId, selectionVersion, patch, tagsOp, sharing, idempotencyKey: newKey() }); assertAccount(gen);
    const stillSelected = () => snapshot.selection.selectionId === selectionId; // no, si mientras tanto se limpió o se empezó otra
    if (stillSelected()) setSelection({ status: "frozen" });
    set({ bulk: bulkOf(op) });
    onAccepted?.();
    const final = await pollBulk(op.operationId, gen);
    // la selección fue consumida por la operación: el servidor la dejó FROZEN; la UI vuelve a «sin selección» tras el reporte
    if (stillSelected()) setSelection({ ...emptySelection() });
    return final;
  }

  // ---- facetas globales (T06) con cache acotado por scope/q/revisión ----
  async function loadFacets({ scope = "ACTIVE", q = "", revision, limit }: { scope?: CatalogState; q?: string; revision: string; limit?: number }): Promise<CatalogFacetsPage> {
    const key = `${scope}|${q.trim().toLowerCase()}|${revision}|${limit ?? ""}`;
    const hit = facets.get(key);
    if (hit) { facets.delete(key); facets.set(key, hit); return hit.page; }
    const gen = generation;
    const page = await api.facets({ scope, q: q || undefined, limit }); assertAccount(gen);
    facets.set(key, { page, at: now() });
    trimOldest(facets, facetsCacheMax);
    set({ facetsCacheSize: facets.size });
    return page;
  }
  function invalidateFacets(): void { facets.clear(); set({ facetsCacheSize: 0 }); }

  // ---- rename global (ACTIVE + TRASH): preview → confirmación → operación durable → progreso ----
  function openRename(from: string): void { const key = normalizeTagKey(from); set({ rename: { from: key, to: key, stage: "name", preview: null, operation: null, error: null } }); }
  function setRenameTarget(to: string): void { const r = snapshot.rename; if (r && r.stage === "name") set({ rename: { ...r, to } }); }
  async function previewRename(): Promise<CatalogRenamePreview | null> {
    const r = snapshot.rename; if (!r) return null; const gen = generation;
    const to = normalizeTagKey(r.to);
    if (!to || to === r.from) { set({ rename: { ...r, error: "Enter a different name." } }); return null; }
    try { const preview = await commands.renamePreview(r.from, to); assertAccount(gen); if (!snapshot.rename) return null; set({ rename: { ...snapshot.rename, to, stage: "preview", preview, error: null } }); return preview; } catch (error) { if ((error as { code?: string }).code === "STORE_TORN_DOWN") return null; if (snapshot.rename) set({ rename: { ...snapshot.rename, error: messageOf(error) } }); return null; }
  }
  async function confirmRename(): Promise<BulkState | null> {
    const r = snapshot.rename; if (!r || r.stage !== "preview" || !r.preview) return null; const gen = generation;
    try {
      const op = await commands.renameTag(r.from, r.to, newKey()); assertAccount(gen);
      set({ rename: { ...snapshot.rename!, stage: "running", operation: bulkOf(op) } });
      const final = await pollBulk(op.operationId, gen);
      set({ rename: { ...snapshot.rename!, operation: final, stage: final.report.completed ? "done" : final.status === "FAILED" ? "error" : "partial", error: final.status === "BLOCKED" ? final.error : final.report.completed ? null : `Rename ${final.status === "CONFLICT" ? "stopped by an outside change" : final.status.toLowerCase()}: ${final.report.confirmed}/${final.report.total} confirmed.` } });
      invalidateFacets();
      return final;
    } catch (error) { if ((error as { code?: string }).code === "STORE_TORN_DOWN") return null; set({ rename: { ...snapshot.rename!, stage: "error", error: messageOf(error) } }); return null; }
  }
  function backRename(): void { const r = snapshot.rename; if (r && r.stage === "preview") set({ rename: { ...r, stage: "name", preview: null } }); }
  function closeRename(): void { set({ rename: null }); }

  // ---- ciclo de vida por cuenta ----
  async function teardown(): Promise<void> {
    generation++;
    selectionGeneration++;
    const sel = snapshot.selection.selectionId;
    facets.clear();
    snapshot = { selection: emptySelection(), bulk: null, rename: null, facetsCacheSize: 0, accountId: options.accountId() };
    emit();
    if (sel) await releaseQuietly(sel);
  }

  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    selectAll, toggle, clearSelection, onFiltersChanged, onSortChanged, onRevisionChanged, dismissNotice, refreshFlags, isSelected,
    startBulk,
    loadFacets, invalidateFacets,
    openRename, setRenameTarget, previewRename, confirmRename, backRename, closeRename,
    teardown, consumerId,
  });
}
export type CatalogInteractionStore = ReturnType<typeof createCatalogInteractionStore>;
export function useCatalogInteraction(store: CatalogInteractionStore): InteractionSnapshot { return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot); }

/** El renombrado global de un tag tal como lo pinta la Gallery (vista previa → confirmación → operación durable). */
export function renameView(store: Pick<CatalogInteractionStore, "openRename" | "setRenameTarget" | "previewRename" | "backRename" | "closeRename">, rename: RenameState | null, confirm: () => void) {
  return {
    tagRename: rename && { oldTag: rename.from, newTag: rename.to, stage: rename.stage === "name" ? "name" as const : "confirm" as const },
    busy: rename?.stage === "running", error: rename?.error ?? null, affectedCount: (rename?.preview?.countActive ?? 0) + (rename?.preview?.countTrash ?? 0),
    open: store.openRename, setNewTag: store.setRenameTarget, onContinue: () => { void store.previewRename(); }, back: store.backRename, cancel: store.closeRename, confirm,
  };
}

/** Resultado de una operación en lote: bloqueada o a medias es un error; completa, un éxito. */
function bulkNotice(action: string, { status, error, report }: BulkState): Notice | null {
  if (status === "BLOCKED") return error ? errorNotice(error) : null;
  const text = `${action}: ${report.confirmed}/${report.total} confirmed${report.completed ? "" : ` (${status.toLowerCase()})`}.`;
  return report.completed ? successNotice(text) : errorNotice(text);
}

export function createGallerySelection({ store: interactionStore, query, ordinalOf, residentIds, setSelectMode, setNotice, refreshAfterMutation }: {
  store: Pick<CatalogInteractionStore, "toggle" | "getSnapshot" | "clearSelection" | "selectAll" | "startBulk" | "confirmRename" | "closeRename">;
  query: InteractionQuery;
  ordinalOf(beatId: string): number | undefined;
  /** The cards on screen: after a Shift range their marks are read again from the server. */
  residentIds?: () => string[];
  setSelectMode(value: boolean): void;
  setNotice(value: Notice | null): void;
  refreshAfterMutation(): void;
}) {
  function toggleSelection(beat: Beat | null, shiftKey: boolean) {
    if (!beat) { setSelectMode(true); return; }
    void interactionStore.toggle(beat.id, { shiftKey, ordinal: ordinalOf(beat.id) ?? null, query, residentIds }).catch(() => {});
  }
  function toggleSelectAll() {
    const { status, defaultSelected } = interactionStore.getSnapshot().selection;
    if (status === "active" && defaultSelected) void interactionStore.clearSelection();
    else void interactionStore.selectAll(query).catch(() => {});
  }
  function clearSelection() { void interactionStore.clearSelection(); }
  function finishSelection() { setSelectMode(false); void interactionStore.clearSelection(); }
  /** Se cumple cuando el servidor acepta el cambio (la ventana ya puede cerrarse) y falla si no lo acepta (lo escrito sigue en ella). */
  function applyBulkUpdate(updates: Partial<Beat>, options?: { tagsMode?: "add" | "replace" | "remove"; privacy?: CatalogBeatSharing["privacy"] }): Promise<void> {
    // r4 T16/V09: "añadir"/"quitar" tags en lote es BULK_PATCH con tagsOp (add/remove), nunca un reemplazo del set; "reemplazar"
    // sigue siendo un patch.tags normal (ya validado por el servidor, un solo lote con reporte).
    const tagsMode = updates.tags && options?.tagsMode ? options.tagsMode : null;
    const patch: CatalogMetadataPatch = {};
    if (updates.bpm !== undefined) patch.bpm = updates.bpm;
    if (updates.key !== undefined) patch.key = updates.key;
    if (updates.rating !== undefined) patch.rating = updates.rating;
    if (updates.color !== undefined) patch.color = updates.color;
    if (updates.color2 !== undefined) patch.color2 = updates.color2;
    if (updates.tags && tagsMode === "replace") patch.tags = [...updates.tags];
    const tagsOp = updates.tags && (tagsMode === "add" || tagsMode === "remove") ? { op: tagsMode, tags: [...updates.tags] } : undefined;
    const sharing = options?.privacy ? { privacy: options.privacy } : undefined;
    return new Promise((resolve, reject) => {
      let accepted = false;
      const onAccepted = () => { accepted = true; resolve(); };
      void interactionStore.startBulk("BULK_PATCH", patch, tagsOp, sharing, onAccepted).then((r) => {
        const report = bulkNotice("Bulk edit", r);
        setNotice(sharing && r.report.notExecuted > 0 && report
          ? errorNotice(report.text + " Visibility is set by the folder for beats in folders.")
          : report);
        setSelectMode(false);
        refreshAfterMutation();
      }).catch((e) => { if (accepted) setNotice(errorNotice(String(e?.message ?? e))); else reject(e); });
    });
  }
  function handleRemoveBulk() {
    void interactionStore.startBulk("BULK_TRASH").then((r) => {
      setNotice(bulkNotice("Moved to trash", r));
      setSelectMode(false);
      refreshAfterMutation();
    }).catch((e) => setNotice(errorNotice(String(e?.message ?? e))));
  }

  function confirmTagRename() {
    void interactionStore.confirmRename().then((final) => {
      if (final?.report.completed) {
        setNotice(successNotice(`Tag renamed: ${final.report.confirmed} beats.`));
        interactionStore.closeRename();
      } else if (final) {
        const failure = interactionStore.getSnapshot().rename?.error;
        setNotice(failure ? errorNotice(failure) : null);
      }
      refreshAfterMutation();
    });
  }

  return { toggleSelection, toggleSelectAll, clearSelection, finishSelection, applyBulkUpdate, handleRemoveBulk, confirmTagRename };
}
