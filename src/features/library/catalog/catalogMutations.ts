// T13 — Cliente de mutaciones sin INDEX (TAREAS §T13; MATRIZ-T §T13; CONTRATO C5–C7; NATIVO r2.1 §10 T13 simplificada).
//  - Metadata-only → PATCH con expectedVersion; 409 → resultado `conflict` tipado (la UI conserva el draft; nunca PATCH automático).
//  - Import/reemplazo → operación C7 (catalogTransfer): strip ID3 del MASTER, ZIP del PROJECT y progreso se conservan como
//    preparación de archivos, separados de la autoridad del catálogo; detalle SQL (GET /beats/:id) para versión y archivos; cero INDEX.
//  - Trash/restore en lotes ≤50 con versiones; un conflicto detiene los lotes siguientes y se reporta (sin éxito global falso).
//  - Purge ("vaciar la papelera"): job server-side (PURGE → T15 → estado `pending`, nunca éxito ficticio).
//  - Referencias de operación por cuenta persistidas (sin tokens ni secretos) para consultar el resultado tras recargar; un checkpoint
//    en memoria nunca marca una subida como exitosa.
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import type { Beat } from "../../../types";
import type { BeatAssets, GalerCloudObjectRef } from "../../../domain/beat";
import { CatalogApiError, type CatalogBeatDto } from "./catalogApi";
import { dataUrlToFile } from "./catalogFileKinds";
import { assertBeatNameWithinLimit } from "./catalogCommandsApi";
import { BATCH_MAX, type CatalogBeatDetail, type CatalogCommandsApi, type CatalogCopyTarget, type CatalogBeatSharing, type CatalogMetadataPatch, type CatalogPublisherPresets, type CatalogPurgeOperation, type CatalogVersionedItem } from "./catalogCommandsApi";
import { newSlotKey, sealContent, type CatalogTransfer, type CommitResult, type PartCipher, type SlotKey, type TransferIntent, type TransferOperationDto, type TransferPartSpec, type TransferRole, type UploadPartResult } from "./catalogTransfer";
import { fileKeyToText } from "./catalogFileCipher";

export type MutationStage = "preparing" | "master" | "wav" | "stems" | "artwork" | "project" | "library";
export interface MutationProgress { stage: MutationStage; uploadedBytes: number; totalBytes: number }
export interface TransferFiles { master?: File | null; wav?: File | null; /** A ZIP, as it comes: a file of its own next to the WAV. */ stems?: File | null; artwork?: File | null; project?: File | null; /** What a PROJECT ZIP made here holds; without it, a ZIP is taken as it comes. */ projectFlags?: PreparedTransferFiles["projectFlags"] }
export interface PreparedTransferFiles { master?: File | null; wav?: File | null; stems?: File | null; artwork?: File | null; project?: File | null; projectFlags?: { openable: boolean; hasFlp: boolean; hasAls: boolean; hasSamples: boolean } | null }
export type PatchOutcome =
  | { status: "ok"; beat: CatalogBeatDto | null; profile?: { handle: string; created: true }; revision: string; noop: boolean; operationId: string; replay: boolean }
  | { status: "conflict"; currentVersion: string | null; expectedVersion: string; error: CatalogApiError }
  | { status: "error"; error: CatalogApiError | Error };
export interface BatchReport {
  total: number;
  applied: Array<{ beatId: string; version: string }>;
  notExecuted: string[];
  conflict: { batchIndex: number; conflicts: unknown[]; error: CatalogApiError } | null;
  operationIds: string[];
  status: "COMPLETED" | "CONFLICT" | "PARTIAL" | "EMPTY";
}
export type TransferOutcome =
  | { status: "committed"; operationId: string; beatId: string; version: string; revision: string; operation: TransferOperationDto }
  | { status: "uncertain"; operationId: string; beatId: string; parts: string[]; operation: TransferOperationDto | null }
  | { status: "conflict" | "blocked" | "failed" | "canceled" | "timeout"; operationId: string; beatId: string; operation: TransferOperationDto | null; retained: boolean; error: CatalogApiError | null };
/**
 * Importar con una clave fija, para poder repetir el intento tras un corte sin duplicar el beat ni reenviar lo ya recibido. La misma operación
 * se cifra con las mismas claves de archivo: las que traiga `keys` y, para los slots sin clave, unas nuevas que `persistKeys` guarda ANTES de
 * crear la operación (D11: el invitado las guarda con su beat). Una clave de idempotencia nueva va con claves nuevas.
 */
