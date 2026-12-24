// T16 / V08-A — Resolución de la composición por autoridad y servicios del provider POSTGRES (plan B §3; NATIVO r2.1 §2/§3.3).
// Se resuelve GET /context ANTES de elegir adaptador: `ready` → POSTGRES (store acotado V04, InteractionStore V07-A, sesión musical V06, medios T14,
// mutaciones T13, transferencias T12); cualquier otro estado → bloqueado (fail-closed, sin fallback a INDEX). El cambio de cuenta
// invalida y remonta: todos los servicios tienen teardown por cuenta.
import { useEffect, useMemo, useRef, useState } from "react";
import { createCatalogApi, DEFAULT_FILTERS, filtersKey, type CatalogApi, type CatalogContext } from "./catalogApi";
import { withFolderScope } from "./catalogQueryIdentity";
import { createCatalogFoldersApi, type CatalogFoldersApi } from "./catalogFoldersApi";
import { createCatalogHistoryApi, type CatalogHistoryApi } from "./catalogHistoryApi";
import { createCatalogCoworkApi, type CatalogCoworkApi, type CoworkTarget } from "./catalogCoworkApi";
import { createCoworkReplacer, type CoworkReplace } from "./coworkBeatEdit";
import { createSharedItems, isSharedKey, type SharedItems } from "./catalogSharedItems";
import { createMyProfileApi, type MyProfileApi } from "../../profile/myProfileApi";
import { createLooksApi, type LooksApi } from "../../looks/looksApi";
import { createBuyerApi, type BuyerApi } from "../../store/buyerApi";
import { createSellerApi } from "../../store/seller/sellerApi";
import { createSelectedBeatsReader } from "../../store/seller/selectedBeats";
import type { SellingService } from "../../store/seller/useSelling";
import { createReportApi, type ReportApi } from "../../moderation/reportApi";
import { browserFirstBlockCache, identityOf, type FirstBlockCache } from "./catalogFirstBlockCache";
import { parseLegacyBgPage, readNavigationState } from "./catalogNavigation";
import { chooseLibraryComposition, type LibraryComposition } from "./catalogComposition";
import { isMp3Master } from "./catalogFileKinds";
import { createCatalogCommandsApi } from "./catalogCommandsApi";
import { createSharesApi, type SharesApi } from "../../sharing/sharesApi";
import { createCatalogInteractionStore, type CatalogInteractionStore } from "./catalogInteractionStore";
import { createCatalogMediaClient, type CatalogMediaClient } from "./catalogMediaClient";
import { coverThumbs } from "../../../lib/coverThumbs";
import { createCatalogMutations, type CatalogMutations } from "./catalogMutations";
import { prepareCatalogFiles } from "./catalogFilePrep";
import { createCatalogPlaybackSession, type CatalogPlaybackSession, type PlaybackApi } from "./catalogPlaybackSession";
import { createCatalogQueryStore, type CatalogQueryStore } from "./catalogQueryStore";
import { createCatalogTransfer } from "./catalogTransfer";
import { createLazyDirectPort, type DirectPort } from "./catalogDirectTypes";
import { createPrefixCache, type PrefixCache } from "./catalogPrefixCache";
import { createArtworkCache, type ArtworkCache } from "./catalogArtworkCache";
import { createCatalogLocalCaches, type CatalogLocalCaches } from "./catalogLocalCaches";
import type { MainPackCoordinator } from "./catalogMainPack";
import { createMainPackService, createPlaybackSetCache, startDirectPreconnect } from "./catalogServiceLifecycle";
import type { LibraryCompositionState } from "./LibraryCompositionGate";
import { registerPerfSource } from "../../perf/perfMonitor";

