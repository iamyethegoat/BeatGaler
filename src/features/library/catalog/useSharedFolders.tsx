// Ola 6 · folders friends share with me (owner's decisions, 19-dic-2026: only folders are shared; a shared folder sits next to mine,
// marked with its owner's face, and opens to its beats). Same pile card and head as my folders (useGalleryFolders), without anything
// that is the owner's: no rename, visibility, invite or delete; its menu is Open and Leave.
//  - The piles come after mine, only in the plain Gallery (no search, tag, «Shared» tag or open folder): there the shared beats never
//    show loose (the query's `loose` is only mine).
//  - An open shared folder is the same Gallery with that grant's beats (`shared=only&grant=`), under its head.
//  - Covers are read through the folder's grant (catalogSharedItems), never through my library.
// Without Cowork (`api` null) there is none of it and nothing is asked.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PointerMenu, type MenuItem } from "../../../design-system/components";
import { appConfirm } from "../../../lib/dialog";
import { beatsOf } from "../../../lib/words";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { useLiveRead } from "../../../lib/useLiveRead";
import { OwnerFace } from "../../social/ownerAvatar";
import { FolderHead } from "./CatalogFolderHeader";
import { isCatalogApiError } from "./catalogApi";
import type { CatalogCoworkApi, SharedFolder } from "./catalogCoworkApi";
import type { SharedItems } from "./catalogSharedItems";
import { FolderCard, useFolderCovers } from "./folderPiles";

const MENU: MenuItem[] = [{ id: "open", label: "Open", icon: "folder" }, { id: "leave", label: "Leave", icon: "out", danger: true }];

/** «@maya · 9 beats» with the owner's face. */
const ownerNote = (folder: SharedFolder) => <><OwnerFace className="bg-card-owner" owner={folder.owner} />{`@${folder.owner.handle} · ${beatsOf(folder.beatCount)}`}</>;

export function useSharedFolders({ api, sharedItems, piles: withPiles, grant, changing, myFolderOpen, filtering, revision, open, notify, rejectOffline, onLeft }: {
  api: CatalogCoworkApi | null; sharedItems: SharedItems | null;
  /** The server has folders (the plain Gallery is `loose`): the shared folders sit next to mine. Without, they only open from the Inbox. */ piles: boolean;
  /** The shared folder open now (the one whose beats are on show). */ grant: string | null; /** Another query is already loading: the open folder is being left. */ changing: boolean; /** One of mine is open: the piles step aside. */ myFolderOpen: boolean;
  /** A search, a tag or the «Shared» tag is on: the piles step aside. */ filtering: boolean;
  /** My library's revision: read again when it moves (a friend's change does not move it; focus and `refresh` cover that). */ revision: string | null;
  open: (grant: string | null) => void; notify: (notice: Notice) => void; rejectOffline: (action: string) => boolean;
  /** A grant was left: its beats leave the Gallery, the Playbar and the queue. */ onLeft: (grantId: string) => void;
}) {
  const enabled = Boolean(api && sharedItems);
  const read = useMemo(() => (api && sharedItems ? async () => (await api.sharedFolders()).items : null), [api, sharedItems]);
  const { value: folders, setValue: setFolders, settled, refresh } = useLiveRead(read, { revision });
  const [menu, setMenu] = useState<{ grantId: string; x: number; y: number } | null>(null);
  const covers = useFolderCovers<SharedFolder>((folder) => folder.grantId, (folder, artwork, beatId) => sharedItems!.loadFolderCover(folder, beatId, artwork));
  const current = useRef({ open, notify, onLeft, grant });
  current.current = { open, notify, onLeft, grant };

  const folder = grant ? folders?.find((item) => item.grantId === grant) ?? null : null;
  // The open shared folder is not shared with me any more (left elsewhere, revoked, the friendship ended): back to the Gallery.
  const gone = Boolean(enabled && grant && folders && !folder && !changing);
  useEffect(() => { if (gone) { current.current.open(null); current.current.notify(errorNotice("This folder is no longer shared with you.")); } }, [gone]);

  const leave = useCallback(async (target: SharedFolder) => {
    if (!api || rejectOffline("Leaving")) return;
    const ok = await appConfirm({ title: `Leave ${target.name}?`, danger: true, confirmLabel: "Leave", cancelLabel: "Cancel",
      message: `You'll stop seeing the beats of this folder. @${target.owner.handle} can invite you again.` });
    if (!ok) return;
    try {
      await api.leave({ grantId: target.grantId, version: target.grantVersion, era: target.era, epoch: target.epoch }, defaultIdempotencyKey());
      current.current.notify(successNotice(`You left ${target.name}.`));
    } catch (error) {
      // Already closed (the owner revoked it, the friendship ended): the same 404; it leaves all the same.
      if (!(isCatalogApiError(error) && error.status === 404)) { current.current.notify(errorNotice(`Couldn't leave ${target.name}. Try again.`)); return; }
    }
    setFolders((was) => was?.filter((item) => item.grantId !== target.grantId) ?? was);
    if (current.current.grant === target.grantId) current.current.open(null);
    current.current.onLeft(target.grantId);
    refresh();
  }, [api, rejectOffline, refresh, setFolders]);
  const pick = useCallback((target: SharedFolder, id: string) => {
    if (id === "open") current.current.open(target.grantId);
    else if (id === "leave") void leave(target);
  }, [leave]);

  if (!enabled) return { enabled: false as const, settled: true, inFolder: false, head: null, leadCards: [], layer: null, refresh, has: () => false };
  const menuFolder = menu && folders?.find((item) => item.grantId === menu.grantId);
  const piles = withPiles && folders && !grant && !myFolderOpen && !filtering ? folders : [];
  return {
    enabled: true as const,
    /** The first read came back (or failed): the piles it will draw are known. */
    settled,
    /** A shared folder is open: the Gallery shows its beats under `head`. */
    inFolder: Boolean(grant),
    head: folder ? (
      <FolderHead mark={{ "data-shared-folder-head": folder.grantId }} title={<h1><span className="bgf-name">{folder.name}</span></h1>} note={ownerNote(folder)}
        menu={MENU.filter((item) => item.id !== "open")} onMenu={(id) => pick(folder, id)} />
    ) : null as ReactNode,
    /** After my folders, first in the grid. */
    leadCards: piles.map((item) => ({ id: `shared-folder:${item.grantId}`, kind: "folder" as const,
      node: (
        <div data-shared-folder={item.grantId}>
          <FolderCard folder={item} covers={covers} note={ownerNote(item)} onOpen={() => open(item.grantId)}
            onMenu={(x, y) => setMenu({ grantId: item.grantId, x, y })} />
        </div>
      ) })),
    layer: menu && menuFolder ? <PointerMenu point={menu} items={MENU} label="Folder options" onClose={() => setMenu(null)} onPick={(id) => pick(menuFolder, id)} /> : null,
    refresh,
    /** Whether a grant is one of the folders shared with me (as last read). */
    has: (grantId: string) => Boolean(folders?.some((item) => item.grantId === grantId)),
  };
}