export interface ImportResume {
  idempotencyKey: string;
  /** El beat de un invitado (regla límite + 1). */
  guest?: boolean;
  keys?: readonly SlotKey[];
  /** Recibe copias: este cliente pone a cero las suyas en cuanto el Cloud responde. */
  persistKeys?: (keys: SlotKey[]) => Promise<void>;
}
export interface OperationRef { operationId: string; kind: "IMPORT" | "REPLACE" | "BULK_TRASH" | "BULK_RESTORE" | "BULK_PATCH" | "TAG_RENAME" | "PURGE"; beatId: string | null; createdAt: number; label: string; /** IMPORT: nombre normalizado (trim + minúsculas), para no duplicar la subida del mismo beat. */ nameKey?: string }
export interface OperationRefStore { load(accountId: string): OperationRef[]; save(accountId: string, refs: OperationRef[]): void }

export interface CatalogMutationsOptions {
  commands: CatalogCommandsApi;
  transfer: CatalogTransfer;
  accountId: () => string;
  refStore?: OperationRefStore;
  idempotencyKey?: () => string;
  now?: () => number;
  /** Preparación de archivos del cliente (strip ID3 del MASTER, ZIP del PROJECT); inyectable para pruebas. */
  prepareFiles?: (files: TransferFiles, beatName: string) => Promise<PreparedTransferFiles>;
  /** E71: el MASTER preparado (bytes originales sin ID3) y su especificación (`plainSha256` lo identifica), para guardar el prefijo local sin red. */
  onMasterPrepared?: (file: Blob, spec: TransferPartSpec) => void;
  /** E75: inicio/fin de cada transferencia (importación o reemplazo); `committedMasterMp3` = confirmada en PostgreSQL con un MASTER MP3. */
  onTransferActivity?: (event: { phase: "start" } | { phase: "end"; committedMasterMp3: boolean }) => void;
  signal?: AbortSignal;
}

const REF_KEY = (accountId: string) => `beatgaler:catalog-ops:v1:${accountId}`;
const MAX_OPERATION_REFS = 64;
export function createLocalOperationRefStore(storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): OperationRefStore {
  return {
    load(accountId) {
      try { const raw = storage?.getItem(REF_KEY(accountId)); const v = raw ? (JSON.parse(raw) as unknown) : []; return Array.isArray(v) ? (v as OperationRef[]).filter((r) => r && typeof r.operationId === "string" && !/token|secret/i.test(JSON.stringify(r))) : []; } catch { return []; }
    },
    save(accountId, refs) { try { storage?.setItem(REF_KEY(accountId), JSON.stringify(refs.slice(-MAX_OPERATION_REFS))); } catch { /* opcional */ } },
  };
}

/** Beat del modelo compartido a partir del detalle SQL (sin INDEX). Artwork/bytes se resuelven por referencias en T14. */
/** `artworkFailed`: la portada no pudo cargarse → la carátula vuelve al fondo de «sin portada» en vez de quedarse esperando. */
export function beatFromCatalogDetail(d: CatalogBeatDto & Partial<CatalogBeatDetail>, artworkDataUrl: string | null = null, artworkFailed = false): Beat {
  const ref = (r: { fileId: string; revision: string } | null, filename: string | null = null): GalerCloudObjectRef | null => (r ? { object_id: `catalog:${r.fileId}`, revision: r.revision, filename } : null);
  const assets: BeatAssets = { master: ref(d.playback, null), wav: d.hasWav ? { object_id: `catalog:${d.id}:WAV`, revision: d.version } : null, artwork: ref(d.artwork), project: d.hasProject ? { object_id: `catalog:${d.id}:PROJECT`, revision: d.version } : null, samples: null, stems: d.hasStems ? { object_id: `catalog:${d.id}:STEMS`, revision: d.version } : null, loop: null };
  return {
    id: d.id, name: d.name, folder_path: "", mp3_path: "", wav_path: null, playback_path: "", bpm: d.bpm, key: d.key, needs_resolution: false, tags: [...d.tags], rating: d.rating,
    image_base64: artworkDataUrl, image_preview_base64: artworkDataUrl, artwork_pending: Boolean(d.artwork) && !artworkDataUrl && !artworkFailed, image_crop: null, has_wav: d.hasWav, has_stems: d.hasStems, has_samples: false, samples_path: null, has_flp: d.hasProject, has_als: false,
    stems_path: null, flp_path: null, als_path: null, other_files: [], color: d.color ?? "#666666", color2: d.color2 ?? "#999999", has_loop: false, loop_path: null,
    cloud_status: "SYNCED", telegram_file_id: assets.master?.object_id ?? null, telegram_message_id: null, offline_available: false, assets,
    ...(d.visibility && { visibility: d.visibility }),
    ...(d.copy ? { copy: "source" in d.copy ? { source: d.copy.source } : {} } : {}),
    ...(d.owner ? { sharedBy: { userId: d.owner.userId, handle: d.owner.handle, displayName: d.owner.displayName || d.owner.handle } } : {}),
  };
}

