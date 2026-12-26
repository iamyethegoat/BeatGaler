// What my folders and the ones friends share with me draw the same way: the pile of covers of a folder and its card in the grid.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PileCard } from "../../../design-system/components";
import { pickCovers } from "../../../design-system/pileCovers";
import { getProceduralBeatBackgroundDataUrl } from "../../../lib/proceduralBeatBackground";
import type { CatalogFileRef } from "./catalogApi";

const COVERS_AT_ONCE = 4;
interface FolderCover { beatId: string; artwork: CatalogFileRef | null }
/** `ownerId`: only on a friend's folder. */
interface PileFolder { name: string; ownerId?: string; covers: readonly FolderCover[] }

const keyOf = (folder: PileFolder, { fileId, revision }: CatalogFileRef) => `${folder.ownerId ?? ""}|${fileId}|${revision}`;

/** The covers of the folders that are on screen: each one is read once, a few at a time. */
export function useFolderCovers<F extends PileFolder>(idOf: (folder: F) => string, load: (folder: F, artwork: CatalogFileRef, beatId: string) => Promise<string>) {
  const [known, setKnown] = useState<ReadonlyMap<string, string>>(() => new Map());
  const ports = useRef({ idOf, load }); ports.current = { idOf, load };
  const work = useRef({ asked: new Set<string>(), queue: [] as Array<() => Promise<void>>, running: 0 });
  /** 3 of the candidates, at random for this page load; the first one is on top. */
  const pick = useCallback((folder: F) => pickCovers(folder.covers, ports.current.idOf(folder), (cover) => cover.beatId), []);
  /** Asks for the covers of a folder's pile, or only for the first `count`. */
  const want = useCallback((folder: F, count?: number) => {
    const state = work.current;
    for (const { artwork, beatId } of pick(folder).slice(0, count)) {
      const key = artwork && keyOf(folder, artwork);
      if (!key || state.asked.has(key)) continue;
      state.asked.add(key);
      // A cover that fails is asked again the next time its folder is drawn.
      state.queue.push(() => ports.current.load(folder, artwork, beatId)
        .then((url) => setKnown((was) => new Map(was).set(key, url)), () => { state.asked.delete(key); }));
    }
    const pump = () => {
      while (state.running < COVERS_AT_ONCE && state.queue.length) {
        state.running++;
        void state.queue.shift()!().finally(() => { state.running--; pump(); });
      }
    };
    pump();
  }, [pick]);
  return useMemo(() => {
    const urlOf = (folder: F, cover: FolderCover) =>
      (cover.artwork && known.get(keyOf(folder, cover.artwork))) || getProceduralBeatBackgroundDataUrl(cover.beatId);
    return {
      want,
      /** The pile, from the bottom up. */
      pile: (folder: F) => pick(folder).reverse().map((cover) => urlOf(folder, cover)),
      /** The cover on top of the pile; null for an empty folder. */
      top: (folder: F) => { const [first] = pick(folder); return first ? urlOf(folder, first) : null; },
    };
  }, [known, pick, want]);
}

/** A folder in the grid: the beat card with a pile of its covers. */
export function FolderCard<F extends PileFolder>({ folder, covers, tone, note, onOpen, onMenu }: {
  folder: F; covers: ReturnType<typeof useFolderCovers<F>>; tone?: "public"; note: ReactNode; onOpen: () => void; onMenu: (x: number, y: number) => void;
}) {
  const { want } = covers;
  useEffect(() => { want(folder); }, [folder, want]);
  return <PileCard title={folder.name} tone={tone} covers={covers.pile(folder)} note={note} onOpen={onOpen} onContext={onMenu} />;
}
