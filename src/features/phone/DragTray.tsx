// Phone: the tray of folders that comes down while a beat is carried (useBeatDrag marks the root). Its chips are drop places like
// the piles of the Gallery (`data-folder-card`), plus «New folder» (`data-new-folder`). Styles: phone-drag.css.
import { Icon } from "../../design-system/components";
import type { useGalleryFolders } from "../library/catalog/useGalleryFolders";
import "./phone-drag.css";

/** As many folders as two rows hold beside «New folder»; the rest are one tap away in «Add to folder». */
const CHIPS = 7;

export function DragTray({ folders }: { folders: Pick<ReturnType<typeof useGalleryFolders>, "handlers" | "list"> }) {
  if (!folders.handlers) return null;
  return (
    <div className="bg-root bg-drag-tray" aria-hidden="true">
      {folders.list.slice(0, CHIPS).map((folder) => <div key={folder.folderId} className="bg-drag-chip" data-folder-card={folder.folderId}><Icon name="folder" /><span>{folder.name}</span></div>)}
      <div className="bg-drag-chip" data-new-folder=""><Icon name="plus" /><span>New folder</span></div>
    </div>
  );
}
