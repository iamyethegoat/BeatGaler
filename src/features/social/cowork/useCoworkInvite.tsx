// Ola 6 · Cowork — the Gallery's side of «Invite to collaborate»: the menu of my own folder opens the invite window. Only folders are
// shared (owner's decision, 19-dic-2026): a beat's menu has no invite. Without the server's cowork capability (`api` null) there is none
// of it.
import { useMemo, useState, type ReactNode } from "react";
import { ObjectLayer } from "../../../components/ObjectLayer";
import type { Notice } from "../../../lib/notice";
import type { CatalogCoworkApi } from "../../library/catalog/catalogCoworkApi";
import type { CatalogFolder } from "../../library/catalog/catalogFoldersApi";
import { InviteToCollaborate, type InviteSubject } from "./InviteToCollaborate";

const beatsOf = (count: number) => `${count} ${count === 1 ? "beat" : "beats"}`;

export function useCoworkInvite({ api, notify }: { api: CatalogCoworkApi | null; notify: (notice: Notice) => void }): {
  /** Present with the capability: the menu of my own folder. */
  onInviteFolder?: (folder: CatalogFolder, cover: string | null) => void;
  layer: ReactNode;
} {
  const [subject, setSubject] = useState<InviteSubject | null>(null);
  const handlers = useMemo(() => api ? {
    onInviteFolder: (folder: CatalogFolder, cover: string | null) =>
      setSubject({ kind: "FOLDER", id: folder.folderId, name: folder.name, image: cover, note: `Folder · ${beatsOf(folder.beatCount)}` }),
  } : {}, [api]);
  const close = () => setSubject(null);
  return {
    ...handlers,
    layer: api && subject && <ObjectLayer kind="share" onClose={close}>
      <InviteToCollaborate key={`${subject.kind}:${subject.id}`} api={api} subject={subject} notify={notify} onClose={close} />
    </ObjectLayer>,
  };
}
