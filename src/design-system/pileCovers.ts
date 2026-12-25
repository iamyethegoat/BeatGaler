// Folders and Quick Packs: which covers make the pile. The server sends up to 12 candidates (in their order); the pile shows 3 of them
// at random. The pick is new on every page load and stays the same while the page is open, so a re-render never reshuffles it.
const SEED = Math.floor(Math.random() * 0x7fffffff);

function hash(text: string): number {
  let h = 2166136261 ^ SEED;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Up to `count` of `items`, the same ones for the same `key` until the page reloads. `idOf` names each item so the pick does not move
 *  when the list only changes order. */
export function pickCovers<T>(items: readonly T[], key: string, idOf: (item: T) => string, count = 3): T[] {
  if (items.length <= count) return [...items];
  return [...items].map((item) => ({ item, rank: hash(`${key}\u0000${idOf(item)}`) }))
    .sort((a, b) => a.rank - b.rank).slice(0, count).map(({ item }) => item);
}

export const pickCoverIds = (ids: readonly string[], key: string, count = 3) => pickCovers(ids, key, (id) => id, count);

/** The place of a cover that is still on its way, so nothing moves when it arrives. A valid 1×1 transparent GIF: Safari draws a
 *  broken-image icon for an invalid one (Chrome draws nothing). */
export const PENDING_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
