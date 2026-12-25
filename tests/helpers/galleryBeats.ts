import type { SortKey } from "../../src/features/library/shell/GalleryTools";
import type { Beat } from "../../src/types";

/** What the server does for the header's controls, for a page that mounts them over a fixed list of beats. */
export function galleryBeats(beats: readonly Beat[], search: string, included: ReadonlySet<string>, excluded: ReadonlySet<string>, sort: SortKey): Beat[] {
  const q = search.trim().toLowerCase();
  const shown = beats.filter(({ name, tags }) => (!q || name.toLowerCase().includes(q))
    && (!included.size || tags.some((tag) => included.has(tag))) && !tags.some((tag) => excluded.has(tag)));
  if (sort === "name") return shown.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === "bpm") return shown.sort((a, b) => Number(a.bpm) - Number(b.bpm));
  return sort === "rating" ? shown.sort((a, b) => b.rating - a.rating) : shown;
}
