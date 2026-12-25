import type { CatalogOrder, CatalogQueryFilters, CatalogSort } from "./catalogApi";
import type { CatalogInteractionStore, InteractionQuery, SelectionStatus } from "./catalogInteractionStore";
import { LEGACY_UNRESOLVABLE_COPY, createHistoryWriter, parseLegacyBgPage, readNavigationState } from "./catalogNavigation";
import { playbackFiltersKey, withFolderScope } from "./catalogQueryIdentity";
import { infoNotice, type Notice } from "../../../lib/notice";
import { reportError } from "../../analytics/analytics";
import type { CatalogPlaybackSession, PlaybackQuery } from "./catalogPlaybackSession";
import type { CatalogQueryStore, CatalogStoreSnapshot } from "./catalogQueryStore";

const SEARCH_DEBOUNCE_MS = 250;
/** The tags did not arrive: asked again after 2, 4 and 8 s. */
const FACETS_RETRIES = 3;
const FACETS_RETRY_MS = 2_000;

interface FilterDraft {
  search: string;
  includedTags: ReadonlySet<string>;
  excludedTags: ReadonlySet<string>;
}

interface QueryFacets {
  revision: string;
  tags: string[];
  /** Ola 6: the fixed «Shared» tag (only with Cowork): how many shared beats I see. */
  shared?: { count: number } | null;
}

interface QuerySessionPorts {
  store: Pick<CatalogQueryStore, "startedFromSeed" | "revalidate" | "loadFirst" | "loadLegacy" | "loadResume" | "setQuery" | "setSort" | "notifyLibraryChanged"> & {
    getSnapshot: () => Pick<CatalogStoreSnapshot, "filters" | "sort" | "order" | "revision">;
  };
  interaction: Pick<CatalogInteractionStore, "onFiltersChanged" | "onSortChanged" | "onRevisionChanged" | "loadFacets" | "invalidateFacets" | "refreshFlags"> & {
    getSnapshot: () => { selection: { status: SelectionStatus } };
  };
  playback: Pick<CatalogPlaybackSession, "setQuery">;
  history: Pick<ReturnType<typeof createHistoryWriter>, "pushQuery" | "replaceAnchor">;
  schedule: (callback: () => void, ms: number) => () => void;
  /** Ola 4: the server has folders, so the Gallery shows the beats outside every folder and a folder can be opened (withFolderScope). */
  folders?: boolean;
}

