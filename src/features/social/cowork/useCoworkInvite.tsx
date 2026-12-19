// Ola 6 · Cowork — the Gallery's side of «Invite to collaborate»: the card menu of my own beat and the menu of my own folder open the
// invite window. Never on a saved copy nor on what a friend shares with me. Without the server's cowork capability (`api` null) there is
// none of it.
import { useMemo, useState, type ReactNode } from "react";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { shortKey } from "../../../design-system/components";
import type { Notice } from "../../../lib/notice";
import type { Beat } from "../../../types";
import type { CatalogCoworkApi } from "../../library/catalog/catalogCoworkApi";
import type { CatalogFolder } from "../../library/catalog/catalogFoldersApi";
import { InviteToCollaborate, type InviteSubject } from "./InviteToCollaborate";

/** A gallery item shared with me carries its owner (Ola 6, mixed gallery): it is not mine to share. */
export const isSharedWithMe = (item: object) => Boolean((item as { owner?: unknown }).owner);

const beatsOf = (count: number) => `${count} ${count === 1 ? "beat" : "beats"}`;

export function useCoworkInvite({ api, notify }: { api: CatalogCoworkApi | null; notify: (notice: Notice) => void }): {
  /** Present with the capability: give it only to a card of my own beat (not a copy, not shared with me). */
  onInvite?: (beat: Beat) => void;
  onInviteFolder?: (folder: CatalogFolder, cover: string | null) => void;
  layer: ReactNode;
} {
  const [subject, setSubject] = useState<InviteSubject | null>(null);
  const handlers = useMemo(() => api ? {
    onInvite: (beat: Beat) => {
      if (beat.copy) return;
      setSubject({ kind: "BEAT", id: beat.id, name: beat.name, image: beat.image_preview_base64 || beat.image_base64 || null,
        note: [beat.bpm && `${beat.bpm} BPM`, shortKey(beat.key)].filter(Boolean).join(" · ") });
    },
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
