// The blocks of the catalog query: which page can join the ones already loaded, how it becomes a block and which blocks are let go.
// Nothing here keeps state; catalogQueryStore does.
import { messageOf } from "../../../lib/errorCode";
import { isCatalogApiError, type CatalogBeatDto, type CatalogPage } from "./catalogApi";
import type { CatalogStoreSnapshot } from "./catalogQueryStore";

export interface CatalogBlock {
  startOrdinal: number;
  items: readonly CatalogBeatDto[];
  nextCursor: string | null;
  previousCursor: string | null;
  resumeCursor: string;
  bytes: number;
}
export interface CatalogEdgeError { code: string; status: number | null; message: string; direction: "forward" | "backward" | "first" }

export const bytesOf = (items: readonly CatalogBeatDto[]): number => new TextEncoder().encode(JSON.stringify(items)).length;
/** Mismo contenido JSON (los DTO llegan del servidor como objetos nuevos en cada petición aunque nada haya cambiado). */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameData(x, b[i]));
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(b)) return false;
  const ka = Object.keys(a); const ob = b as Record<string, unknown>;
  return ka.length === Object.keys(ob).length && ka.every((k) => sameData((a as Record<string, unknown>)[k], ob[k]));
}
export const errorOf = (error: unknown, direction: CatalogEdgeError["direction"]): CatalogEdgeError =>
  isCatalogApiError(error) ? { code: error.code, status: error.status, message: error.message, direction }
    : {
      code: (error as { name?: string })?.name === "CatalogNetworkError" ? "OFFLINE" : "ERROR", status: null,
      message: messageOf(error), direction
    };

// Validación de una página contra el contexto vigente antes de publicarla (V04 §11).
export function validatePage(
  page: CatalogPage, { context: ctx, provisional, revision, blocks }: Pick<CatalogStoreSnapshot, "context" | "provisional" | "revision" | "blocks">,
  { expectStart, direction, blockSize }: { expectStart: number | null; direction: CatalogEdgeError["direction"]; blockSize: number },
): CatalogEdgeError | null {
  if (ctx
    && (page.authorityEra !== ctx.authority_era || page.epoch !== ctx.authority_epoch
      || page.generationId !== ctx.generation_id)) return {
        code: "CONTEXT_MISMATCH", status: null, message: "page belongs to another era/epoch/generation", direction
      };
  // Un bloque provisional (copia local) no fija revisión: la primera página de PostgreSQL lo sustituye aunque la revisión haya cambiado.
  // Tampoco una página «first»: sustituye a todos los bloques residentes (carga inicial o `refreshResident`), no se une a ellos.
  if (direction !== "first" && !provisional && revision !== null && page.revision !== revision
    && blocks.length > 0) return { code: "CURSOR_STALE", status: 409, message: "revision changed between blocks", direction };
  if (expectStart !== null && page.startOrdinal !== expectStart) return {
    code: "ORDINAL_GAP", status: null, message: `expected ordinal ${expectStart}, got ${page.startOrdinal}`, direction
  };
  if (page.items.length > blockSize) return {
    code: "BLOCK_TOO_LARGE", status: null, message: "server returned more than a block", direction
  };
  const ids = new Set<string>();
  for (const it of page.items) {
    if (ids.has(it.id)) return { code: "DUPLICATE_ID", status: null, message: `duplicate id ${it.id} in block`, direction };
    ids.add(it.id);
  }
  return null;
}
// Un beat que ya estaba residente y no cambió conserva su objeto (una comparación por beat y petición): quien lo pinta compara por
// identidad y no lo vuelve a dibujar tras una actualización en el sitio o la revalidación de la copia local.
export function toBlock(page: CatalogPage, residentBlocks: readonly CatalogBlock[]): CatalogBlock {
  const resident = new Map<string, CatalogBeatDto>();
  for (const b of residentBlocks) for (const it of b.items) resident.set(it.id, it);
  const items = page.items.map((it) => { const old = resident.get(it.id); return old && sameData(old, it) ? old : it; });
  return {
    startOrdinal: page.startOrdinal, items: Object.freeze(items), nextCursor: page.nextCursor, previousCursor: page.previousCursor,
    resumeCursor: page.resumeCursor, bytes: bytesOf(page.items)
  };
}
// Evicción solo en extremos, nunca dentro de la protección; libera referencias al confirmar (plan B §5).
export function evict(
  blocks: readonly CatalogBlock[], protectedRange: { start: number; end: number }, { maxBlocks, maxBytes }: { maxBlocks: number; maxBytes: number },
): CatalogBlock[] {
  const out = blocks.slice();
  const over = () => out.length > maxBlocks || out.reduce((n, b) => n + b.bytes, 0) > maxBytes;
  while (out.length > 1 && over()) {
    const first = out[0]; const last = out[out.length - 1];
    const firstProtected = first.startOrdinal + first.items.length > protectedRange.start && first.startOrdinal < protectedRange.end;
    const lastProtected = last.startOrdinal + last.items.length > protectedRange.start && last.startOrdinal < protectedRange.end;
    if (firstProtected && lastProtected) break; // STOP-BUDGET: no se crece; el llamador decide
    // extremo más alejado de la protección
    const dFirst = protectedRange.start - (first.startOrdinal + first.items.length);
    const dLast = last.startOrdinal - protectedRange.end;
    if (!lastProtected && (firstProtected || dLast >= dFirst)) out.pop(); else out.shift();
  }
  return out;
}
export function itemAt(blocks: readonly CatalogBlock[], ordinal: number): CatalogBeatDto | null {
  for (const b of blocks) if (ordinal >= b.startOrdinal && ordinal < b.startOrdinal + b.items.length) return b.items[ordinal - b.startOrdinal];
  return null;
}
