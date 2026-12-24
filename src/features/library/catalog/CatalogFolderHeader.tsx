// Ola 4 · W2: the head of an open folder, ported from Studio (Visual.tsx `.vx-head`): its name (one click edits it; Enter
// saves) and «Public · N beats», the Private/Public pill, the link of a public folder and «···» (delete). The folder's
// visibility is the visibility of all its beats: Public asks once before it happens, Private happens at once.
import { useState } from "react";
import { Button, Dot, MenuButton, Segmented, type MenuItem } from "../../../design-system/components";
import type { CatalogFolder, FolderVisibility } from "./catalogFoldersApi";
import "./folders.css";

export const beatsOf = (count: number) => `${count} beat${count === 1 ? "" : "s"}`;
/** «Public · 9 beats». */
export const folderNote = ({ visibility, beatCount }: Pick<CatalogFolder, "visibility" | "beatCount">) => `${visibility === "PUBLIC" ? "Public" : "Private"} · ${beatsOf(beatCount)}`;
const NAME_MAX = 60;

function FolderName({ name, onRename, editing }: { name: string; onRename: (name: string) => void; editing: boolean }) {
  const [draft, setDraft] = useState<string | null>(editing ? name : null);
  if (draft === null) return <h1><button type="button" className="bgf-name" title="Rename" onClick={() => setDraft(name)}>{name}</button></h1>;
  const save = () => { const next = draft.trim(); setDraft(null); if (next && next !== name) onRename(next); };
  return <h1><input className="bgf-name" aria-label="Folder name" autoFocus onFocus={(event) => { if (editing) event.target.select(); }} maxLength={NAME_MAX} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={save}
    onKeyDown={(event) => { if (event.key === "Enter") save(); else if (event.key === "Escape") { event.stopPropagation(); setDraft(null); } }} /></h1>;
}

export function CatalogFolderHeader({ folder, showVisibility, pending, onRename, onVisibility, onCopyLink, editing, menu, onMenu }: {
  showVisibility: boolean; editing: boolean; menu: readonly MenuItem[]; onMenu: (id: string) => void;
  folder: CatalogFolder; /** The visibility being confirmed: the pill already shows it. */ pending?: FolderVisibility | null; onRename: (name: string) => void;
  /** Absent where the owner has no profile to show a public folder on: the pill is not drawn. */ onVisibility?: (visibility: FolderVisibility) => void;
  /** Absent while the folder is private. */ onCopyLink?: () => void;
}) {
  const isPublic = folder.visibility === "PUBLIC";
  return (
    <div className="bgf-head-host">
      <div className="bgf-head" data-folder={folder.folderId}>
        <div>
          <FolderName key={folder.name} name={folder.name} onRename={onRename} editing={editing} />
          <p>{showVisibility && isPublic && <Dot tone="public" />}{showVisibility ? folderNote(folder) : beatsOf(folder.beatCount)}</p>
        </div>
        {onVisibility && <Segmented float label="Folder visibility" options={[{ value: "PRIVATE", label: "Private" }, { value: "PUBLIC", label: "Public" }]}
          value={pending ?? folder.visibility} onChange={(value) => { if (value !== folder.visibility) onVisibility(value); }} />}
        {onCopyLink && <Button float icon="link" label="Copy link" onClick={onCopyLink} />}
        <MenuButton label="Folder options" align="right" onPick={onMenu} items={menu}>
          {(open, toggle) => <Button float icon="more" label="More options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
        </MenuButton>
      </div>
    </div>
  );
}