export function createCatalogQuerySession({ store, interaction, playback, history, schedule, folders = false }: QuerySessionPorts) {
  const scoped = (filters: CatalogQueryFilters) => withFolderScope(filters, folders);
  function start({ snapshot, readSearch, readHistoryState, setDraft, setNotice }: {
    snapshot: Pick<CatalogStoreSnapshot, "filters" | "sort" | "order">;
    readSearch: () => string;
    readHistoryState: () => unknown;
    setDraft: (filters: CatalogQueryFilters) => void;
    setNotice: (notice: Notice) => void;
  }): void {
    // El bloque sembrado se revalida sin vaciar la Gallery.
    if (store.startedFromSeed()) { void store.revalidate(); return; }
    const search = readSearch();
    const legacy = parseLegacyBgPage(search);
    if (legacy.kind === "offset") { void store.loadLegacy(legacy.offset); return; }
    if (legacy.kind === "invalid") { setNotice(infoNotice(LEGACY_UNRESOLVABLE_COPY)); void store.loadFirst(); return; }
    const read = readNavigationState(search, readHistoryState());
    const nav = { ...read, filters: scoped(read.filters) };
    if (nav.filters.q || nav.filters.includeTags.length || nav.filters.excludeTags.length || nav.sort !== snapshot.sort || nav.order !== snapshot.order || nav.filters.state !== snapshot.filters.state || nav.filters.folder !== snapshot.filters.folder) {
      setDraft(nav.filters);
      void store.setQuery(nav.filters, nav.sort, nav.order);
      return;
    }
    if (nav.anchor) { void store.loadResume(nav.anchor); return; }
    void store.loadFirst();
  }

  function deferFilters({ search, includedTags, excludedTags }: FilterDraft, fallbackRevision: string): () => void {
    const q = search.trim();
    return schedule(() => {
      // El orden puede haber cambiado mientras el filtro estaba pendiente.
      const current = store.getSnapshot();
      const filters = scoped({ ...current.filters, q, includeTags: [...includedTags].sort(), excludeTags: [...excludedTags].sort() });
      const same = filters.q === current.filters.q && filters.includeTags.join(",") === current.filters.includeTags.join(",") && filters.excludeTags.join(",") === current.filters.excludeTags.join(",");
      if (same) return;
      void interaction.onFiltersChanged({ filters, sort: current.sort, revision: current.revision ?? fallbackRevision });
      void store.setQuery(filters, current.sort, current.order);
    }, SEARCH_DEBOUNCE_MS);
  }

  /** Ola 4: opens a folder (the same Gallery, with its beats) or, with null, goes back to the Gallery. The search and the tags stay as they are. */
  function openFolder(folder: string | null, fallbackRevision: string): void {
    const current = store.getSnapshot();
    const { shared: _shared, grant: _grant, ...rest } = current.filters; // Ola 6: a folder is mine only (the server takes `shared` only without one)
    const filters = scoped({ ...(folder ? rest : current.filters), folder: folder ?? undefined });
    if (filters.folder === current.filters.folder) return;
    void interaction.onFiltersChanged({ filters, sort: current.sort, revision: current.revision ?? fallbackRevision });
    void store.setQuery(filters, current.sort, current.order);
  }

  /** Ola 6: the fixed «Shared» tag: only the beats friends share with me, or back to everything. The search and the tags stay. */
  function setSharedOnly(on: boolean, fallbackRevision: string): void {
    const current = store.getSnapshot();
    if (Boolean(current.filters.shared && !current.filters.grant) === on) return;
    const { shared: _shared, folder: _folder, grant: _grant, ...rest } = current.filters;
    const filters = scoped(on ? { ...rest, shared: "only" } : rest);
    void interaction.onFiltersChanged({ filters, sort: current.sort, revision: current.revision ?? fallbackRevision });
    void store.setQuery(filters, current.sort, current.order);
  }

  /** Ola 6: opens a folder a friend shares with me (its grant: the same Gallery with its beats) or, with null, goes back. The search and the
   *  tags stay as they are (a shared folder opens without them, as the piles show only then). */
  function openSharedFolder(grant: string | null, fallbackRevision: string): void {
    const current = store.getSnapshot();
    if ((current.filters.grant ?? null) === grant) return;
    const { shared: _shared, folder: _folder, grant: _grant, ...rest } = current.filters;
    const filters = scoped(grant ? { ...rest, shared: "only", grant } : rest);
    void interaction.onFiltersChanged({ filters, sort: current.sort, revision: current.revision ?? fallbackRevision });
    void store.setQuery(filters, current.sort, current.order);
  }

  // A flip of direction also shows another sequence: the Shift anchor starts again, like with another sort.
  function setSort(sort: CatalogSort, order: CatalogOrder): void {
    interaction.onSortChanged(sort);
    void store.setSort(sort, order);
  }

  function syncPlayback(query: PlaybackQuery): void {
    void playback.setQuery(query);
  }

  function syncRevision(revision: CatalogStoreSnapshot["revision"]): void {
    if (revision) interaction.onRevisionChanged(revision);
  }

  function syncQueryHistory(snapshot: CatalogStoreSnapshot, lastKey: string | null): string | null {
    if (snapshot.status === "idle" || snapshot.status === "resolving") return lastKey;
    const key = snapshot.queryKey;
    if (lastKey !== null && lastKey !== key) history.pushQuery({ filters: snapshot.filters, sort: snapshot.sort, order: snapshot.order, anchor: null });
    return key;
  }

  function syncAnchor(snapshot: CatalogStoreSnapshot): void {
    if (!snapshot.resumeCursor || snapshot.status !== "ready" || snapshot.legacy) return;
    // En el primer bloque, una recarga puede usar la copia local (E66).
    history.replaceAnchor({ filters: snapshot.filters, sort: snapshot.sort, order: snapshot.order, anchor: snapshot.firstOrdinal > 0 ? snapshot.resumeCursor : null });
  }

  function loadFacets(snapshot: CatalogStoreSnapshot, receive: (facets: QueryFacets) => void): (() => void) | undefined {
    const { revision, provisional, status } = snapshot;
    if (!revision || provisional || !["ready", "empty", "no-results"].includes(status)) return;
    let cancelled = false;
    let cancelRetry: (() => void) | undefined;
    const read = (failures: number) => {
      void interaction.loadFacets({ scope: "ACTIVE", q: "", revision, limit: 240 }).then((page) => {
        if (cancelled) return;
        receive({ revision, tags: page.items.map((f) => f.label || f.key), shared: page.sharedFacet ? { count: page.sharedFacet.count } : null });
      }).catch((error) => {
        if (cancelled) return;
        if (failures < FACETS_RETRIES) cancelRetry = schedule(() => read(failures + 1), FACETS_RETRY_MS * 2 ** failures);
        else reportError(error);
      });
    };
    read(0);
    return () => { cancelled = true; cancelRetry?.(); };
  }

  function syncResidentFlags(blocks: CatalogStoreSnapshot["blocks"]): void {
    const { status } = interaction.getSnapshot().selection;
    if (status !== "active" && status !== "conflict") return;
    const ids = blocks.flatMap((block) => block.items.map((item) => item.id));
    void interaction.refreshFlags(ids).catch(() => {});
  }

  function refreshAfterMutation(): void {
    store.notifyLibraryChanged();
    interaction.invalidateFacets();
  }

  async function reloadLibrary(): Promise<void> {
    await store.loadFirst();
    interaction.invalidateFacets();
  }

  return { start, deferFilters, openFolder, setSharedOnly, openSharedFolder, setSort, syncPlayback, syncRevision, syncQueryHistory, syncAnchor, loadFacets, syncResidentFlags, refreshAfterMutation, reloadLibrary };
}

