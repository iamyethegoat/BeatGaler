// Ola 4 · W2: the head of an open folder, ported from Studio (Visual.tsx `.vx-head`): its name (one click edits it; Enter
// saves) and «Public · N beats», the Private/Public pill, the link of a public folder and «···» (delete). The folder's
// visibility is the visibility of all its beats: Public asks once before it happens, Private happens at once.
import type { ReactNode } from "react";
import { Button, Dot, EditableTitle, MenuButton, Segmented, type MenuItem } from "../../../design-system/components";
import type { CatalogFolder, FolderVisibility } from "./catalogFoldersApi";
import "./folders.css";
import { beatsOf } from "../../../lib/words";

/** «Public · 9 beats». */
export const folderNote = ({ visibility, beatCount }: Pick<CatalogFolder, "visibility" | "beatCount">) => `${visibility === "PUBLIC" ? "Public" : "Private"} · ${beatsOf(beatCount)}`;
const NAME_MAX = 60;

/** The head of an open folder, mine or a friend's: its name, a line under it and «···». */
export function FolderHead({ mark, title, note, menu, onMenu, children }: {
  mark: Record<`data-${string}`, string>; title: ReactNode; note: ReactNode; menu: readonly MenuItem[]; onMenu: (id: string) => void;
  /** Between the name and «···». */ children?: ReactNode;
}) {
  return (
    <div className="bgf-head-host">
      <div className="bgf-head" {...mark}>
        <div>
          {title}
          <p>{note}</p>
        </div>
        {children}
        <MenuButton label="Folder options" align="right" onPick={onMenu} items={menu}>
          {(open, toggle) => <Button float icon="more" label="More options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
        </MenuButton>
      </div>
    </div>
  );
}

export function CatalogFolderHeader({ folder, showVisibility, pending, onRename, onVisibility, onCopyLink, editing, menu, onMenu }: {
  showVisibility: boolean; editing: boolean; menu: readonly MenuItem[]; onMenu: (id: string) => void;
  folder: CatalogFolder; /** The visibility being confirmed: the pill already shows it. */ pending?: FolderVisibility | null; onRename: (name: string) => void;
  /** Absent where the owner has no profile to show a public folder on: the pill is not drawn. */ onVisibility?: (visibility: FolderVisibility) => void;
  /** Absent while the folder is private. */ onCopyLink?: () => void;
}) {
  const isPublic = folder.visibility === "PUBLIC";
  return (
    <FolderHead mark={{ "data-folder": folder.folderId }} menu={menu} onMenu={onMenu}
      title={<EditableTitle key={folder.name} className="bgf-name" label="Folder name" value={folder.name} maxLength={NAME_MAX}
        editing={editing} selectAll={editing} onRename={onRename} />}
      note={<>{showVisibility && isPublic && <Dot tone="public" />}{showVisibility ? folderNote(folder) : beatsOf(folder.beatCount)}</>}>
      {onVisibility && <Segmented float label="Folder visibility" options={[{ value: "PRIVATE", label: "Private" }, { value: "PUBLIC", label: "Public" }]}
        value={pending ?? folder.visibility} onChange={(value) => { if (value !== folder.visibility) onVisibility(value); }} />}
      {onCopyLink && <Button float icon="link" label="Copy link" onClick={onCopyLink} />}
    </FolderHead>
  );
}