/** Diferencia metadata → patch mínimo (solo campos cambiados; los valores legacy no editados no viajan). */
export function metadataPatch(original: Pick<Beat, "name" | "bpm" | "key" | "tags" | "rating" | "color" | "color2">, updated: Pick<Beat, "name" | "bpm" | "key" | "tags" | "rating" | "color" | "color2">): CatalogMetadataPatch {
  const patch: CatalogMetadataPatch = {};
  if (updated.name.trim() !== original.name) patch.name = updated.name.trim();
  if (updated.bpm !== original.bpm) patch.bpm = updated.bpm;
  if (updated.key !== original.key) patch.key = updated.key;
  if (updated.rating !== original.rating) patch.rating = updated.rating;
  if (updated.color !== original.color) patch.color = updated.color;
  if (updated.color2 !== original.color2) patch.color2 = updated.color2;
  if (updated.tags.length !== original.tags.length || updated.tags.some((t, i) => t !== original.tags[i])) patch.tags = [...updated.tags];
  return patch;
}

const INFLIGHT = new Set(["PREPARED", "TRANSFERRING", "VERIFYING", "READY"]);
/** Estados en los que una transferencia AÚN puede confirmarse en el servidor (RECONCILE vuelve a READY al reconciliar): no se reenvía. */
const UNRESOLVED = new Set([...INFLIGHT, "RECONCILE"]);
const importNameKey = (name: string) => name.trim().toLowerCase() || "untitled";
const OPERATION_PENDING_MESSAGE = "An earlier upload of this beat is still being confirmed. It is not sent again to avoid a duplicate: wait for it to finish (the beat will appear if it was received).";
const FIRST_STEMS_SLOT = "FILES:1";
const RESERVATION_RENEW_MS = 5 * 60_000;

