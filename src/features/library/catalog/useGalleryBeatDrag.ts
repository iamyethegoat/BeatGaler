// The Gallery's side of «hold a beat, drop it on a folder or a Quick Pack» (useBeatDrag): what a card carries and where it may land.
//  - A card carries itself; with beats selected, a selected card carries the whole selection (only beats this page holds: after Select All with
//    more than the page, the owner is asked to pick them one by one, as «Add to folder» does).
//  - A friend's beat never moves (it changes only through Edit); a card still uploading has no beat to move.
//  - The places are my folder piles and the packs of the Quick Packs row (never a friend's folder).
import { useRef, type RefObject } from "react";
import { errorNotice, type Notice } from "../../../lib/notice";
import { useBeatDrag, type BeatDropTarget } from "./useBeatDrag";

interface Places {
  dropTarget(id: string): string | null;
  drop(id: string, beatIds: readonly string[], fromSelection: boolean): void;
}

export function useGalleryBeatDrag({ scrollerRef, enabled, known, selection, isShared, folders, packs, notify, rejectOffline }: {
  scrollerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  /** Phone: holding a beat opens its menu, and a beat can be dropped on another (F4). */ phone?: boolean;
  /** The beat is one of the Gallery's cards (not an upload in progress). */
  known(beatId: string): boolean;
  selection: { count: number; isSelected(beatId: string): boolean; beatIds: readonly string[] };
  isShared(beatId: string): boolean;
  folders: Places | null; packs: Places | null;
  notify(notice: Notice): void; rejectOffline(action: string): boolean;
}) {
  // Whether the beats held now came from the selection (the drop ends it, as the dock's actions do). Kept across renders: a drag outlives them.
  const fromSelection = useRef(false);
  useBeatDrag({
    scrollerRef, enabled: enabled && Boolean(folders || packs),
    carry(beatId) {
      if (!known(beatId) || isShared(beatId)) return null;
      fromSelection.current = selection.count > 1 && selection.isSelected(beatId);
      if (!fromSelection.current) return [beatId];
      if (selection.beatIds.length !== selection.count) { notify(errorNotice("Select the beats one by one to move them.")); return null; }
      return selection.beatIds.filter((id) => !isShared(id));
    },
    targetOf(node): BeatDropTarget | null {
      const pack = node.closest<HTMLElement>("[data-pack]")?.dataset.pack;
      if (pack && packs?.dropTarget(pack)) return { kind: "pack", id: pack };
      const folder = node.closest<HTMLElement>("[data-folder-card]")?.dataset.folderCard;
      if (folder && folders?.dropTarget(folder)) return { kind: "folder", id: folder };
      return null;
    },
    drop(target, beatIds) {
      if (rejectOffline(target.kind === "pack" ? "Adding to a Quick Pack" : "Adding to a folder")) return;
      (target.kind === "pack" ? packs : folders)?.drop(target.id, beatIds, fromSelection.current);
    },
  });
}