interface GalleryQueryView {
  catalog: CatalogStoreSnapshot;
  draft: FilterDraft;
  facets: QueryFacets;
}

/** What the header and the folders show of the query: its search, its tags, its order and where the Gallery is. */
export function queryFilters({ catalog, draft, facets }: GalleryQueryView) {
  const { filters, shownFilters } = catalog;
  return {
    ...draft, sortBy: catalog.sort, sortOrder: catalog.order, allTags: facets.tags,
    /** The tags of this revision came back (the header's row is complete). */
    tagsKnown: facets.revision !== "",
    /** The open folder, the one of the cards on show (head, piles and cards change together). */
    folderId: shownFilters.folder ?? null,
    /** The fixed «Shared» tag. */
    sharedFacet: facets.shared ?? null,
    sharedOnly: filters.shared === "only" && !filters.grant,
    /** The open shared folder (its grant). */
    sharedFolderGrant: (shownFilters.shared && shownFilters.grant) || null,
    /** Another query is loading behind the cards on show: the open folder is on its way out. */
    changing: catalog.previous,
  };
}

export function createGalleryQuerySession(initialFilters: CatalogQueryFilters, { folders = false }: { /** Ola 4: the server has folders. */ folders?: boolean } = {}) {
  const history = createHistoryWriter();
  const listeners = new Set<() => void>();
  let draft = toDraft(initialFilters);
  let facets: QueryFacets = { revision: "", tags: [] };
  let started = false;
  let lastQueryKey: string | null = null;
  let cancelFilters: (() => void) | undefined;
  let cancelFacets: (() => void) | undefined;
  let previous: {
    catalog: CatalogStoreSnapshot;
    draft: FilterDraft;
    fallbackRevision: string;
    revision: string;
    filtersKey: string;
    residentKey: string;
    query: ReturnType<typeof createCatalogQuerySession>;
  } | null = null;

  function toDraft({ q, includeTags, excludeTags }: CatalogQueryFilters): FilterDraft {
    return { search: q, includedTags: new Set(includeTags), excludedTags: new Set(excludeTags) };
  }

  function emit(): void { for (const listener of listeners) listener(); }

  function updateDraft(next: FilterDraft): void {
    draft = next;
    emit();
  }

  function setSearch(search: string): void {
    if (search !== draft.search) updateDraft({ ...draft, search });
  }

  function handleTagClick(tag: string, event: { altKey?: boolean }): void {
    const target = event?.altKey ? "excludedTags" : "includedTags";
    const opposite = event?.altKey ? "includedTags" : "excludedTags";
    const toggled = new Set(draft[target]);
    if (!toggled.delete(tag)) toggled.add(tag);
    const next = { ...draft, [target]: toggled };
    if (draft[opposite].has(tag)) {
      const remaining = new Set(draft[opposite]);
      remaining.delete(tag);
      next[opposite] = remaining;
    }
    updateDraft(next);
  }

  function clearTagFilters(): void {
    updateDraft({ ...draft, includedTags: new Set(), excludedTags: new Set() });
  }

  function bind({ store, interaction, playback }: Pick<QuerySessionPorts, "interaction" | "playback"> & { store: CatalogQueryStore }) {
    const query = createCatalogQuerySession({
      store, interaction, playback, history, folders,
      schedule(callback, ms) {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    });
    let view: GalleryQueryView | undefined;
    function getSnapshot(): GalleryQueryView {
      const catalog = store.getSnapshot();
      if (!view || view.catalog !== catalog || view.draft !== draft || view.facets !== facets) {
        view = { catalog, draft, facets };
      }
      return view;
    }

    function subscribe(listener: () => void): () => void {
      const unsubscribe = store.subscribe(listener);
      listeners.add(listener);
      return () => { unsubscribe(); listeners.delete(listener); };
    }

    // El store puede publicar varias veces antes de que React confirme un render.
    // Las reacciones usan esa vista confirmada y conservan el orden de los efectos originales.
    function commit({ catalog, draft }: GalleryQueryView, publishedQuery: InteractionQuery, fallbackRevision: string, setNotice: (notice: Notice) => void): void {
      const { revision } = publishedQuery;
      const filtersKey = playbackFiltersKey(catalog.filters);
      const residentKey = `${catalog.firstOrdinal}:${catalog.endOrdinal}:${catalog.queryGeneration}`;
      const before = previous;
      const old = before?.catalog;
      const serviceChanged = before?.query !== query;
      previous = { catalog, draft, fallbackRevision, revision, filtersKey, residentKey, query };

      if (!started) {
        started = true;
        query.start({
          snapshot: catalog,
          readSearch: () => typeof window !== "undefined" ? window.location.search : "",
          readHistoryState: () => typeof window !== "undefined" ? window.history.state : null,
          setDraft: (filters) => updateDraft(toDraft(filters)),
          setNotice,
        });
      }
      if (old?.queryKey !== catalog.queryKey || old.status !== catalog.status) {
        lastQueryKey = query.syncQueryHistory(catalog, lastQueryKey);
      }
      if (old?.resumeCursor !== catalog.resumeCursor || old.status !== catalog.status) query.syncAnchor(catalog);
      if (!before || serviceChanged || before.fallbackRevision !== fallbackRevision ||
          before.draft.search !== draft.search || before.draft.includedTags !== draft.includedTags ||
          before.draft.excludedTags !== draft.excludedTags) {
        cancelFilters?.();
        cancelFilters = query.deferFilters(draft, fallbackRevision);
      }
      if (before?.filtersKey !== filtersKey || old?.sort !== catalog.sort || old.order !== catalog.order || before.revision !== revision) query.syncPlayback({ ...publishedQuery, order: catalog.order });
      if (serviceChanged || old?.revision !== catalog.revision) query.syncRevision(catalog.revision);
      if (serviceChanged || old?.revision !== catalog.revision || old.status !== catalog.status || old.provisional !== catalog.provisional) {
        cancelFacets?.();
        cancelFacets = query.loadFacets(catalog, (next) => { facets = next; emit(); });
      }
      if (serviceChanged || before?.residentKey !== residentKey) query.syncResidentFlags(catalog.blocks);
    }

    const { setSort, refreshAfterMutation, reloadLibrary } = query;
    // Ola 6: a shared beat accepted or left changes the Gallery but not my library's revision, so its tags («Shared» included) are asked
    // for again now, not only when the revision moves.
    const refreshShared = () => {
      refreshAfterMutation();
      cancelFacets?.();
      cancelFacets = query.loadFacets(store.getSnapshot(), (next) => { facets = next; emit(); });
    };
    const openFolder = (folder: string | null) => query.openFolder(folder, previous?.fallbackRevision ?? "");
    const setSharedOnly = (on: boolean) => query.setSharedOnly(on, previous?.fallbackRevision ?? "");
    const openSharedFolder = (grant: string | null) => query.openSharedFolder(grant, previous?.fallbackRevision ?? "");
    return { subscribe, getSnapshot, commit, setSort, openFolder, setSharedOnly, openSharedFolder, refreshAfterMutation, refreshShared, reloadLibrary };
  }

  function dispose(): void {
    history.cancelPending();
    cancelFilters?.();
    cancelFacets?.();
    previous = null;
  }

  return { bind, dispose, setSearch, handleTagClick, clearTagFilters };
}
