// Files that reach the Gallery: «Add beat», and what is dropped on the page. What a drop does depends on the file (catalogDropRouting):
// an image on a card is its cover, an MP3 or WAV on a card replaces its audio after asking, and outside a card it is a new beat.
import { useEffect, useState } from "react";
import { appAlert } from "../../../lib/dialog";
import { pickedFiles } from "../../import/bulk/folderFiles";
import { routeDrop } from "./catalogDropRouting";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";
import { useCatalogFileDrop } from "./useCatalogFileDrop";

export function useGalleryAddBeat(scope: CatalogGalleryScope, refusesDrop: (beatId: string) => boolean) {
  const { actions, editor } = scope;
  const { showAdd, setShowAdd, review, folder } = scope.imports;
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const { active, targetId } = useCatalogFileDrop({
    enabled: !droppedFile && !showAdd && !editor.drawer && !review && !scope.snapshot.provisional,
    onDrop: (event) => {
      const action = routeDrop(event);
      if (action.type === "alert") { void appAlert({ title: action.title, message: action.message }); return; }
      if (action.type !== "import" && action.type !== "bulk" && refusesDrop(action.beatId)) return; // a friend's beat changes only through Edit
      if (actions.rejectOfflineMutation()) return;
      if (action.type === "import") { setDroppedFile(action.file); setShowAdd(true); }
      else if (action.type === "bulk") void folder.bulk.read(action.files);
      else if (action.type === "replace-audio") void editor.replaceAudioByDrop(action.beatId, action.file);
      else if (action.type === "artwork-file") void editor.replaceArtworkByDrop(action.beatId, [{ kind: "file", file: action.file }]);
      else void editor.replaceArtworkByDrop(action.beatId, action.sources);
    },
  });
  // Closing «Add beat» by any way (Escape too) lets the dropped file go and lets files be dropped again.
  useEffect(() => { if (!showAdd) setDroppedFile(null); }, [showAdd]);
  const close = () => { setDroppedFile(null); setShowAdd(false); };
  const { chooseFolder } = folder;

  return {
    open: () => { if (!actions.rejectOfflineMutation()) setShowAdd(true); },
    /** A file is over the page and not over a card. */ dropping: active && !targetId,
    /** From «what to do next»: a whole folder at once, where the browser can choose one. */
    chooseFolder: chooseFolder && (() => { if (!actions.rejectOfflineMutation()) void chooseFolder(); }),
    /** The props of «Add beat», or null while it is closed. */
    window: showAdd ? {
      initialFile: droppedFile ?? undefined, onClose: close, onAdd: scope.imports.addBeatsAndReview,
      onSeveral: (files: Parameters<typeof pickedFiles>[0]) => { close(); void folder.bulk.read(pickedFiles(files), true); },
      onChooseFolder: chooseFolder ? () => { close(); void chooseFolder(); } : undefined,
    } : null,
  };
}
export type GalleryAddBeat = ReturnType<typeof useGalleryAddBeat>;
