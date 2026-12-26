// Every beat of a selection that lives on the server: the ones on screen are not all of them. It reads the library as it is filtered (a
// change of filters clears the selection) and keeps the marked ones, and stops as soon as it has them all.
import type { CatalogBeatDto, CatalogListRequest, CatalogPage } from "./catalogApi";
import type { CatalogSelection } from "./catalogCommandsApi";

const PAGE = 240;

export function createSelectedBeatsReader({ listBeats, getSelection, query, selection }: {
  listBeats: (request: CatalogListRequest, signal?: AbortSignal) => Promise<CatalogPage>;
  getSelection: (selectionId: string, beatIds: string[], signal?: AbortSignal) => Promise<Pick<CatalogSelection, "flags" | "defaultSelected">>;
  query: () => Omit<CatalogListRequest, "limit" | "cursor">;
  selection: () => { selectionId: string | null; count: number };
}) {
  return async (signal?: AbortSignal): Promise<CatalogBeatDto[]> => {
    const { selectionId, count } = selection();
    const out: CatalogBeatDto[] = [];
    if (!selectionId) return out;
    const request = query();
    let cursor: string | null = null;
    do {
      const page: CatalogPage = await listBeats({ ...request, limit: PAGE, cursor }, signal);
      const mine = page.items.filter((beat) => !beat.owner);
      if (mine.length) {
        const marks = await getSelection(selectionId, mine.map((beat) => beat.id), signal);
        for (const beat of mine) if (marks.flags?.[beat.id] ?? marks.defaultSelected) out.push(beat);
      }
      cursor = page.nextCursor;
    } while (cursor && out.length < count);
    return out;
  };
}