export function createCatalogMutations(options: CatalogMutationsOptions) {
  const { commands, transfer } = options;
  const refStore = options.refStore ?? createLocalOperationRefStore();
  const newKey = options.idempotencyKey ?? defaultIdempotencyKey;
  const now = options.now ?? (() => Date.now());
  const prepareFiles = options.prepareFiles ?? (async (files: TransferFiles) => ({ ...files, projectFlags: null }));

  // ---- referencias de operación por cuenta (reload / cambio de cuenta) ----
  function rememberOperation(ref: Omit<OperationRef, "createdAt">): OperationRef {
    const account = options.accountId();
    const full: OperationRef = { ...ref, createdAt: now() };
    refStore.save(account, [...refStore.load(account).filter((r) => r.operationId !== ref.operationId), full]);
    return full;
  }
  function forgetOperation(operationId: string): void { const account = options.accountId(); refStore.save(account, refStore.load(account).filter((r) => r.operationId !== operationId)); }
  function pendingOperations(): OperationRef[] { return refStore.load(options.accountId()); }
  async function resolvePendingTransfers(): Promise<Array<{ ref: OperationRef; operation: TransferOperationDto | null; terminal: boolean }>> {
    const out = [];
    for (const ref of pendingOperations().filter((r) => r.kind === "IMPORT" || r.kind === "REPLACE")) {
      // RECONCILE no es terminal (puede volver a READY y confirmarse).
      try { const op = await transfer.getOperation(ref.operationId); const terminal = !UNRESOLVED.has(op.status); if (terminal && op.status === "COMMITTED") forgetOperation(ref.operationId); out.push({ ref, operation: op, terminal }); } catch (error) {
        if (error instanceof CatalogApiError && error.status === 404) { forgetOperation(ref.operationId); continue; }
        out.push({ ref, operation: null, terminal: false });
      }
    }
    return out;
  }

  // ---- metadata-only → PATCH; 409 → conflicto tipado (sin PATCH automático) ----
  async function patchBeat({ beatId, expectedVersion, patch, sharing, idempotencyKey = newKey(), etag = null }: { beatId: string; expectedVersion: string; patch?: CatalogMetadataPatch; sharing?: CatalogBeatSharing; idempotencyKey?: string; etag?: string | null }): Promise<PatchOutcome & { idempotencyKey: string }> {
    if (!sharing && Object.keys(patch ?? {}).length === 0) return { status: "ok", beat: null, revision: "", noop: true, operationId: "", replay: false, idempotencyKey };
    try {
      const r = await commands.patchBeat(beatId, { expectedVersion, patch, sharing, idempotencyKey, ifMatch: etag }, options.signal);
      return { status: "ok", beat: r.beat, ...(r.profile && { profile: r.profile }), revision: r.revision, noop: r.noop, operationId: r.operationId, replay: r.replay, idempotencyKey };
    } catch (error) {
      if (error instanceof CatalogApiError && error.code === "VERSION_CONFLICT") return { status: "conflict", currentVersion: typeof error.detail.current_version === "string" ? error.detail.current_version : null, expectedVersion, error, idempotencyKey };
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)), idempotencyKey };
    }
  }

  // ---- trash/restore por lotes ≤50; un conflicto detiene lo siguiente; reporte veraz ----
  async function batched(mode: "trash" | "restore", items: CatalogVersionedItem[], { idempotencyKey = newKey() }: { idempotencyKey?: string } = {}): Promise<BatchReport> {
    const report: BatchReport = { total: items.length, applied: [], notExecuted: [], conflict: null, operationIds: [], status: "EMPTY" };
    if (items.length === 0) return report;
    for (let i = 0; i * BATCH_MAX < items.length; i++) {
      const batch = items.slice(i * BATCH_MAX, (i + 1) * BATCH_MAX);
      try {
        const r = mode === "trash" ? await commands.trashBeats(batch, `${idempotencyKey}:${i}`, options.signal) : await commands.restoreBeats(batch, `${idempotencyKey}:${i}`, options.signal);
        report.applied.push(...r.items); report.operationIds.push(r.operationId);
      } catch (error) {
        if (!(error instanceof CatalogApiError)) throw error;
        report.notExecuted.push(...items.slice(i * BATCH_MAX).map((x) => x.beatId));
        report.conflict = { batchIndex: i, conflicts: Array.isArray(error.detail.conflicts) ? (error.detail.conflicts as unknown[]) : [], error };
        report.status = "CONFLICT";
        return report;
      }
    }
    report.status = report.applied.length === items.length ? "COMPLETED" : "PARTIAL";
    return report;
  }
  const trashBeats = (items: CatalogVersionedItem[], o?: { idempotencyKey?: string }) => batched("trash", items, o);
  const restoreBeats = (items: CatalogVersionedItem[], o?: { idempotencyKey?: string }) => batched("restore", items, o);

  /** Purge (T15, C9): intención durable en el servidor; la UI muestra «pendiente» hasta que el estado sea PURGED/PARTIAL/BLOCKED. Nunca éxito inmediato ni delete desde el cliente. */
  async function purgeTrash({ beatIds = null, idempotencyKey = newKey() }: { beatIds?: string[] | null; idempotencyKey?: string } = {}): Promise<{ status: "pending" | "purged" | "partial" | "blocked" | "cancelled"; operationId: string; durable: true; operation: CatalogPurgeOperation }> {
    const op = await commands.requestPurge({ beatIds, idempotencyKey }, options.signal);
    rememberOperation({ operationId: op.operationId, kind: "PURGE", beatId: null, label: beatIds ? `Delete ${beatIds.length} beat(s) permanently` : "Empty trash" });
    return { status: purgeStatus(op.status), operationId: op.operationId, durable: true, operation: op };
  }
  const purgeStatus = (s: CatalogPurgeOperation["status"]) => (s === "PURGED" ? "purged" : s === "PARTIAL" ? "partial" : s === "BLOCKED" ? "blocked" : s === "CANCELLED" ? "cancelled" : "pending") as "pending" | "purged" | "partial" | "blocked" | "cancelled";
  async function purgeState(operationId: string): Promise<{ status: "pending" | "purged" | "partial" | "blocked" | "cancelled"; operation: CatalogPurgeOperation }> {
    const op = await commands.getPurge(operationId, options.signal);
    const status = purgeStatus(op.status);
    if (status !== "pending") forgetOperation(operationId);
    return { status, operation: op };
  }

  /**
   * Única regla de descarte en el cliente: una subida pendiente se cancela solo si el servidor demuestra que nada de ella pudo llegar al
   * proveedor (`discardable`): queda CANCELED, la plaza vuelve y la referencia se olvida. Si algo pudo enviarse no se toca (C7.8: decide la
   * reconciliación). Sin red, no cambia nada. Lo que nadie descarta lo cancela el barrido del servidor al vencer la reserva.
   */
  async function discardIfUnsent(op: TransferOperationDto | null): Promise<boolean> {
    if (!op?.discardable) return false;
    try { if ((await transfer.cancel(op.operationId)).status !== "CANCELED") return false; } catch { return false; }
    forgetOperation(op.operationId);
    return true;
  }

  // §6.1-7: antes de crear una transferencia nueva, una anterior del MISMO beat (REPLACE: mismo beatId; IMPORT: mismo nombre) que aún pueda
  // confirmarse (en curso, RECONCILE o sin respuesta) bloquea el reenvío; las terminadas sin efecto (FAILED/CANCELED/CONFLICT) o confirmadas se
  // olvidan, y una que el servidor demuestra sin nada enviado se descarta (esta la sustituye: nunca puede haber dos copias).
  async function assertNoUnresolvedTransfer(match: (r: OperationRef) => boolean): Promise<void> {
    for (const ref of pendingOperations().filter((r) => (r.kind === "IMPORT" || r.kind === "REPLACE") && match(r))) {
      let op: TransferOperationDto | null = null;
      try { op = await transfer.getOperation(ref.operationId); } catch (error) {
        if (error instanceof CatalogApiError && error.status === 404) { forgetOperation(ref.operationId); continue; }
        // sin respuesta → no se puede demostrar que terminó: fail-closed
      }
      if (op && !UNRESOLVED.has(op.status)) { forgetOperation(ref.operationId); continue; }
      if (await discardIfUnsent(op)) continue;
      throw new CatalogApiError(409, "OPERATION_PENDING", OPERATION_PENDING_MESSAGE, { operationId: ref.operationId, status: op?.status ?? null, label: ref.label });
    }
  }
  // C7.1: la plaza de una importación se reserva 15 min; mientras la subida sigue viva se renueva (el servidor la limita a 24 h). Es la señal
  // de vida frente al barrido: en una espera entre reintentos (FLOOD_WAIT hasta 1 h) ningún ticket está vivo y, sin renovar, el barrido la
  // cancelaría. Un fallo de renovación no detiene la subida: el commit no exige la reserva vigente (vuelve a comprobar la cuota).
  function renewWhileRunning(op: TransferOperationDto): () => void {
    if (op.reservation?.state !== "HELD") return () => {};
    const timer = setInterval(() => { void transfer.renewReservation(op.operationId).catch(() => {}); }, RESERVATION_RENEW_MS);
    return () => clearInterval(timer);
  }

  // ---- import / reemplazo por operaciones C7 ----
  interface UploadSlot { file: File; stage: MutationStage; role: TransferRole; slotKey: string; partKey: string; mime: string }
  interface SealedSlot extends UploadSlot { spec: TransferPartSpec; cipher: PartCipher }
  function uploadSlots(prepared: PreparedTransferFiles, stemsSlot = FIRST_STEMS_SLOT): UploadSlot[] {
    const slot = (file: File | null | undefined, stage: MutationStage, role: TransferRole, slotKey: string, mime: string): UploadSlot[] => (file ? [{ file, stage, role, slotKey, partKey: `${slotKey}:0`, mime: file.type || mime }] : []);
    return [...slot(prepared.master, "master", "MASTER", "MASTER", "audio/mpeg"), ...slot(prepared.wav, "wav", "WAV", "FILES:0", "audio/wav"), ...slot(prepared.stems, "stems", "STEMS", stemsSlot, "application/zip"), ...slot(prepared.artwork, "artwork", "ARTWORK", "ARTWORK", "image/png"), ...slot(prepared.project, "project", "PROJECT", "PROJECT", "application/zip")];
  }
  /** The slot of this beat's stems: the one that has them, or the first free one (the WAV's is FILES:0 and an older beat may use others). */
  async function stemsSlotOf(beatId: string): Promise<string> {
    const files = (await commands.listBeatFiles(beatId, options.signal)).filter((file) => file.current && file.slot?.startsWith("FILES:"));
    const theirs = files.find((file) => file.role === "STEMS")?.slot;
    if (theirs) return theirs;
    const taken = new Set(files.map((file) => file.slot));
    let n = 1;
    while (taken.has(`FILES:${n}`)) n++;
    return `FILES:${n}`;
  }
  const wipe = (keys: readonly SlotKey[]) => { for (const k of keys) k.raw.fill(0); };
  /**
   * BGE1: antes de crear la operación cada slot se cifra una vez con su clave —la de la reanudación o una nueva: una clave cifra un solo
   * contenido— y la intención declara los tamaños y SHA-256 resultantes. Las claves nuevas de una reanudación se guardan antes (D11). Devuelve
   * copias propias de las claves, que runTransfer pone a cero tras crear la operación.
   */
  async function sealSlots(slots: UploadSlot[], resume?: ImportResume): Promise<{ sealed: SealedSlot[]; keys: SlotKey[]; wire: Pick<TransferIntent, "parts"> }> {
    const given = new Map((resume?.keys ?? []).map((k) => [k.slotKey, k]));
    const keys = slots.map((s) => { const k = given.get(s.slotKey); return k ? { slotKey: k.slotKey, keyId: k.keyId, raw: k.raw.slice() } : newSlotKey(s.slotKey); });
    try {
      if (resume?.persistKeys && keys.some((k) => !given.has(k.slotKey))) await resume.persistKeys(keys.map((k) => ({ ...k, raw: k.raw.slice() })));
      const sealed = await Promise.all(slots.map(async (s, i): Promise<SealedSlot> => {
        const c = await sealContent(s.file, keys[i]);
        const spec: TransferPartSpec = { partKey: s.partKey, slotKey: s.slotKey, role: s.role, partIndex: 0, plainSize: c.plainSize, plainSha256: c.plainSha256, size: c.cipherSize, sha256: c.cipherSha256, filename: s.file.name, mime: s.mime };
        if (s.role === "MASTER") { try { options.onMasterPrepared?.(s.file, spec); } catch { /* caché opcional */ } }
        return { ...s, spec, cipher: { key: c.key, keyId: c.keyId, partIndex: 0, cipherSha256: c.cipherSha256, plainPartSha256s: c.plainPartSha256s } };
      }));
      return { sealed, keys, wire: { parts: sealed.map((s) => s.spec) } };
    } catch (error) { wipe(keys); throw error; }
  }
  function outcomeOf(result: CommitResult, operationId: string, beatId: string): TransferOutcome {
    if (result.status === "COMMITTED") return { status: "committed", operationId, beatId, version: result.operation.result?.version ?? "", revision: result.operation.result?.revision ?? "", operation: result.operation };
    if (result.status === "TIMEOUT") return { status: "timeout", operationId, beatId, operation: result.operation, retained: true, error: null };
    const map = { CONFLICT: "conflict", BLOCKED: "blocked", FAILED: "failed", CANCELED: "canceled", RECONCILE: "blocked" } as const;
    return { status: map[result.status], operationId, beatId, operation: result.operation, retained: result.status !== "CANCELED", error: result.error };
  }
  async function runTransferInner(intent: Omit<TransferIntent, "keys">, parts: SealedSlot[], { onProgress, kind, beatId: knownBeatId, label, resume, keys }: { resume?: ImportResume; onProgress?: (p: MutationProgress) => void; kind: "IMPORT" | "REPLACE"; beatId: string | null; label: string; keys: SlotKey[] }): Promise<TransferOutcome> {
    const totalBytes = parts.reduce((n, p) => n + p.file.size, 0);
    onProgress?.({ stage: "preparing", uploadedBytes: 0, totalBytes });
    let op: TransferOperationDto;
    // La clave en crudo (en base64url) solo existe en el cuerpo de esta petición, sin ninguna referencia que la sobreviva; sus bytes se ponen a
    // cero en cuanto el Cloud responde (o no llega): el envío usa la CryptoKey y una reanudación trae la suya.
    try {
      op = await transfer.createOperation({ ...intent, keys: keys.map((k, i) => ({ slotKey: k.slotKey, keyId: k.keyId, key: fileKeyToText(k.raw), plainSha256: parts[i].spec.plainSha256 })) },
        { idempotencyKey: resume?.idempotencyKey ?? newKey(), signal: options.signal });
    } finally { wipe(keys); }
    const beatId = knownBeatId ?? op.beatId;
    // Reanudación: la misma clave devuelve la operación de antes. Si ya se confirmó, el beat existe y no hay nada que subir.
    if (resume && op.status === "COMMITTED") { forgetOperation(op.operationId); return outcomeOf({ status: "COMMITTED", operation: op }, op.operationId, beatId); }
    // Si terminó sin beat (o quedó en manos de la reconciliación), aquí no hay nada que enviar: se devuelve tal cual.
    if (resume && (op.status === "FAILED" || op.status === "CANCELED" || op.status === "CONFLICT" || op.status === "BLOCKED" || op.status === "RECONCILE")) {
      if (op.status === "FAILED" || op.status === "CANCELED") forgetOperation(op.operationId);
      return outcomeOf({ status: op.status, operation: op, error: null }, op.operationId, beatId);
    }
    // Lo ya recibido no se vuelve a enviar; del resto decide el servidor (C7.8: una parte de envío incierto no se reenvía a ciegas).
    const received = new Set(resume ? op.parts.filter((part) => part.dispatchState === "RECEIPT" || part.dispatchState === "VERIFIED").map((part) => part.partKey) : []);
    const name = typeof intent.metadata?.name === "string" ? intent.metadata.name : null;
    rememberOperation({ operationId: op.operationId, kind, beatId, label, ...(kind === "IMPORT" && name ? { nameKey: importNameKey(name) } : {}) });
    const stopRenewing = renewWhileRunning(op);
    try {
      let uncertain: string[];
      try { uncertain = await sendParts(op.operationId, parts, received, totalBytes, onProgress); } catch (error) {
        // La subida no sigue (sin sesión directa, rechazos agotados, error del Cloud…): sin nada enviado se descarta ya, para que la plaza
        // vuelva al momento (no al vencer la reserva) y el aviso de arranque no la dé por «en confirmación».
        await transfer.getOperation(op.operationId).then(discardIfUnsent, () => false);
        throw error;
      }
      onProgress?.({ stage: "library", uploadedBytes: totalBytes, totalBytes });
      if (uncertain.length) return { status: "uncertain", operationId: op.operationId, beatId, parts: uncertain, operation: await transfer.getOperation(op.operationId).catch(() => null) };
      const result = await transfer.commit(op.operationId, { signal: options.signal });
      const outcome = outcomeOf(result, op.operationId, beatId);
      if (outcome.status === "committed") forgetOperation(op.operationId);
      return outcome;
    } finally { stopRenewing(); }
  }
  /** Envía las partes que faltan por Direct B; devuelve las de envío incierto (nunca se reenvían). */
  async function sendParts(operationId: string, parts: SealedSlot[], received: ReadonlySet<string>, totalBytes: number, onProgress?: (p: MutationProgress) => void): Promise<string[]> {
    let uploaded = 0; const uncertain: string[] = [];
    for (const p of parts) {
      if (received.has(p.spec.partKey)) { uploaded += p.file.size; continue; }
      onProgress?.({ stage: p.stage, uploadedBytes: uploaded, totalBytes });
      // E80: avance real DENTRO de cada parte (eventos de bytes de Direct B), monótono: un reintento de la misma parte no hace retroceder el aviso.
      let partBest = 0; const before = uploaded;
      const onPartProgress = onProgress ? (bytes: number) => { if (bytes <= partBest) return; partBest = Math.min(p.file.size, bytes); onProgress({ stage: p.stage, uploadedBytes: before + partBest, totalBytes }); } : undefined;
      // E77: todas las partes (PROJECT incluido) van navegador → Telegram por Direct B; el Cloud no recibe bytes.
      const r: UploadPartResult = await transfer.uploadPart({ operationId, partKey: p.spec.partKey, blob: p.file, cipher: p.cipher, signal: options.signal, onProgress: onPartProgress });
      if (r.state === "UNCERTAIN") uncertain.push(p.spec.partKey);
      uploaded += p.file.size;
      onProgress?.({ stage: p.stage, uploadedBytes: uploaded, totalBytes });
    }
    return uncertain;
  }
  // E75: el coordinador del MAIN de prefijos necesita saber cuándo hay transferencias en curso y cuáles confirmaron un MASTER MP3.
  const runTransfer: typeof runTransferInner = async (intent, parts, meta) => {
    const masterMp3 = parts.some((p) => p.role === "MASTER" && (/^audio\/(mpeg|mp3)$/i.test(p.spec.mime ?? "") || /\.mp3$/i.test(p.spec.filename ?? "")));
    const notify = (event: Parameters<NonNullable<CatalogMutationsOptions["onTransferActivity"]>>[0]) => { try { options.onTransferActivity?.(event); } catch { /* optimización opcional */ } };
    let committed = false; notify({ phase: "start" });
    try { const outcome = await runTransferInner(intent, parts, meta); committed = outcome.status === "committed"; return outcome; }
    finally { notify({ phase: "end", committedMasterMp3: committed && masterMp3 }); }
  };
  async function importBeat({ beat, files, onProgress, resume }: { beat: Pick<Beat, "name" | "bpm" | "key" | "tags" | "rating" | "color" | "color2" | "image_base64">; files: TransferFiles; onProgress?: (p: MutationProgress) => void; resume?: ImportResume }): Promise<TransferOutcome> {
    if (!files.master) throw new CatalogApiError(400, "INPUT_INVALID", "Add a MASTER MP3 before saving this beat.", { reason: "IMPORT_REQUIRES_MASTER" });
    assertBeatNameWithinLimit(beat.name.trim()); // antes de leer/subir nada: el nombre nunca se recorta ni se toca el archivo original
    // Una reanudación es la misma operación pendiente: su clave la identifica y no se confunde con otra importación del mismo nombre.
    if (!resume) { const key = importNameKey(beat.name); await assertNoUnresolvedTransfer((r) => r.kind === "IMPORT" && r.nameKey === key); }
    const prepared = await prepareFiles({ ...files, artwork: files.artwork ?? (beat.image_base64 ? dataUrlToFile(beat.image_base64, beat.name) : null) }, beat.name);
    const metadata: Record<string, unknown> = { name: beat.name.trim(), bpm: beat.bpm, key: beat.key, tags: [...beat.tags], rating: beat.rating };
    if (beat.color) metadata.color = beat.color; if (beat.color2) metadata.color2 = beat.color2;
    const { sealed, keys, wire } = await sealSlots(uploadSlots(prepared), resume);
    return runTransfer({ kind: "IMPORT", ...wire, metadata, ...(resume?.guest ? { guest: true as const } : {}) }, sealed, { onProgress, kind: "IMPORT", beatId: null, label: beat.name, resume, keys });
  }
  async function replaceBeat({ beatId, expectedVersion, original, updated, files, onProgress }: { beatId: string; expectedVersion: string; original: Pick<Beat, "name" | "bpm" | "key" | "tags" | "rating" | "color" | "color2">; updated: Pick<Beat, "name" | "bpm" | "key" | "tags" | "rating" | "color" | "color2">; files: TransferFiles; onProgress?: (p: MutationProgress) => void }): Promise<TransferOutcome | (PatchOutcome & { idempotencyKey: string })> {
    const patch = metadataPatch(original, updated);
    assertBeatNameWithinLimit(patch.name);
    const prepared = await prepareFiles(files, updated.name || original.name);
    const slots = uploadSlots(prepared, prepared.stems ? await stemsSlotOf(beatId) : undefined);
    // Sin archivos nuevos → metadata-only → PATCH (nunca una operación de transferencia vacía).
    if (slots.length === 0) return patchBeat({ beatId, expectedVersion, patch });
    await assertNoUnresolvedTransfer((r) => r.kind === "REPLACE" && r.beatId === beatId);
    const { sealed, keys, wire } = await sealSlots(slots);
    return runTransfer({ kind: "REPLACE", beatId, expectedVersion, ...wire, metadata: Object.keys(patch).length ? patch : null }, sealed, { onProgress, kind: "REPLACE", beatId, label: updated.name || original.name, keys });
  }

  return Object.freeze({ patchBeat, trashBeats, restoreBeats, purgeTrash, purgeState, importBeat, replaceBeat, pendingOperations, resolvePendingTransfers, rememberOperation, forgetOperation, getBeat: (beatId: string) => commands.getBeat(beatId, options.signal), saveCopy: (target: CatalogCopyTarget, idempotencyKey: string) => commands.saveCopy(target, idempotencyKey, options.signal), listBeatFiles: (beatId: string) => commands.listBeatFiles(beatId, options.signal),
    getPublisherPresets: () => commands.getPublisherPresets(options.signal),
    getPublishPermits: () => commands.getPublishPermits(options.signal),
    grantPublishPermits: (beatIds: string[]) => commands.grantPublishPermits(beatIds, options.signal),
    putPublisherPresets: (presets: CatalogPublisherPresets["presets"], expectedVersion: string) => commands.putPublisherPresets(presets, expectedVersion, options.signal) });
}
export type CatalogMutations = ReturnType<typeof createCatalogMutations>;
