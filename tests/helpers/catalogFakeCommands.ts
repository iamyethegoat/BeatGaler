// T13 — Servidor fake de comandos /catalog/v1 a nivel fetch (C(T13), V07-A): PATCH con versiones e idempotencia, trash/restore por lote
// (conflicto = nada aplicado), conjuntos (BUILDING → READY tras N consultas), selección server-side (flags, CAS, CONFLICT por revisión,
// FROZEN por operación), operaciones bulk/rename con lotes ≤50 y conflicto programable, transferencias Direct B (ticket → envío del navegador
// por `directPort` → recibo → commit 202/200; E77: el Cloud fake no recibe ni sirve bytes de archivos)
// y detalle SQL. Cuenta llamadas por ruta y expone espías legacy (get_index/replace_index) que deben quedar en 0.
import { DirectSendError } from "../../src/features/library/catalog/catalogDirectCore";
import { DirectUnavailableError, type DirectLease, type DirectPort } from "../../src/features/library/catalog/catalogDirectTypes";
import { CipherStreamDecryptor, cipherSizeOf, encryptPart, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import { Sha256 } from "../../src/features/library/catalog/catalogSha256";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";
export interface FakeBeat { id: string; version: number; name: string; bpm: string; key: string; tags: string[]; rating: number; color: string | null; color2: string | null; state: "ACTIVE" | "TRASH" | "PURGED"; rank: number }
export interface FakeCommandsOptions { beats?: FakeBeat[]; /** E77: tope de bytes de PROJECT del plan (ticket → 413). */ projectMaxBytes?: number | null; setReadyAfterPolls?: number; bulkBatch?: number; conflictAtBatch?: number | null; quotaMax?: number | null; transferVerifyAfterPolls?: number; rng?: () => number; mediaBytes?: (beatId: string) => Uint8Array; grantTtlMs?: number }
type Json = Record<string, unknown>;

export function fakeBeats(n: number): FakeBeat[] {
  return Array.from({ length: n }, (_, i) => ({ id: `g${i}`, version: 1, name: `Beat ${i}`, bpm: String(100 + (i % 80)), key: ["Cm", "F#m", "Ab", "D"][i % 4], tags: [i % 2 ? "odd" : "even", `t${i % 10}`], rating: i % 6, color: null, color2: null, state: "ACTIVE", rank: i * 1000 }));
}

export function createCatalogFakeCommands(options: FakeCommandsOptions = {}) {
  const beats = new Map((options.beats ?? fakeBeats(120)).map((b) => [b.id, { ...b, tags: [...b.tags] }]));
  let revision = 10; const epoch = "1"; const era = "era-fake";
  const counters: Record<string, number> = {};
  const count = (k: string) => { counters[k] = (counters[k] || 0) + 1; };
  const legacy = { getLibraryIndex: 0, replaceLibraryIndex: 0 };
  const idem = new Map<string, Json>();
  const sets = new Map<string, { setId: string; status: string; memberIds: string[]; polls: number; baseRevision: string; sort: string }>();
  const selections = new Map<string, { selectionId: string; setId: string; sort: string; defaultSelected: boolean; selectionVersion: number; status: string; baseRevision: string; ops: Array<Json>; count: number }>();
  const operations = new Map<string, Json & { kind: string; memberIds: string[]; cursor: number; patch?: Json; tagsOp?: { op: "add" | "remove"; tags: string[] }; rename?: { from: string; to: string }; selectionId?: string }>();
  const transfers = new Map<string, Json & { parts: Array<Json>; polls: number; kind: string; beatId: string }>();
  let nextId = 1; let fail: { code: string; status: number; route: RegExp } | null = null;
  // ---- T14: rondas (Fisher–Yates perezoso en memoria, misma semántica que el servidor) y medios ----
  const rng = options.rng ?? Math.random;
  const rounds = new Map<string, { roundId: string; setId: string; baseRevision: string; status: string; remaining: number; sequence: number; mapping: Map<number, number>; inverse: Map<number, number>; consumed: Set<string>; commands: Map<string, Json> }>();
  const mediaBytesOf = options.mediaBytes ?? ((beatId: string) => { const n = 1000 + (beatId.length * 37) % 500; const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + beatId.charCodeAt(beatId.length - 1)) & 0xff; return b; });
  // «Telegram» del fake: mensajes de medios existentes (messageId → beat/parte) y documentos enviados por el navegador en esta prueba.
  // Ola 2: lo enviado son bytes cifrados (`sealed`); `size` es el tamaño en claro del archivo elegido.
  const mediaMessages = new Map<number, { beatId: string; partIndex: number }>(); const directSent: Array<{ messageId: number; caption: string; size: number; filename: string; sealed: Uint8Array; keyId: string; transportId: string }> = [];
  const directState = { ready: true, faults: [] as Array<"rejected" | "uncertain" | "unavailable">, readFails: 0, lease: { sessionId: "ds-fake-1", transportId: "Bot20" } as DirectLease | null };
  // Ola 2 (§2.3): claves en crudo recibidas por operación (el servidor real las envuelve) y keyIds ya usados; sesiones nombradas por cada ticket.
  const transferKeys = new Map<string, Array<{ slotKey: string; keyId: string; key: string; plainSha256: string }>>(); const keyIdsTaken = new Set<string>(); const ticketSessions: unknown[] = [];
  const purges = new Map<string, { purgeId: string; ids: string[]; polls: number; scope: string }>();
  const mediaStats = { accesses: 0, streams: 0, bytes: 0 };
  const roundSwap = (r: NonNullable<ReturnType<typeof rounds.get>>, position: number) => {
    const m = r.remaining; const slotAt = (p: number) => (r.mapping.has(p) ? r.mapping.get(p)! : p);
    const drawn = slotAt(position); const tail = slotAt(m - 1);
    if (r.mapping.has(position)) { r.inverse.delete(r.mapping.get(position)!); r.mapping.delete(position); }
    if (r.mapping.has(m - 1)) { r.inverse.delete(r.mapping.get(m - 1)!); r.mapping.delete(m - 1); }
    if (position !== m - 1 && tail !== position) { r.mapping.set(position, tail); r.inverse.set(tail, position); }
    r.remaining = m - 1; return drawn;
  };
  const roundConsume = (r: NonNullable<ReturnType<typeof rounds.get>>, set: NonNullable<ReturnType<typeof sets.get>>, beatId: string) => {
    if (r.consumed.has(beatId)) return false; const slot = set.memberIds.indexOf(beatId); if (slot < 0) return false;
    const p = r.inverse.has(slot) ? r.inverse.get(slot)! : r.mapping.has(slot) || slot >= r.remaining ? -1 : slot; if (p < 0 || p >= r.remaining) return false;
    roundSwap(r, p); r.consumed.add(beatId); return true;
  };
  const roundDto = (r: NonNullable<ReturnType<typeof rounds.get>>, extra: Json = {}) => ({ roundId: r.roundId, setId: r.setId, status: r.status, memberCount: sets.get(r.setId)!.memberIds.length, remaining: r.remaining, sequence: String(r.sequence), baseRevision: r.baseRevision, ...extra });
  const sortedMembers = (set: NonNullable<ReturnType<typeof sets.get>>, sort: string) => { const list = set.memberIds.map((id) => beats.get(id)!); const cmp = (a: FakeBeat, b: FakeBeat) => (sort === "rating" && a.rating !== b.rating ? b.rating - a.rating : sort === "name" && a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.rank - b.rank); return list.sort(cmp).map((b) => b.id); };
  const dto = (b: FakeBeat) => ({ id: b.id, version: String(b.version), state: b.state, name: b.name, bpm: b.bpm, key: b.key, tags: [...b.tags], rating: b.rating, color: b.color, color2: b.color2, artwork: null, playback: { fileId: `f-${b.id}`, revision: String(revision) }, hasArtwork: false, hasWav: false, hasStems: false, hasProject: false, fileCount: 1 });
  const err = (status: number, code: string, message: string, detail: Json = {}) => ({ status, body: { error: message, code, detail } });
  const ok = (body: unknown, status = 200) => ({ status, body });
  const bump = () => { revision++; };
  const matches = (q: Json) => [...beats.values()].filter((b) => b.state === ((q.state as string) ?? "ACTIVE") && (!q.q || b.name.toLowerCase().includes(String(q.q).toLowerCase())) && (!(q.includeTags as string[])?.length || (q.includeTags as string[]).some((t) => b.tags.includes(t))) && !((q.excludeTags as string[]) ?? []).some((t) => b.tags.includes(t))).sort((a, b) => a.rank - b.rank).map((b) => b.id);
  const selected = (s: NonNullable<ReturnType<typeof selections.get>>, set: NonNullable<ReturnType<typeof sets.get>>, id: string): boolean => {
    let on = s.defaultSelected;
    for (const op of s.ops) {
      if (op.kind === "CLEAR") on = false;
      else if ((op.kind === "INCLUDE_IDS" || op.kind === "EXCLUDE_IDS") && (op.beatIds as string[]).includes(id)) on = op.kind === "INCLUDE_IDS";
      else if (op.kind === "INCLUDE_RANGE" || op.kind === "EXCLUDE_RANGE") { const a = set.memberIds.indexOf(op.fromBeatId as string); const b = set.memberIds.indexOf(op.toBeatId as string); const i = set.memberIds.indexOf(id); if (a >= 0 && b >= 0 && i >= Math.min(a, b) && i <= Math.max(a, b)) on = op.kind === "INCLUDE_RANGE"; }
    }
    return on;
  };
  const recount = (s: NonNullable<ReturnType<typeof selections.get>>) => { const set = sets.get(s.setId)!; s.count = set.memberIds.filter((id) => selected(s, set, id)).length; };
  const selDto = (s: NonNullable<ReturnType<typeof selections.get>>, flagIds: string[] = []) => { const set = sets.get(s.setId)!; return { selectionId: s.selectionId, setId: s.setId, sort: s.sort, defaultSelected: s.defaultSelected, selectionVersion: String(s.selectionVersion), status: s.status, count: s.count, baseRevision: s.baseRevision, currentRevision: String(revision), stale: s.baseRevision !== String(revision), flags: Object.fromEntries(flagIds.map((id) => [id, set.memberIds.includes(id) && selected(s, set, id)])) }; };
  const opDto = (o: NonNullable<ReturnType<typeof operations.get>>) => ({ operationId: o.operationId, kind: o.kind, status: o.status, setId: o.setId ?? null, selectionId: o.selectionId ?? null, selectionVersion: o.selectionVersion ?? null, expectedRevision: o.expectedRevision ?? null, committedRevision: o.committedRevision ?? null, progress: { total: o.memberIds.length, confirmed: o.confirmed, notExecuted: o.notExecuted, cancelled: o.cancelled, conflictBatchSeq: o.conflictBatchSeq ?? null }, createdAt: "t", updatedAt: "t", completedAt: null });
  const stepOp = (o: NonNullable<ReturnType<typeof operations.get>>) => {
    if (o.status === "QUEUED") o.status = "RUNNING";
    if (o.status !== "RUNNING" && o.status !== "CANCELLING") return;
    if (o.status === "CANCELLING") { o.cancelled = o.memberIds.length - (o.confirmed as number); o.status = "CANCELLED"; return; }
    const batchSize = options.bulkBatch ?? 50; const batchIndex = Math.floor((o.cursor as number) / batchSize) + 1;
    if (options.conflictAtBatch != null && batchIndex === options.conflictAtBatch) { o.status = "CONFLICT"; o.conflictBatchSeq = batchIndex; o.notExecuted = o.memberIds.length - (o.confirmed as number); return; }
    if (o.expectedRevision !== String(revision)) { o.status = "CONFLICT"; o.conflictBatchSeq = batchIndex; o.notExecuted = o.memberIds.length - (o.confirmed as number); return; }
    const batch = o.memberIds.slice(o.cursor as number, (o.cursor as number) + batchSize);
    for (const id of batch) {
      const b = beats.get(id)!;
      if (o.kind === "BULK_PATCH") {
        if (o.patch) Object.assign(b, o.patch);
        const tagsOp = o.tagsOp as { op: "add" | "remove"; tags: string[] } | undefined;
        if (tagsOp?.op === "add") b.tags = [...new Set([...b.tags, ...tagsOp.tags])];
        else if (tagsOp?.op === "remove") { const rm = new Set(tagsOp.tags); b.tags = b.tags.filter((t) => !rm.has(t.trim().toLowerCase())); }
      }
      if (o.kind === "BULK_TRASH") b.state = "TRASH"; if (o.kind === "BULK_RESTORE") b.state = "ACTIVE";
      if (o.kind === "TAG_RENAME") { const seen = new Set<string>(); b.tags = b.tags.map((t) => (t.trim().toLowerCase() === o.rename!.from ? o.rename!.to : t)).filter((t) => (seen.has(t) ? false : (seen.add(t), true))); }
      b.version++;
    }
    o.cursor = (o.cursor as number) + batch.length; o.confirmed = (o.confirmed as number) + batch.length; bump(); o.expectedRevision = String(revision); o.committedRevision = String(revision);
    if ((o.cursor as number) >= o.memberIds.length) o.status = "COMPLETED";
  };
  const transferDto = (t: NonNullable<ReturnType<typeof transfers.get>>, extra: Json = {}) => ({ operationId: t.operationId, kind: t.kind, status: t.status, beatId: t.beatId, parts: t.parts.map((p) => ({ partKey: p.partKey, slotKey: p.slotKey, role: p.role, partIndex: p.partIndex, dispatchState: p.dispatchState, verified: p.dispatchState === "VERIFIED", attempts: p.attempts })), progress: { total: t.parts.length, verified: t.parts.filter((p) => p.dispatchState === "VERIFIED").length, receipts: t.parts.filter((p) => p.dispatchState === "RECEIPT").length }, reservation: t.reservation ?? null, result: t.result ?? null, lastError: null, ...extra });
  // Como el servidor real (C7.8): una parte «pudo enviarse» salvo que nunca tuviera ticket o que TODOS sus tickets se informaran sin efecto.
  const mayHaveSent = (p: Json) => !["PENDING", "DISPATCHED"].includes(String(p.dispatchState)) || ((p.tickets as string[] | undefined) ?? []).some((s) => s !== "FAILED");
  const transferEnded = (t: NonNullable<ReturnType<typeof transfers.get>>) => ["COMMITTED", "CANCELED", "FAILED"].includes(String(t.status));
  const partOf = (operationId: string, partKey: string) => transfers.get(operationId)?.parts.find((x) => x.partKey === decodeURIComponent(partKey));

  async function handle(method: string, url: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: unknown; headers?: Record<string, string>; raw?: boolean }> {
    const u = new URL(url); const path = u.pathname.replace(/^.*?\/catalog\/v1/, "/catalog/v1");
    count(`${method} ${path.replace(/\/(top-|op-|sel-|set-)[^/]+/g, "/:id").replace(/\/beats\/g\d+/, "/beats/:id").replace(/\/parts\/[^/]+/, "/parts/:partKey")}`);
    if (fail && fail.route.test(path)) return err(fail.status, fail.code, `fake ${fail.code}`);
    const j = (body ?? {}) as Json; const key = headers["Idempotency-Key"];
    if (method !== "GET" && (!headers["X-Catalog-Era"] || !headers["X-Catalog-Epoch"])) return err(428, "PRECONDITION_REQUIRED", "era/epoch");
    let m: RegExpExecArray | null;
    if ((m = /^\/catalog\/v1\/beats\/([^/]+)$/.exec(path)) && method === "GET") { const b = beats.get(decodeURIComponent(m[1])); return b ? ok({ ...dto(b), manualRank: String(b.rank), trash: null, updatedAt: "t", etag: `W/"${b.id.length}-${b.version}"`, authorityEra: era, epoch, revision: String(revision), generationId: "g" }) : err(404, "NOT_FOUND", "no beat"); }
    if ((m = /^\/catalog\/v1\/beats\/([^/]+)$/.exec(path)) && method === "PATCH") {
      const b = beats.get(decodeURIComponent(m[1])); if (!b) return err(404, "NOT_FOUND", "no beat");
      const idk = `patch:${key}`; if (key && idem.has(idk)) return ok({ ...idem.get(idk)!, replay: true });
      if (String(j.expectedVersion) !== String(b.version)) return err(409, "VERSION_CONFLICT", "version", { current_version: String(b.version), expected_version: String(j.expectedVersion) });
      Object.assign(b, j.patch as Json); b.version++; bump();
      const r = { noop: false, beat: dto(b), revision: String(revision), operationId: `op-${nextId++}`, replay: false }; if (key) idem.set(idk, r); return ok(r);
    }
    if ((m = /^\/catalog\/v1\/beats\/(trash|restore)$/.exec(path)) && method === "POST") {
      const items = (j.items as Array<{ beatId: string; expectedVersion: string }>) ?? []; if (items.length > 50) return err(413, "PAYLOAD_TOO_LARGE", "batch");
      const idk = `${m[1]}:${key}`; if (key && idem.has(idk)) return ok({ ...idem.get(idk)!, replay: true });
      const conflicts = items.filter((it) => { const b = beats.get(it.beatId); return !b || String(b.version) !== String(it.expectedVersion) || b.state !== (m![1] === "trash" ? "ACTIVE" : "TRASH"); }).map((it) => ({ beatId: it.beatId, reason: "VERSION_CONFLICT" }));
      if (conflicts.length) return err(409, "VERSION_CONFLICT", "batch rejected: no item was applied", { conflicts });
      for (const it of items) { const b = beats.get(it.beatId)!; b.state = m[1] === "trash" ? "TRASH" : "ACTIVE"; b.version++; }
      bump(); const r = { items: items.map((it) => ({ beatId: it.beatId, version: String(beats.get(it.beatId)!.version) })), revision: String(revision), operationId: `op-${nextId++}`, replay: false }; if (key) idem.set(idk, r); return ok(r);
    }
    if (path === "/catalog/v1/query-sets" && method === "POST") { const consumer = (j.consumer as Json) ?? {}; if (typeof consumer.id !== "string" || !["SELECTION", "SHUFFLE", "OPERATION", "BUILD"].includes(String(consumer.kind))) return err(400, "INPUT_INVALID", "consumer", { reason: "CONSUMER" }); const setId = `set-${nextId++}`; const q = (j.query as Json) ?? {}; sets.set(setId, { setId, status: (options.setReadyAfterPolls ?? 0) > 0 ? "BUILDING" : "READY", memberIds: matches(q), polls: 0, baseRevision: String(revision), sort: String(q.sort ?? "rating") }); const s = sets.get(setId)!; return ok({ setId, status: s.status, scope: "ACTIVE", baseRevision: s.baseRevision, memberCount: s.status === "READY" ? s.memberIds.length : 0, checkpointSeq: 0, predicateHash: "h", errorCode: null, created: true }, 201); }
    if ((m = /^\/catalog\/v1\/query-sets\/([^/]+)$/.exec(path)) && method === "GET") { const s = sets.get(m[1]); if (!s) return err(404, "NOT_FOUND", "set"); s.polls++; if (s.status === "BUILDING" && s.polls >= (options.setReadyAfterPolls ?? 0)) s.status = s.baseRevision === String(revision) ? "READY" : "STALE"; return ok({ setId: s.setId, status: s.status, scope: "ACTIVE", baseRevision: s.baseRevision, memberCount: s.status === "READY" ? s.memberIds.length : 0, checkpointSeq: 0, predicateHash: "h", errorCode: null }); }
    if (path === "/catalog/v1/selections" && method === "POST") { const set = sets.get(String(j.setId)); if (!set || set.status !== "READY" || set.baseRevision !== String(revision)) return err(409, "CURSOR_STALE", "set not READY at this revision"); const selectionId = `sel-${nextId++}`; const s = { selectionId, setId: set.setId, sort: String(j.sort), defaultSelected: Boolean(j.defaultSelected), selectionVersion: 1, status: "ACTIVE", baseRevision: String(revision), ops: [] as Json[], count: 0 }; recount(s); selections.set(selectionId, s); return ok({ ...selDto(s), created: true }, 201); }
    if ((m = /^\/catalog\/v1\/selections\/([^/]+)$/.exec(path)) && method === "GET") { const s = selections.get(m[1]); if (!s) return err(404, "NOT_FOUND", "sel"); return ok(selDto(s, u.searchParams.getAll("beatId"))); }
    if ((m = /^\/catalog\/v1\/selections\/([^/]+)\/ops$/.exec(path)) && method === "POST") {
      const s = selections.get(m[1]); if (!s) return err(404, "NOT_FOUND", "sel");
      if (s.status !== "ACTIVE") return err(409, "SELECTION_CONFLICT", `selection is ${s.status}`, { status: s.status });
      if (s.baseRevision !== String(revision)) { s.status = "CONFLICT"; return err(409, "SELECTION_CONFLICT", "library revision changed", { base_revision: s.baseRevision, current_revision: String(revision) }); }
      if (String(j.selectionVersion) !== String(s.selectionVersion)) return err(409, "SELECTION_CONFLICT", "CAS", { current_version: String(s.selectionVersion) });
      const op = j.op as Json; if ((op.kind === "INCLUDE_IDS" || op.kind === "EXCLUDE_IDS") && (op.beatIds as string[]).length > 50) return err(413, "PAYLOAD_TOO_LARGE", "ids");
      s.ops.push(op); s.selectionVersion++; recount(s); return ok(selDto(s));
    }
    if ((m = /^\/catalog\/v1\/selections\/([^/]+)\/release$/.exec(path)) && method === "POST") { const s = selections.get(m[1]); if (!s) return err(404, "NOT_FOUND", "sel"); if (s.status === "FROZEN") return err(409, "SELECTION_CONFLICT", "frozen"); s.status = "RELEASED"; return ok(selDto(s)); }
    if (path === "/catalog/v1/operations" && method === "POST") {
      if (["IMPORT", "REPLACE"].includes(String(j.kind))) {
        // Como el servidor real: la misma clave devuelve la operación tal como está AHORA (para reanudar), y con otro contenido es un conflicto.
        // Como el servidor real (§2.3): una clave por slot, tamaño cifrado = cipherSizeOf(plainSize), SHA cifrado obligatorio; la clave en crudo no
        // entra en la comparación de idempotencia y un keyId no se repite entre operaciones.
        const parts = (j.parts as Json[]) ?? []; const keys = (j.keys as Array<{ slotKey: string; keyId: string; key: string; plainSha256: string }>) ?? [];
        if (keys.length !== new Set(parts.map((p) => p.slotKey)).size || parts.some((p) => !keys.some((k) => k.slotKey === p.slotKey))) return err(400, "INPUT_INVALID", "keys", { reason: "KEYS" });
        if (keys.some((k) => !/^[A-Za-z0-9_-]{43}$/.test(String(k.key)))) return err(400, "INPUT_INVALID", "key bytes", { reason: "KEY_BYTES" });
        if (parts.some((p) => p.size !== cipherSizeOf(Number(p.plainSize)))) return err(400, "INPUT_INVALID", "cipher size", { reason: "CIPHER_SIZE" });
        if (parts.some((p) => !/^[0-9a-f]{64}$/.test(String(p.sha256)))) return err(400, "INPUT_INVALID", "sha", { reason: "PART_SHA256" });
        const idk = `transfer:${key}`; const sameAs = JSON.stringify({ ...j, keys: keys.map(({ slotKey, keyId, plainSha256 }) => ({ slotKey, keyId, plainSha256 })) });
        if (key && idem.has(idk)) { const before = idem.get(idk)!; if (before.request !== sameAs) return err(409, "IDEMPOTENCY_MISMATCH", "mismatch", { operation_id: before.operationId }); return ok(transferDto(transfers.get(String(before.operationId))!, { replay: true, created: false })); }
        // T5: el beat de un invitado entra hasta un beat por encima del límite.
        if (options.quotaMax != null && [...beats.values()].length + transfers.size >= options.quotaMax + (j.guest === true ? 1 : 0)) return err(409, "QUOTA_EXCEEDED", "quota", { used: beats.size, max: options.quotaMax });
        if (j.kind === "REPLACE") { const b = beats.get(String(j.beatId)); if (!b) return err(404, "NOT_FOUND", "beat"); if (String(b.version) !== String(j.expectedVersion)) return err(409, "VERSION_CONFLICT", "version", { current_version: String(b.version), expected_version: String(j.expectedVersion) }); }
        if (keys.some((k) => keyIdsTaken.has(k.keyId))) return err(409, "KEY_ID_TAKEN", "the key id is already in use");
        const operationId = `top-${nextId++}`; const beatId = j.kind === "IMPORT" ? `b-${nextId++}` : String(j.beatId);
        for (const k of keys) keyIdsTaken.add(k.keyId); transferKeys.set(operationId, keys);
        const t = { operationId, kind: String(j.kind), status: "PREPARED", beatId, polls: 0, intent: j, parts: ((j.parts as Json[]) ?? []).map((p) => ({ ...p, dispatchState: "PENDING", attempts: 0 })), reservation: j.kind === "IMPORT" ? { state: "HELD", expiresAt: "t+15m" } : null };
        transfers.set(operationId, t); const r = transferDto(t, { created: true }); if (key) idem.set(idk, { operationId, request: sameAs }); return ok(r, 201);
      }
      if (j.kind === "PURGE") {
        const ids = Array.isArray(j.beatIds) ? (j.beatIds as string[]) : [...beats.values()].filter((b) => b.state === "TRASH").map((b) => b.id);
        const purgeId = `op-purge-${nextId++}`;
        purges.set(purgeId, { purgeId, ids, polls: 0, scope: Array.isArray(j.beatIds) ? "ITEMS" : "ALL_TRASH" });
        return ok({ operationId: purgeId, purgeId, kind: "PURGE", status: "ENUMERATING", scope: Array.isArray(j.beatIds) ? "ITEMS" : "ALL_TRASH", baseRevision: String(revision), progress: { total: ids.length, purged: 0, blocked: 0, pending: ids.length, objects: {} }, items: ids.map((id) => ({ beatId: id, status: "PENDING", blockReason: null, objectsTotal: 0, objectsDeleted: 0 })), lastError: null, durable: true, created: true }, 202);
      }
      const s = selections.get(String(j.selectionId)); if (!s) return err(404, "NOT_FOUND", "sel");
      if (s.status !== "ACTIVE" || String(j.selectionVersion) !== String(s.selectionVersion)) return err(409, "SELECTION_CONFLICT", "selection is not ACTIVE at that version", { status: s.status, current_version: String(s.selectionVersion) });
      if (s.baseRevision !== String(revision)) { s.status = "CONFLICT"; return err(409, "SELECTION_CONFLICT", "library revision changed", { base_revision: s.baseRevision, current_revision: String(revision) }); }
      if (j.kind === "BULK_PATCH" && j.patch && "tags" in (j.patch as Json)) return err(400, "INPUT_INVALID", "bulk patch cannot replace tags", { reason: "BULK_PATCH_TAGS" });
      let tagsOp: { op: "add" | "remove"; tags: string[] } | undefined;
      if (j.kind === "BULK_PATCH" && j.tagsOp) {
        const raw = j.tagsOp as Json;
        if (!["add", "remove"].includes(String(raw.op)) || !Array.isArray(raw.tags) || (raw.tags as unknown[]).length === 0) return err(400, "INPUT_INVALID", "tagsOp", { reason: "BULK_TAGS_OP" });
        tagsOp = { op: raw.op as "add" | "remove", tags: [...new Set((raw.tags as string[]).map((t) => t.trim().toLowerCase()).filter(Boolean))] };
      }
      if (j.kind === "BULK_PATCH" && !tagsOp && !Object.keys((j.patch as Json) ?? {}).length) return err(400, "INPUT_INVALID", "patch has no fields", { reason: "PATCH" });
      s.status = "FROZEN"; const set = sets.get(s.setId)!;
      const operationId = `op-${nextId++}`; const o = { operationId, kind: String(j.kind), status: "QUEUED", setId: s.setId, selectionId: s.selectionId, selectionVersion: String(s.selectionVersion), expectedRevision: String(revision), committedRevision: null, memberIds: set.memberIds.filter((id) => selected(s, set, id)), cursor: 0, confirmed: 0, notExecuted: 0, cancelled: 0, patch: j.patch as Json, tagsOp };
      operations.set(operationId, o); return ok({ ...opDto(o), created: true }, 201);
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)$/.exec(path)) && method === "GET" && purges.has(m[1])) {
      const pg = purges.get(m[1])!; pg.polls++;
      const done = pg.polls >= 2; if (done) for (const id of pg.ids) { const b = beats.get(id); if (b && b.state === "TRASH") { b.state = "PURGED" as FakeBeat["state"]; b.version++; } }
      return ok({ operationId: pg.purgeId, purgeId: pg.purgeId, kind: "PURGE", status: done ? "PURGED" : "DELETING", scope: pg.scope, baseRevision: String(revision), progress: { total: pg.ids.length, purged: done ? pg.ids.length : 0, blocked: 0, pending: done ? 0 : pg.ids.length, objects: done ? { DELETED: pg.ids.length } : { PENDING: pg.ids.length } }, items: pg.ids.map((id) => ({ beatId: id, status: done ? "PURGED" : "ENUMERATED", blockReason: null, objectsTotal: 1, objectsDeleted: done ? 1 : 0 })), lastError: null, durable: true });
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)$/.exec(path)) && method === "GET") {
      const t = transfers.get(m[1]); if (t) { t.polls++; if (t.polls >= (options.transferVerifyAfterPolls ?? 1)) { for (const p of t.parts) if (p.dispatchState === "RECEIPT") p.dispatchState = "VERIFIED"; if (t.parts.every((p) => p.dispatchState === "VERIFIED") && ["TRANSFERRING", "VERIFYING"].includes(String(t.status))) t.status = "READY"; } return ok(transferDto(t, { discardable: !transferEnded(t) && !t.parts.some(mayHaveSent) })); }
      const o = operations.get(m[1]); if (!o) return err(404, "NOT_FOUND", "op"); stepOp(o); return ok(opDto(o));
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/cancel$/.exec(path)) && method === "POST" && !transfers.has(m[1])) { const o = operations.get(m[1]); if (!o) return err(404, "NOT_FOUND", "op"); if (["QUEUED", "RUNNING"].includes(String(o.status))) o.status = "CANCELLING"; return ok(opDto(o)); }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/resume$/.exec(path)) && method === "POST") { const o = operations.get(m[1]); if (!o) return err(404, "NOT_FOUND", "op"); if (o.status !== "CONFLICT") return err(409, "OPERATION_TRANSITION_INVALID", "not CONFLICT"); if (String(j.revision) !== String(revision)) return err(409, "REVISION_MISMATCH", "revision", { current_revision: String(revision) }); o.status = "RUNNING"; o.expectedRevision = String(revision); o.conflictBatchSeq = null; o.notExecuted = 0; return ok(opDto(o)); }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/parts\/([^/]+)\/send-ticket$/.exec(path)) && method === "POST") {
      const t = transfers.get(m[1]); if (!t) return err(404, "NOT_FOUND", "op"); const p = t.parts.find((x) => x.partKey === decodeURIComponent(m![2])); if (!p) return err(404, "NOT_FOUND", "part");
      if (p.role === "PROJECT" && options.projectMaxBytes != null && Number(p.size) > options.projectMaxBytes) return err(413, "PROJECT_TOO_LARGE", "PROJECT exceeds the plan byte limit", { declared: String(p.size), max_bytes: options.projectMaxBytes });
      if (p.dispatchState !== "PENDING" && p.dispatchState !== "DISPATCHED") return err(409, "PART_STATE_CONFLICT", "state");
      ticketSessions.push(j.sessionId); if (typeof j.sessionId !== "string" || !j.sessionId) return err(409, "SESSION_LEASE_INVALID", "no lease");
      p.dispatchState = "DISPATCHED"; p.ticketAttempt = ((p.ticketAttempt as number | undefined) ?? 0) + 1; p.tickets = [...((p.tickets as string[] | undefined) ?? []), "REDEEMED"];
      return ok({ operationId: t.operationId, partKey: p.partKey, attempt: p.ticketAttempt, randomId: `-${t.operationId.length}${String(p.partKey).length}`, caption: `catalog:v1 op=${t.operationId} part=${p.partKey}`, chatId: "-1001", botId: "Bot20", filename: p.filename ?? String(p.partKey), mime: p.mime ?? "application/octet-stream", size: Number(p.size), declaredSha256: p.sha256 ?? null, level: "CLIENT" }, 201);
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/parts\/([^/]+)\/send-report$/.exec(path)) && method === "POST") {
      const o = String(j.outcome); const tickets = partOf(m[1], m[2])?.tickets as string[] | undefined;
      if (tickets?.length) tickets[tickets.length - 1] = o === "UNCERTAIN" ? "UNCERTAIN" : "FAILED"; // sin efecto: REJECTED/UPLOAD_FAILED/PERMANENT/REVOKED
      return ok(o === "UNCERTAIN" ? { state: "UNCERTAIN", reconcile: true, resend: "BLOCKED" } : { state: o, retry: o === "REJECTED" || o === "UPLOAD_FAILED" ? "SAME_IDENTITY" : "NONE", retryAfterMs: 0 }); }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/parts\/([^/]+)\/direct-receipt$/.exec(path)) && method === "PUT") {
      const t = transfers.get(m[1]); if (!t) return err(404, "NOT_FOUND", "op"); const p = t.parts.find((x) => x.partKey === decodeURIComponent(m![2])); if (!p) return err(404, "NOT_FOUND", "part");
      const receipt = (j.receipt ?? {}) as { messageId?: number; size?: number };
      if (Number(receipt.size) !== Number(p.size)) return err(409, "RECEIPT_CONFLICT", "size", { declared: String(p.size), received: receipt.size });
      p.dispatchState = "RECEIPT"; p.attempts = (p.attempts as number) + 1; p.messageId = receipt.messageId; t.status = "VERIFYING";
      return ok(transferDto(t, { upload: { partKey: p.partKey, attempt: p.attempts, state: "RECEIPT", level: "CLIENT", verification: "PENDING_PROVIDER" } }));
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/commit$/.exec(path)) && method === "POST") {
      const t = transfers.get(m[1]); if (!t) return err(404, "NOT_FOUND", "op");
      if (t.status === "COMMITTED") return ok(transferDto(t, { replay: true }));
      if (t.parts.some((p) => p.dispatchState !== "VERIFIED")) return ok(transferDto(t, { pending: t.parts.filter((p) => p.dispatchState !== "VERIFIED").map((p) => p.partKey) }), 202);
      const intent = t.intent as Json;
      if (t.kind === "REPLACE") { const b = beats.get(t.beatId)!; if (String(b.version) !== String(intent.expectedVersion)) { t.status = "CONFLICT"; return err(409, "VERSION_CONFLICT", "beat version changed", { current_version: String(b.version), expected_version: String(intent.expectedVersion) }); } if (intent.metadata) Object.assign(b, intent.metadata as Json); b.version++; }
      else { const md = (intent.metadata as Json) ?? {}; beats.set(t.beatId, { id: t.beatId, version: 1, name: String(md.name ?? "New"), bpm: String(md.bpm ?? ""), key: String(md.key ?? ""), tags: [...((md.tags as string[]) ?? [])], rating: Number(md.rating ?? 0), color: (md.color as string) ?? null, color2: (md.color2 as string) ?? null, state: "ACTIVE", rank: -1000 }); }
      bump(); t.status = "COMMITTED"; t.result = { beatId: t.beatId, version: String(beats.get(t.beatId)!.version), revision: String(revision) }; return ok(transferDto(t));
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/cancel$/.exec(path)) && method === "POST" && transfers.has(m[1])) {
      const t = transfers.get(m[1])!;
      if (!transferEnded(t)) { if (t.parts.some(mayHaveSent)) t.status = "RECONCILE"; else { t.status = "CANCELED"; if (t.reservation) t.reservation = { ...(t.reservation as Json), state: "RELEASED" }; } }
      return ok(transferDto(t));
    }
    if ((m = /^\/catalog\/v1\/operations\/([^/]+)\/reservation\/renew$/.exec(path)) && method === "POST" && transfers.has(m[1])) return ok(transferDto(transfers.get(m[1])!));
    if (path === "/catalog/v1/playback/rounds" && method === "POST") {
      const set = sets.get(String(j.setId)); if (!set || set.status !== "READY" || set.baseRevision !== String(revision)) return err(409, "CURSOR_STALE", "set not READY at this revision");
      const roundId = `rnd-${nextId++}`; const from = j.fromRoundId ? rounds.get(String(j.fromRoundId)) : null;
      const r = { roundId, setId: set.setId, baseRevision: String(revision), status: "ACTIVE", remaining: set.memberIds.length, sequence: 0, mapping: new Map<number, number>(), inverse: new Map<number, number>(), consumed: new Set<string>(), commands: new Map<string, Json>() };
      rounds.set(roundId, r);
      let currentConsumed = false;
      if (typeof j.currentBeatId === "string" && set.memberIds.length > 1) currentConsumed = roundConsume(r, set, j.currentBeatId);
      if (from) for (const id of from.consumed) roundConsume(r, set, id);
      return ok(roundDto(r, { currentConsumed, created: true }), 201);
    }
    if ((m = /^\/catalog\/v1\/playback\/rounds\/([^/]+)$/.exec(path)) && method === "GET") { const r = rounds.get(m[1]); if (!r) return err(404, "NOT_FOUND", "round"); return ok(roundDto(r, { consumedCount: r.consumed.size })); }
    if ((m = /^\/catalog\/v1\/playback\/rounds\/([^/]+)\/(next|consume|release)$/.exec(path)) && method === "POST") {
      const r = rounds.get(m[1]); if (!r) return err(404, "NOT_FOUND", "round");
      if (m[2] === "release") { r.status = "RELEASED"; return ok(roundDto(r)); }
      const idk = String(j.idempotencyKey ?? key ?? ""); if (r.commands.has(idk)) return ok({ ...r.commands.get(idk)!, replay: true });
      if (r.status === "RELEASED") return err(409, "ROUND_RELEASED", "released");
      if (r.baseRevision !== String(revision)) { r.status = "STALE"; return err(409, "ROUND_STALE", "revision changed", { current_revision: String(revision) }); }
      if (String(j.sequence) !== String(r.sequence)) return err(409, "SEQUENCE_MISMATCH", "seq", { current_sequence: String(r.sequence) });
      const set = sets.get(r.setId)!; r.sequence++;
      let result: Json;
      if (m[2] === "next") {
        if (r.remaining === 0) result = { roundId: r.roundId, beatId: null, version: null, remaining: 0, sequence: String(r.sequence), roundComplete: true };
        else { const jj = Math.floor(rng() * r.remaining); const slot = roundSwap(r, jj); const id = set.memberIds[slot]; r.consumed.add(id); if (r.remaining === 0) r.status = "COMPLETE"; result = { roundId: r.roundId, beatId: id, version: String(beats.get(id)!.version), slot, remaining: r.remaining, sequence: String(r.sequence), roundComplete: r.remaining === 0 }; }
      } else { const consumed = roundConsume(r, set, String(j.beatId)); if (r.remaining === 0) r.status = "COMPLETE"; result = { roundId: r.roundId, beatId: String(j.beatId), consumed, member: set.memberIds.includes(String(j.beatId)), remaining: r.remaining, sequence: String(r.sequence), roundComplete: r.remaining === 0 }; }
      r.commands.set(idk, result); return ok(result);
    }
    if ((m = /^\/catalog\/v1\/query-sets\/([^/]+)\/neighbor$/.exec(path)) && method === "GET") {
      const set = sets.get(m[1]); if (!set) return err(404, "NOT_FOUND", "set"); if (set.status !== "READY") return err(409, "CURSOR_STALE", "set");
      const sort = u.searchParams.get("sort") ?? "manual"; const direction = u.searchParams.get("direction"); const beatId = u.searchParams.get("beatId");
      const order = sortedMembers(set, sort); if (u.searchParams.get("order") === "desc") order.reverse(); const n = order.length;
      if (n === 0) return ok({ setId: set.setId, beatId: null, version: null, member: false, total: 0, sort });
      const i = beatId ? order.indexOf(beatId) : -1; const fwd = direction === "next";
      const target = i >= 0 ? i + (fwd ? 1 : -1) : fwd ? 0 : n - 1;
      if (target < 0 || target >= n) return ok({ setId: set.setId, beatId: null, version: null, member: i >= 0, total: n, sort, edge: fwd ? "end" : "start" });
      return ok({ setId: set.setId, beatId: order[target], version: String(beats.get(order[target])!.version), member: i >= 0, total: n, sort });
    }
    if ((m = /^\/catalog\/v1\/files\/([^/]+)\/access$/.exec(path)) && method === "POST") {
      const fileId = decodeURIComponent(m[1]); const beatId = fileId.replace(/^f-/, ""); const b = beats.get(beatId); if (!b) return err(404, "NOT_FOUND", "file");
      if (b.state !== "ACTIVE") return err(403, "ACCESS_DENIED", "denied", { reason: "BEAT_NOT_ACTIVE", state: b.state });
      mediaStats.accesses++; const bytes = mediaBytesOf(beatId); const half = Math.ceil(bytes.length / 2); const parts = [[0, half], [half, bytes.length]].map(([s, e], idx) => ({ s, e, idx })).filter((p) => p.e > p.s);
      const ttl = options.grantTtlMs ?? 600_000;
      const grantsOut = parts.map((p) => { const messageId = 5000 + [...beats.keys()].indexOf(beatId) * 10 + p.idx; mediaMessages.set(messageId, { beatId, partIndex: p.idx }); return { partIndex: p.idx, size: p.e - p.s, sha256: null, hashVerified: false, verificationLevel: "PROVIDER", direct: { chatId: "-1001", messageId } }; });
      return ok({ fileId, beatId, role: "MASTER", slotKey: "MASTER", revision: String(b.version), filename: "beat.mp3", mime: "audio/mpeg", sizeBytes: bytes.length, partsTotalBytes: bytes.length, sha256: null, declaredSha256: null, cacheKey: `fake:${epoch}:${beatId}:${fileId}:${b.version}`, epoch, parts: grantsOut, ttlMs: ttl }, 201);
    }
    if (path === "/catalog/v1/tags/rename/preview" && method === "POST") { const from = String(j.from); const all = [...beats.values()]; const hit = (b: FakeBeat) => b.tags.some((t) => t.trim().toLowerCase() === from); return ok({ from, to: String(j.to), countActive: all.filter((b) => b.state === "ACTIVE" && hit(b)).length, countTrash: all.filter((b) => b.state === "TRASH" && hit(b)).length, mergesInto: all.some((b) => b.tags.some((t) => t.trim().toLowerCase() === String(j.to))), revision: String(revision), epoch, authorityEra: era }); }
    if (path === "/catalog/v1/tags/rename" && method === "POST") { const from = String(j.from); const members = [...beats.values()].filter((b) => b.tags.some((t) => t.trim().toLowerCase() === from)).map((b) => b.id); const operationId = `op-${nextId++}`; const o = { operationId, kind: "TAG_RENAME", status: "QUEUED", setId: null, selectionId: null, selectionVersion: null, expectedRevision: String(revision), committedRevision: null, memberIds: members, cursor: 0, confirmed: 0, notExecuted: 0, cancelled: 0, rename: { from, to: String(j.to) } }; operations.set(operationId, o); return ok({ ...opDto(o), created: true }, 201); }
    if (path === "/catalog/v1/facets" && method === "GET") { const scope = u.searchParams.get("scope") ?? "ACTIVE"; const f = new Map<string, number>(); for (const b of beats.values()) if (b.state === scope) for (const t of new Set(b.tags.map((x) => x.trim().toLowerCase()))) f.set(t, (f.get(t) ?? 0) + 1); const items = [...f.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([key, c]) => ({ key, label: key, count: c, representativeBeatId: "g0" })); return ok({ items, startOrdinal: 0, totalFacets: items.length, nextCursor: null, revision: String(revision) }); }
    return err(404, "NOT_FOUND", `no route ${method} ${path}`);
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers as Record<string, string>) ?? {};
    const body = init?.body; const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const r = await handle(init?.method ?? "GET", String(input), headers, parsed);
    if (r.raw) return new Response(r.body as Uint8Array, { status: r.status, headers: { ...(r.headers ?? {}) } });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json", ...(r.headers ?? {}) } });
  }) as typeof fetch;

  return {
    fetchImpl, counters, legacy, beats,
    revision: () => String(revision),
    externalEdit(beatId: string, patch: Partial<FakeBeat> = { name: "Edited elsewhere" }) { const b = beats.get(beatId)!; Object.assign(b, patch); b.version++; bump(); },
    setFailure(f: { code: string; status: number; route: RegExp } | null) { fail = f; },
    selection: (id: string) => selections.get(id),
    operation: (id: string) => operations.get(id),
    transfer: (id: string) => transfers.get(id),
    transfers: () => [...transfers.values()],
    /** Espía legacy: un runtime INDEX que jamás debe usarse en la rama POSTGRES. */
    legacyRuntime: { async getLibraryIndex() { legacy.getLibraryIndex++; return { manifest: {}, messageId: 1 }; }, async replaceLibraryIndex() { legacy.replaceLibraryIndex++; return { messageId: 2, previousMessageId: 1, beatCount: 0 }; } },
    // T14
    round: (id: string) => rounds.get(id), mediaStats, mediaBytes: mediaBytesOf,
    /** E77 — Doble del puerto Direct B: lee los medios del «Telegram» del fake y recibe los envíos del navegador. Fallos programables. */
    directState, directSent, transferKeys, ticketSessions,
    /** Los bytes en claro de un envío, descifrados con la clave que recibió el «Cloud» para ese keyId (falla si no la tiene o no cuadra). */
    async openSent(message: { sealed: Uint8Array; keyId: string; size: number }): Promise<Uint8Array> {
      const k = [...transferKeys.values()].flat().find((x) => x.keyId === message.keyId); if (!k) throw new Error("the Cloud never received this key");
      const decryptor = new CipherStreamDecryptor(await importFileKey(new Uint8Array(Buffer.from(k.key, "base64url"))), k.keyId, 0, message.size);
      const out = await decryptor.push(message.sealed); decryptor.finish();
      return new Uint8Array(Buffer.concat(out));
    },
    directPort: {
      ready: async () => directState.ready,
      lease: () => directState.lease,
      close: async () => {},
      async read(ref, o = {}) {
        if (directState.readFails > 0) { directState.readFails--; throw new Error("direct read failed"); }
        const msg = mediaMessages.get(ref.messageId); if (!msg) throw new Error("no such message");
        const bytes = mediaBytesOf(msg.beatId); const half = Math.ceil(bytes.length / 2); const part = msg.partIndex === 0 ? bytes.subarray(0, half) : bytes.subarray(half);
        const offset = o.offset ?? 0; const length = o.length ?? part.length - offset; const out = part.slice(offset, offset + length);
        mediaStats.streams++; mediaStats.bytes += out.length;
        return { blob: new Blob([out as BlobPart]), sha256: null };
      },
      async send(input, opts) {
        const fault = directState.faults.shift();
        if (fault === "unavailable") throw new DirectUnavailableError("SESSION");
        if (fault === "rejected") throw new DirectSendError({ kind: "REJECTED", code: "FLOOD_WAIT_1", retryAfterMs: 1 });
        // Como el Worker (W2): sube con el bot del arriendo, cifra con la clave del ticket y no envía si lo cifrado no es lo declarado.
        if (input.transportId !== directState.lease?.transportId) throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "SESSION_BOT_MISMATCH", retryAfterMs: 0 });
        const plain = new Uint8Array(await readBlobAsArrayBuffer(input.blob));
        const sealed = await encryptPart(input.cipher.key, input.cipher.keyId, input.cipher.partIndex, plain, input.cipher.partPlainSize, 0);
        if (sealed.byteLength !== input.size || new Sha256().update(sealed).digestHex() !== input.cipher.declaredSha256) throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 });
        // E80: como el transporte real, informa los bytes (cifrados) enviados por tramos (cuartos del archivo) antes del recibo.
        for (let k = 1; k <= 4; k++) opts?.onProgress?.(Math.floor((input.size * k) / 4), input.size);
        const messageId = 9000 + directSent.length; directSent.push({ messageId, caption: input.caption, size: input.blob.size, filename: input.filename, sealed, keyId: input.cipher.keyId, transportId: input.transportId });
        if (fault === "uncertain") throw new DirectSendError({ kind: "UNCERTAIN", code: "TIMEOUT", retryAfterMs: 60_000 });
        return { messageId, documentId: "d", size: input.size, senderId: "20", chatId: input.chatId };
      },
    } as DirectPort,
  };
}
