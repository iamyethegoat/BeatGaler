// Every beat of a selection that lives on the server: the ones on screen are not all of them. It reads the library as it is filtered (a
// change of filters clears the selection) and keeps the marked ones, and stops as soon as it has them all.
import type { CatalogBeatDto, CatalogListRequest, CatalogPage } from "../../library/catalog/catalogApi";
import type { CatalogSelection } from "../../library/catalog/catalogCommandsApi";

export interface SaleBeat { id: string; version: string; public: boolean; copy: boolean; hasWav: boolean; hasStems: boolean }
const PAGE = 240;

export function createSelectedBeatsReader({ listBeats, getSelection, query, selection }: {
  listBeats: (request: CatalogListRequest, signal?: AbortSignal) => Promise<CatalogPage>;
  getSelection: (selectionId: string, beatIds: string[], signal?: AbortSignal) => Promise<Pick<CatalogSelection, "flags" | "defaultSelected">>;
  query: () => Omit<CatalogListRequest, "limit" | "cursor">;
  selection: () => { selectionId: string | null; count: number };
}) {
  return async (signal?: AbortSignal): Promise<SaleBeat[]> => {
    const { selectionId, count } = selection();
    const out: SaleBeat[] = [];
    if (!selectionId) return out;
    const request = query();
    let cursor: string | null = null;
    do {
      const page: CatalogPage = await listBeats({ ...request, limit: PAGE, cursor }, signal);
      const mine = page.items.filter((beat) => !beat.owner);
      if (mine.length) {
        const marks = await getSelection(selectionId, mine.map((beat) => beat.id), signal);
        for (const beat of mine) if (marks.flags?.[beat.id] ?? marks.defaultSelected) out.push(saleBeat(beat));
      }
      cursor = page.nextCursor;
    } while (cursor && out.length < count);
    return out;
  };
}
const saleBeat = (beat: CatalogBeatDto): SaleBeat =>
  ({ id: beat.id, version: beat.version, public: beat.visibility === "PUBLIC", copy: Boolean(beat.copy), hasWav: beat.hasWav, hasStems: beat.hasStems });
export type SelectedBeatsReader = ReturnType<typeof createSelectedBeatsReader>;