export interface CatalogServices {
  api: CatalogApi;
  store: CatalogQueryStore;
  interaction: CatalogInteractionStore;
  playback: CatalogPlaybackSession;
  media: CatalogMediaClient;
  mutations: CatalogMutations;
  /** Copia local del primer bloque (E66), si está disponible: para invalidar beats concretos tras mutaciones que cambian lo que se ve. */
  firstBlockCache?: FirstBlockCache | null;
  /** E75: coordinador del MAIN de prefijos (null si el servidor no lo anuncia o no hay plano directo/caché). */
  mainPack?: MainPackCoordinator | null;
  /** E80: uso y limpieza de las copias locales de este dispositivo (Settings). */
  localCaches?: CatalogLocalCaches;
  /** Ola 3: packs y enlaces del dueño; null si el servidor no anuncia `capabilities.sharing` (los controles siguen «Coming soon»). */
  inboxSend?: SharesApi["sendToFriend"];
  shares?: SharesApi | null;
  /** Ola 4: the owner's folders; null unless the server announces `capabilities.folders` (nothing is drawn and nothing is asked). */
  folders?: CatalogFoldersApi | null;
  visibility?: boolean;
  /** Ola 4: the owner's profile (its @ and line); null unless the server announces `capabilities.profile`. */
  profile?: MyProfileApi | null;
  moderation?: ReportApi;
  /** Ola 6: versions of one's own beats; null unless the server announces `capabilities.history`. */
  history?: CatalogHistoryApi | null;
  /** Ola 6: collaborating on a friend's beats; null unless the server announces `capabilities.cowork`. */
  cowork?: CatalogCoworkApi | null;
  /** Ola 6: the beats friends share with me, mixed in the Gallery (with `cowork` only). */
  sharedItems?: SharedItems | null;
  /** Ola 6: files and cover of a friend's beat, replaced through its grant (with `cowork` and Direct only). */
  coworkReplace?: ((target: CoworkTarget) => CoworkReplace) | null;
  /** Ola 8: the account's BeatGaler picture; null unless the server announces `capabilities.looks`. */
  looks?: LooksApi | null;
  /** Ola 7: selling beats, and my purchases; null unless the server announces `capabilities.store`. */
  selling?: SellingService | null;
  purchases?: BuyerApi | null;
  teardown(): Promise<void>;
}
export interface UseLibraryCompositionOptions {
  accountId: string | null;
  api?: CatalogApi;
  fetchImpl?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string | null;
  csrf?: () => string | null;
  /** Copia local del primer bloque (por defecto IndexedDB del navegador). */
  firstBlockCache?: FirstBlockCache;
  /** `location.search` de arranque (pruebas); por defecto window.location.search. */
  initialSearch?: () => string;
}

const STARTUP_CACHE_GRACE_MS = 40;

// Consulta de arranque cacheable: solo la del primer bloque (sin bgPage legacy ni ancla de reapertura, ni en la URL ni en history.state).
function startupQuery(search: string, folders: boolean) {
  if (parseLegacyBgPage(search).kind !== "none") return null;
  const nav = readNavigationState(search, typeof window !== "undefined" ? window.history.state : null);
  return nav.anchor ? null : { filters: withFolderScope(nav.filters, folders), sort: nav.sort, order: nav.order };
}
/** Ola 4: the server announces folders. */
const hasFolders = (context: Pick<CatalogContext, "capabilities">) => context.capabilities?.folders === true;

