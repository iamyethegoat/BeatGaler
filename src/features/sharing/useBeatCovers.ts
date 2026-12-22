// The beats a pack shows (its row's pile, its page), which the Gallery may not hold: their covers, decrypted by the catalog's media
// client a few at a time. Where the server already sent the cover's reference (GET /shares and the pack's page send it, as folders do)
// it is decrypted at once; otherwise the beat is read first (GET /catalog/v1/beats/:id). A read that fails is asked again the next time
// the list changes.
import { useEffect, useRef, useState } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import type { CatalogBeatDto, CatalogFileRef } from "../library/catalog/catalogApi";

const AT_ONCE = 4;
interface Known { dto: CatalogBeatDto | null; artwork: boolean; cover: string | null }

export function useBeatCovers(ids: readonly string[], ports: {
  getBeat: (beatId: string) => Promise<CatalogBeatDto>; loadArtwork: (ref: CatalogFileRef, beatId: string) => Promise<string>;
  /** The covers the server already named: a beat here (null = it has none) is never read just for its cover. */
  refs?: ReadonlyMap<string, CatalogFileRef | null>;
}) {
  const [known, setKnown] = useState<ReadonlyMap<string, Known>>(() => new Map());
  const latest = useRef(ports); latest.current = ports;
  const work = useRef({ asked: new Set<string>(), queue: [] as string[], running: 0 });
  const key = ids.join("\n");
  useEffect(() => {
    const { asked, queue } = work.current;
    for (const id of key ? key.split("\n") : []) if (!asked.has(id)) { asked.add(id); queue.push(id); }
    const remember = (id: string, value: Known) => setKnown((previous) => new Map(previous).set(id, value));
    const read = async (id: string) => {
      try {
        const named = latest.current.refs;
        if (named?.has(id)) {
          const ref = named.get(id) ?? null;
          remember(id, { dto: null, artwork: Boolean(ref), cover: null });
          if (ref) remember(id, { dto: null, artwork: true, cover: await latest.current.loadArtwork(ref, id) });
          return;
        }
        const dto = await latest.current.getBeat(id);
        remember(id, { dto, artwork: Boolean(dto.artwork), cover: null });
        if (dto.artwork) remember(id, { dto, artwork: true, cover: await latest.current.loadArtwork(dto.artwork, id) });
      } catch {
        asked.delete(id);
      }
    };
    const pump = () => {
      const state = work.current;
      while (state.running < AT_ONCE && state.queue.length) {
        state.running++;
        void read(state.queue.shift()!).finally(() => { state.running--; pump(); });
      }
    };
    pump();
  }, [key]);
  return {
    dtoOf: (beatId: string) => known.get(beatId)?.dto ?? null,
    /** Its picture; a beat without one gets its generated background, as in the Gallery and the folders' piles. Null while unknown. */
    coverOf: (beatId: string) => {
      const beat = known.get(beatId);
      return beat ? beat.cover ?? (beat.artwork ? null : getProceduralBeatBackgroundDataUrl(beatId)) : null;
    },
  };
}
