// The Gallery's side of «hold a beat, drop it on a folder or a Quick Pack» (useBeatDrag): what a card carries and where it may land.
//  - A card carries itself; with beats selected, a selected card carries the whole selection (also the beats this page has not loaded: the
//    drop reads them).
//  - A friend's beat never moves (it changes only through Edit); a card still uploading has no beat to move.
//  - The places are my folder piles, the packs of the Quick Packs row (never a friend's folder) and, outside a folder, another beat of
//    mine: a new folder is made with them. On a computer it is made at once and opens with its name ready to type (as on an iPhone's home
//    screen); on a phone its name is asked first, because the keyboard only comes up with the finger that let go.
//  - Phone: the hold opens the card's menu first (the card answers `beatcard:hold`), and the card it lifts is what the finger carries; a
//    beat also lands on the tray's «New folder».
import { useRef, type RefObject } from "react";
import { takeLift } from "../../phone/PhoneHoldMenu";
import type { Beat } from "../../../types";
import { useBeatDrag, type BeatDropTarget } from "./useBeatDrag";

interface Places {
  dropTarget(id: string): string | null;
  drop(id: string, beatIds: readonly string[], fromSelection: boolean): void;
}
interface FolderPlaces extends Places {
  /** A folder is open: a beat is not dropped on another there. */ inFolder: boolean;
  /** Asks the name of a new folder with these beats. */ createWith(beatIds: readonly string[], fromSelection: boolean): void;
  /** Makes the new folder and opens it on its name. */ createOpen(beatIds: readonly string[], fromSelection: boolean): void;
}

export function useGalleryBeatDrag({ scrollerRef, enabled, phone = false, known, selection, isShared, folders, packs, rejectOffline }: {
  scrollerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  /** Phone: holding a beat opens its menu, and its folders come down in the tray. */ phone?: boolean;
  /** The beat is one of the Gallery's cards (not an upload in progress). */
  known(beatId: string): boolean;
  selection: { count: number; isSelected(beatId: string): boolean; /** The loaded ones. */ beatIds: readonly string[]; /** Every one. */ withAll(use: (beats: readonly Beat[]) => void): void };
  isShared(beatId: string): boolean;
  folders: FolderPlaces | null; packs: Places | null;
  rejectOffline(action: string): boolean;
}) {
  // Whether the beats held now came from the selection (the drop ends it, as the dock's actions do). Kept across renders: a drag outlives them.
  const fromSelection = useRef(false);
  useBeatDrag({
    // On a phone the hold is also the way to the card's menu, with or without places to drop on.
    scrollerRef, enabled: enabled && (phone || Boolean(folders || packs)),
    ...(phone ? {
      // The card is told where the finger holds it; the one that opens its menu prevents the event's default.
      hold: (card: HTMLElement, x: number, y: number) => !card.dispatchEvent(new CustomEvent("beatcard:hold", { detail: { x, y }, cancelable: true })),
      picture: takeLift,
    } : null),
    carry(beatId) {
      if (!known(beatId) || isShared(beatId)) return null;
      fromSelection.current = selection.count > 1 && selection.isSelected(beatId);
      if (!fromSelection.current) return [beatId];
      return selection.beatIds.filter((id) => !isShared(id));
    },
    count: () => (fromSelection.current ? selection.count : 1),
    targetOf(node): BeatDropTarget | null {
      const pack = node.closest<HTMLElement>("[data-pack]")?.dataset.pack;
      if (pack && packs?.dropTarget(pack)) return { kind: "pack", id: pack };
      const folder = node.closest<HTMLElement>("[data-folder-card]")?.dataset.folderCard;
      if (folder && folders?.dropTarget(folder)) return { kind: "folder", id: folder };
      if (!folders) return null;
      if (node.closest("[data-new-folder]")) return { kind: "new", id: "" };
      if (folders.inFolder) return null;
      const beat = node.closest<HTMLElement>("[data-beat-card-id]")?.dataset.beatCardId;
      return beat && known(beat) && !isShared(beat) ? { kind: "beat", id: beat } : null;
    },
    drop(target, beatIds) {
      if (rejectOffline(target.kind === "pack" ? "Adding to a Quick Pack" : "Adding to a folder")) return;
      const many = fromSelection.current;
      const land = (ids: readonly string[]) => {
        if (target.kind === "new") folders?.createWith(ids, many);
        else if (target.kind === "beat") folders?.[phone ? "createWith" : "createOpen"]([...new Set([...ids, target.id])], many);
        else (target.kind === "pack" ? packs : folders)?.drop(target.id, ids, many);
      };
      if (many) selection.withAll((beats) => land(beats.map((beat) => beat.id))); else land(beatIds);
    },
  });
}