/** Servicios POSTGRES para una cuenta: creados una vez por (cuenta, época) y liberados juntos. */
export function createCatalogServices({ api, accountId, context, fetchImpl, baseUrl, token, csrf, firstBlockCache, direct, prefixCache: prefixCacheIn, artworkCache: artworkCacheIn, prefixSyncDelayMs, directPreconnectDelayMs }: { api: CatalogApi; accountId: string; context: { authority_era: string; authority_epoch: string } & Partial<CatalogContext>; fetchImpl?: typeof fetch; baseUrl?: () => string; token?: () => string | null; csrf?: () => string | null; firstBlockCache?: FirstBlockCache; direct?: DirectPort | null; prefixCache?: PrefixCache | null; artworkCache?: ArtworkCache | null; prefixSyncDelayMs?: number | null; /** E73 (D): null lo desactiva; por defecto solo con el puerto real. */ directPreconnectDelayMs?: number | null }): CatalogServices {
  const common = { fetchImpl, baseUrl, token, csrf, headers: () => ({ era: context.authority_era, epoch: context.authority_epoch }) };
  const commands = createCatalogCommandsApi(common);
  // Direct B: el navegador habla con Telegram si el servidor lo anuncia (capabilities.direct). E77: es el único transporte de archivos; sin él no hay
  // subidas ni lecturas (error claro), nunca bytes a través del Cloud.
  const directPort: DirectPort | null = direct !== undefined ? direct : context.capabilities?.direct === true
    ? createLazyDirectPort({ enabled: () => true, load: async () => {
        // Solo desarrollo: el LAB de navegador con Telegram simulado sustituye MTProto por su doble HTTP (catalogLabDirectPort). En producción esta rama no existe.
        const lab = import.meta.env.DEV ? (import.meta.env.VITE_CATALOG_LAB_DIRECT as string | undefined) : undefined;
        return lab ? (await import("./catalogLabDirectPort")).createLabDirectPort(lab) : (await import("./catalogDirectPort")).createWebDirectPort();
      } }) : null;
  const transfer = createCatalogTransfer({ ...common, direct: directPort });
  const preconnectDelay = directPreconnectDelayMs === undefined ? (direct === undefined ? 250 : null) : directPreconnectDelayMs;
  const disposePreconnect = startDirectPreconnect(directPort, preconnectDelay);
  // Cada primer bloque confirmado por PostgreSQL renueva la copia local de arranque de su identidad exacta (cuenta/vault/era/época/generación).
  const identity = firstBlockCache?.available && context.user_id && context.vault_id && context.generation_id ? identityOf(accountId, context as CatalogContext) : null;
  const cowork = context.capabilities?.cowork === true ? createCatalogCoworkApi(common) : null;
  // E79: caché persistente de portadas originales (IndexedDB; clave = cuenta + época + archivo + revisión). Se abre al pedir la primera portada.
  const artworkCache: ArtworkCache | null = artworkCacheIn !== undefined ? artworkCacheIn : typeof indexedDB !== "undefined" ? createArtworkCache() : null;
  // E71: caché local de prefijos (IndexedDB; clave = cuenta + SHA-256 del archivo completo). La subida guarda el prefijo de los bytes originales.
  const prefixCache: PrefixCache | null = prefixCacheIn !== undefined ? prefixCacheIn : typeof indexedDB !== "undefined" ? createPrefixCache() : null;
  const ownMedia = createCatalogMediaClient({ ...common, accountId: () => accountId, direct: directPort, prefixCache, artworkCache });
  // Ola 6: con Cowork, la lista trae lo compartido mezclado; cada beat compartido entra con su clave y todo lo suyo va por su permiso.
  const sharedItems = cowork ? createSharedItems({ cowork, media: ownMedia }) : null;
  const media: CatalogMediaClient = sharedItems ? Object.freeze({ ...ownMedia,
    loadArtwork: (ref, beatId, options) => (isSharedKey(beatId) ? sharedItems.loadArtwork(ref, beatId, options) : ownMedia.loadArtwork(ref, beatId, options)) } satisfies CatalogMediaClient) : ownMedia;
  const store = createCatalogQueryStore({ api: sharedItems ? sharedItems.wrapApi(api) : api, accountId, initialFilters: withFolderScope(DEFAULT_FILTERS, hasFolders(context)), onFirstPage: identity && firstBlockCache ? (page, q) => { if (page.authorityEra === identity.era && page.epoch === identity.epoch && page.generationId === identity.generationId) void firstBlockCache.write(identity, q.queryKey, page); } : undefined });
  const interaction = createCatalogInteractionStore({ commands, api, accountId: () => accountId });
  const onMasterPrepared = prefixCache ? (file: Blob, spec: { plainSha256: string; mime?: string | null; filename?: string | null }) => {
    if (isMp3Master(spec)) void prefixCache.putFromBlob({ account: accountId, fileSha256: spec.plainSha256, blob: file }).catch(() => {});
  } : undefined;
  // E75 — MAIN de prefijos: solo con plano directo, caché local y la capacidad anunciada por el servidor. El coordinador decide (con el recuento
  // de PostgreSQL) cuándo reconstruir: nunca durante un lote de subidas y una sola vez al terminar. La versión de MAIN conocida vive en este navegador.
  const mainPackLifecycle = createMainPackService({ accountId, context, media, prefixCache, directPort });
  const mainPack = mainPackLifecycle.service;
  const mutations = createCatalogMutations({ commands, transfer, accountId: () => accountId, prepareFiles: prepareCatalogFiles, onMasterPrepared,
    onTransferActivity: mainPack ? (e) => { if (e.phase === "start") mainPack.transferStarted(); else mainPack.transferFinished(e.committedMasterMp3); } : undefined });
  // Restauración desde el MAIN en segundo plano, diferida para no competir con el primer bloque ni con la Playbar.
  mainPackLifecycle.scheduleOpen(prefixSyncDelayMs);
  // Comandos musicales del servidor (T14): los sirve `commands` con su mismo transporte (base del Cloud, timeout, CatalogNetworkError,
  // 401 → UNAUTHENTICATED). Antes había aquí un `call` propio sin timeout ni error de red tipado (piloto F1).
  const playbackApi: PlaybackApi = commands;
  const playbackSets = createPlaybackSetCache(commands, accountId);
  const playback = createCatalogPlaybackSession({
    api: playbackApi,
    ...playbackSets.service,
    resolveFile: async (beatId) => { if (sharedItems && isSharedKey(beatId)) return sharedItems.playbackFile(beatId); const d = await commands.getBeat(beatId); return d.playback ? { fileId: d.playback.fileId, version: d.version } : null; },
    // E71: streaming MSE (prefijo local + resto por rangos) cuando el navegador lo admite; si no, descarga completa como antes.
    acquireSource: (fileId, beatId) => (sharedItems && isSharedKey(beatId) ? sharedItems.acquire(beatId) : media.acquireStream(fileId, "player")),
    // Siguiente canción: concesión y prefijo local listos antes de pulsar Next (una precarga fallida solo pierde la ventaja).
    prefetch: (fileId) => { void media.prefetch(fileId).catch(() => {}); },
    accountId: () => accountId,
  });
  // Contexto del informe de rendimiento (`beatgalerreport`): se lee solo al registrar un bloqueo o al pedir el informe.
  const disposePerf = [
    registerPerfSource("media", () => ({ ...media.metrics })),
    registerPerfSource("coverThumbs", () => ({ ...coverThumbs.metrics })),
    registerPerfSource("prefix", () => (prefixCache ? { available: prefixCache.available, ...prefixCache.metrics } : { available: false })),
    registerPerfSource("mainPack", () => {
      if (!mainPack) return { enabled: false };
      const { inflight, batchOpen, dirty, rebuilding, rebuilds, last, lastRestore } = mainPack.state;
      return { inflight, batchOpen, dirty, rebuilding, rebuilds, last: last?.status ?? null, lastRestore: lastRestore ? { status: lastRestore.status, stored: lastRestore.stored, ms: lastRestore.ms } : null };
    }),
  ];
  const disposeBeforePlayback = [mainPackLifecycle.dispose, disposePreconnect, ...disposePerf];
  const disposeAfterInteraction = [
    () => { sharedItems?.teardown(); ownMedia.teardown(); coverThumbs.clear(); }, // the display-size copies of this account's covers too
    () => store.teardown?.(),
    playbackSets.dispose,
  ];
  return Object.freeze({
    api, store, interaction, playback, media, mutations, firstBlockCache: firstBlockCache ?? null, mainPack,
    inboxSend: context.capabilities?.inboxSend ? createSharesApi(common).sendToFriend : undefined,
    shares: context.capabilities?.sharing === true ? createSharesApi(common) : null,
    visibility: context.capabilities?.visibility === true,
    folders: hasFolders(context) ? createCatalogFoldersApi(common) : null,
    profile: context.capabilities?.profile === true ? createMyProfileApi(common) : null,
    looks: context.capabilities?.looks === true ? createLooksApi(common) : null,
    selling: context.capabilities?.store === true ? Object.freeze({ ...createSellerApi(common), selectedBeats: createSelectedBeatsReader({ listBeats: api.listBeats, getSelection: commands.getSelection,
      query: () => { const { filters, sort, order } = store.getSnapshot(); return { ...filters, sort, order }; }, selection: () => interaction.getSnapshot().selection }) }) : null,
    purchases: context.capabilities?.store === true ? createBuyerApi(common) : null,
    moderation: context.capabilities?.reports === true ? createReportApi(common) : undefined,
    history: context.capabilities?.history === true ? createCatalogHistoryApi(common) : null,
    cowork, sharedItems, coworkReplace: cowork && directPort ? createCoworkReplacer({ transfer: { ...common, direct: directPort }, accountId }) : null,
    localCaches: createCatalogLocalCaches({ accountId, firstBlockCache: firstBlockCache ?? null, prefixCache, artworkCache }),
    async teardown() {
      for (const dispose of disposeBeforePlayback) dispose();
      await playback.teardown();
      await interaction.teardown();
      for (const dispose of disposeAfterInteraction) dispose();
      if (directPort) await directPort.close().catch(() => {});
    },
  });
}

