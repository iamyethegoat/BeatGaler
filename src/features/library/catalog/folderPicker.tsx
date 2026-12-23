// Ola 4 · W2: the objects of folders, ported as they are from Studio (Ola45.tsx `AddToFolder` and `Confirm`, approved).
//  - «Add to folder»: the beat (or how many), «New folder» and the owner's folders. One tap on a folder puts the beats
//    there: a beat lives in one folder, so it leaves the one it was in.
//  - «Make <folder> public?»: the one confirmation before all the beats of a folder become public.
import { useState } from "react";
import { Button, Dot, Field, GlassObject, Icon, List, Row, shortKey } from "../../../design-system/components";
import type { Beat } from "../../../types";
import { beatsOf, folderNote } from "./CatalogFolderHeader";
import type { CatalogFolder } from "./catalogFoldersApi";
import { profileAddress } from "../../profile/myProfileApi";
import "../../../components/objects.css";
import "./folders.css";

/** A row's place while its cover is still on its way, so the rows do not move when it arrives. */
const NO_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const NAME_MAX = 60;

export function FolderPickerObject({ showVisibility, create = false, beats, count, folders, insideId, busy, coverOf, onAdd, onCreate, onClose }: {
  /** The beats this page holds of the ones being added; `count` is how many are being added. */ beats: readonly Beat[]; count: number;
  showVisibility: boolean; /** It opens on the new folder's name. */ create?: boolean;
  folders: readonly CatalogFolder[]; /** The folder the beat is in already, when it is one beat and it is known. */ insideId: string | null; busy: boolean;
  coverOf: (folder: CatalogFolder) => string | null; onAdd: (folder: CatalogFolder) => void; onCreate: (name: string) => void; onClose: () => void;
}) {
  const [creating, setCreating] = useState(create);
  const [name, setName] = useState("");
  const first = beats[0];
  const one = count === 1 && first ? first : null;
  const title = name.trim();
  return (
    <GlassObject size="small" title="Add to folder" onClose={onClose}>
      <List style={{ marginBottom: 12 }}>
        <Row hover={false} image={first ? first.image_preview_base64 || first.image_base64 : null} title={one ? one.name : beatsOf(count)} note={one ? `${one.bpm} BPM · ${shortKey(one.key)}` : undefined} />
      </List>
      <div className="bgf-picker">
        <List style={{ maxHeight: 420, overflow: "auto" }}>
          {creating
            ? <form className="bg-row" onSubmit={(event) => { event.preventDefault(); if (title && !busy) onCreate(title); }}>
                <Field label="Folder name" autoFocus placeholder="Folder name" maxLength={NAME_MAX} value={name} onChange={setName} style={{ flex: 1 }}>
                  <Button type="submit" size={36} variant="primary" disabled={!title || busy}>Create</Button>
                </Field>
              </form>
            : <button type="button" className="bg-row bgf-new" data-size="large" data-hover="" onClick={() => setCreating(true)}>
                <span className="bgo-addbox"><Icon name="plus" /></span><span className="bg-row-text"><b>New folder</b></span>
              </button>}
          {folders.map((folder) => {
            const inside = folder.folderId === insideId;
            return <Row key={folder.folderId} large image={coverOf(folder) ?? NO_COVER} title={folder.name}
              note={<span className="bgf-inline">{showVisibility && folder.visibility === "PUBLIC" && <Dot tone="public" />}{showVisibility ? folderNote(folder) : beatsOf(folder.beatCount)}{inside && one ? ` · ${one.name} is here` : ""}</span>}
              end={inside ? <Icon name="check" /> : undefined} onClick={inside || busy ? undefined : () => onAdd(folder)} />;
          })}
        </List>
      </div>
    </GlassObject>
  );
}

export function FolderPublicObject({ folder, handle, busy, onSave, onClose }: { folder: CatalogFolder; /** The owner's @. */ handle: string; busy: boolean; onSave: () => void; onClose: () => void }) {
  const n = folder.beatCount;
  return <MakePublicObject name={folder.name} handle={handle} busy={busy} onSave={onSave} onClose={onClose}
    intro={n === 0 ? "It will show" : n === 1 ? "Its beat will be public" : `All ${n} beats will be public`} />;
}

export function MakePublicObject({ name, handle, intro, firstBeat, busy, onSave, onClose }: {
  name: string; handle: string | null; intro: string; firstBeat?: boolean; busy: boolean; onSave: () => void; onClose: () => void;
}) {
  return (
    <GlassObject size="small" title={`Make ${name} public?`} onClose={onClose}>
      <p className="bgo-text">{intro} on <b>{handle ? profileAddress(handle) : "your public profile"}</b>.{firstBeat && " It's your first public beat, so this also opens your public profile."}</p>
      <div className="bgo-pair"><Button size={48} autoFocus onClick={onClose}>Cancel</Button><Button variant="confirm" size={48} disabled={busy} onClick={onSave}>Save</Button></div>
    </GlassObject>
  );
}