/** Hook de composición: resuelve la autoridad por cuenta y expone los servicios POSTGRES o el estado bloqueado. */
export function useLibraryComposition(options: UseLibraryCompositionOptions): { state: LibraryCompositionState; services: CatalogServices | null } {
  const api = useMemo(() => options.api ?? createCatalogApi({ fetchImpl: options.fetchImpl, baseUrl: options.baseUrl, token: options.token, csrf: options.csrf }), [options.api, options.fetchImpl, options.baseUrl, options.token, options.csrf]);
  const [state, setState] = useState<LibraryCompositionState>({ status: "resolving" });
  const servicesRef = useRef<CatalogServices | null>(null);
  const [services, setServices] = useState<CatalogServices | null>(null);
  useEffect(() => {
    let cancelled = false; const controller = new AbortController();
    setState({ status: "resolving" });
    void (async () => {
      const cache = options.firstBlockCache ?? browserFirstBlockCache();
      // Copias locales de esta cuenta leídas en paralelo a /context (no se usan ni muestran hasta que la autoridad responda `ready`).
      const localCandidates = options.accountId && cache.available ? cache.candidates(options.accountId) : null;
      let composition: LibraryComposition;
      try { composition = await chooseLibraryComposition({ api, signal: controller.signal }); } catch (error) {
        composition = { mode: "blocked", resolution: { status: "offline", error: error instanceof Error ? error : new Error(String(error)) } };
      }
      if (cancelled) return;
      // servicios anteriores (otra cuenta/época) se liberan ANTES de montar los nuevos
      const prev = servicesRef.current; servicesRef.current = null; if (prev) void prev.teardown();
      if (composition.mode === "catalog" && options.accountId) {
        const ctx = composition.resolution.context;
        const next = createCatalogServices({ api, accountId: options.accountId, context: ctx, fetchImpl: options.fetchImpl, baseUrl: options.baseUrl, token: options.token, csrf: options.csrf, firstBlockCache: cache });
        // Arranque rápido: SOLO tras /context `ready` y con identidad segura (cuenta confirmada por el Cloud = user_id del contexto). Las
        // copias de otra era/época/generación/vault de esta cuenta se borran; la que coincide se siembra como provisional y se revalida.
        const identity = identityOf(options.accountId, ctx);
        if (!identity) void cache.invalidateAccount(options.accountId);
        else if (cache.available) {
          void cache.invalidateAccount(options.accountId, identity);
          const q = startupQuery(options.initialSearch ? options.initialSearch() : typeof window !== "undefined" ? window.location.search : "", hasFolders(ctx));
          // Si la lectura local aún no terminó cuando la autoridad ya respondió (p. ej. primera visita: IndexedDB se está creando), se espera
          // como mucho STARTUP_CACHE_GRACE_MS y se arranca sin copia: la caché nunca puede hacer más lento el arranque normal.
          const entry = q && localCandidates ? await Promise.race([cache.pick(localCandidates, identity, filtersKey(q.filters, q.sort, q.order)).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), STARTUP_CACHE_GRACE_MS))]) : null;
          if (cancelled) { void next.teardown(); return; }
          // La revalidación arranca ya (en paralelo al primer render de la copia), no después del montaje.
          for (const item of entry?.page.items ?? []) next.sharedItems?.remember(item);
          if (entry && q && entry.revision && next.store.seedFirst({ filters: q.filters, sort: q.sort, order: q.order, revision: entry.revision, totalMatched: entry.totalMatched, totalLibrary: entry.totalLibrary, page: entry.page })) void next.store.revalidate();
        }
        servicesRef.current = next; setServices(next);
        setState({ status: "resolved", composition, key: `catalog:${options.accountId}:${ctx.authority_era}:${ctx.authority_epoch}` });
      } else {
        // Biblioteca bloqueada por la autoridad (reinicio/cuarentena): ninguna copia local de esa cuenta sigue siendo utilizable.
        if (composition.mode === "blocked" && options.accountId && (composition.resolution.status === "reset_required" || composition.resolution.status === "quarantined")) void cache.invalidateAccount(options.accountId);
        setServices(null); setState({ status: "resolved", composition, key: `blocked:${options.accountId ?? "anon"}` }); }
    })();
    return () => { cancelled = true; controller.abort(); const prev = servicesRef.current; servicesRef.current = null; if (prev) void prev.teardown(); setServices(null); };
  }, [api, options.accountId]);
  return { state, services };
}
