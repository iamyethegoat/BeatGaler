// Ola 6 · folders friends share with me (owner's decisions, 19-dic-2026: only folders are shared; a shared folder sits next to mine,
// marked with its owner's face, and opens to its beats). Same pile card and head as my folders (useGalleryFolders), without anything
// that is the owner's: no rename, visibility, invite or delete; its menu is Open and Leave.
//  - The piles come after mine, only in the plain Gallery (no search, tag, «Shared» tag or open folder): there the shared beats never
//    show loose (the query's `loose` is only mine).
//  - An open shared folder is the same Gallery with that grant's beats (`shared=only&grant=`), under its head.
//  - Covers are read through the folder's grant (catalogSharedItems), never through my library.
// Without Cowork (`api` null) there is none of it and nothing is asked.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, MenuButton, PileCard, PointerMenu, type MenuItem } from "../../../design-system/components";
import { pickCovers } from "../../../design-system/pileCovers";

/** 3 of the candidates, at random for this page load; the first one is on top. */
const pileOfShared = (folder: SharedFolder) => pickCovers(folder.covers, folder.grantId, (cover) => cover.beatId, COVERS);
import { appConfirm } from "../../../lib/dialog";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { getProceduralBeatBackgroundDataUrl } from "../../../lib/proceduralBeatBackground";
import { OwnerFace } from "../../social/ownerAvatar";
import { beatsOf } from "./CatalogFolderHeader";
import { isCatalogApiError } from "./catalogApi";
import type { CatalogCoworkApi, SharedFolder } from "./catalogCoworkApi";
import type { SharedItems } from "./catalogSharedItems";
import "./folders.css";

const COVERS = 3;
const MENU: MenuItem[] = [{ id: "open", label: "Open", icon: "folder" }, { id: "leave", label: "Leave", icon: "out", danger: true }];
type Cover = SharedFolder["covers"][number];

/** «@maya · 9 beats» with the owner's face. */
const ownerNote = (folder: SharedFolder) => <><OwnerFace className="bg-card-owner" owner={folder.owner} />{`@${folder.owner.handle} · ${beatsOf(folder.beatCount)}`}</>;

function SharedFolderCard({ folder, urlOf, want, onOpen, onMenu }: { folder: SharedFolder; urlOf: (folder: SharedFolder, cover: Cover | undefined) => string | null;
  want: (folder: SharedFolder) => void; onOpen: () => void; onMenu: (x: number, y: number) => void }) {
  useEffect(() => { want(folder); }, [folder, want]);
  return <div data-shared-folder={folder.grantId}><PileCard title={folder.name} covers={[...pileOfShared(folder)].reverse().map((cover) => urlOf(folder, cover))} note={ownerNote(folder)} onOpen={onOpen} onContext={onMenu} /></div>;
}

function SharedFolderHeader({ folder, onPick }: { folder: SharedFolder; onPick: (id: string) => void }) {
  return (
    <div className="bgf-head-host">
      <div className="bgf-head" data-shared-folder-head={folder.grantId}>
        <div>
          <h1><span className="bgf-name">{folder.name}</span></h1>
          <p>{ownerNote(folder)}</p>
        </div>
        <MenuButton label="Folder options" align="right" onPick={onPick} items={MENU.filter((item) => item.id !== "open")}>
          {(open, toggle) => <Button float icon="more" label="More options" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
        </MenuButton>
      </div>
    </div>
  );
}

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
  const [folders, setFolders] = useState<SharedFolder[] | null>(null);
  const [tried, setTried] = useState(false);
  const [menu, setMenu] = useState<{ grantId: string; x: number; y: number } | null>(null);
  const [covers, setCovers] = useState<ReadonlyMap<string, string>>(() => new Map());
  const asked = useRef(new Set<string>());
  const latest = useRef(0);
  const current = useRef({ open, notify, onLeft, grant });
  current.current = { open, notify, onLeft, grant };

  const refresh = useCallback(() => {
    if (!api || !sharedItems) return;
    const ticket = ++latest.current;
    // A failed read keeps what was known; the next refresh tries again.
    api.sharedFolders().then(({ items }) => { if (ticket === latest.current) setFolders(items); }, () => {}).finally(() => setTried(true));
  }, [api, sharedItems]);
  useEffect(() => { refresh(); }, [refresh, revision]);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener("focus", refresh);
    return () => { latest.current++; window.removeEventListener("focus", refresh); };
  }, [enabled, refresh]);

  // Covers through each folder's grant, once each (a failed one is asked again the next time its card is drawn).
  const keyOf = (folder: SharedFolder, cover: Cover) => `${folder.ownerId}|${cover.artwork!.fileId}|${cover.artwork!.revision}`;
  const want = useCallback((folder: SharedFolder) => {
    if (!sharedItems) return;
    for (const cover of pileOfShared(folder)) {
      if (!cover.artwork) continue;
      const key = keyOf(folder, cover);
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      sharedItems.loadFolderCover(folder, cover.beatId, cover.artwork).then((url) => setCovers((was) => new Map(was).set(key, url)), () => { asked.current.delete(key); });
    }
  }, [sharedItems]);
  const urlOf = useCallback((folder: SharedFolder, cover: Cover | undefined) => (cover ? (cover.artwork && covers.get(keyOf(folder, cover))) || getProceduralBeatBackgroundDataUrl(cover.beatId) : null), [covers]);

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
  }, [api, rejectOffline, refresh]);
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
    settled: folders !== null || tried,
    /** A shared folder is open: the Gallery shows its beats under `head`. */
    inFolder: Boolean(grant),
    head: folder ? <SharedFolderHeader folder={folder} onPick={(id) => pick(folder, id)} /> : null as ReactNode,
    /** After my folders, first in the grid. */
    leadCards: piles.map((item) => ({ id: `shared-folder:${item.grantId}`, kind: "folder" as const,
      node: <SharedFolderCard folder={item} urlOf={urlOf} want={want} onOpen={() => open(item.grantId)} onMenu={(x, y) => setMenu({ grantId: item.grantId, x, y })} /> })),
    layer: menu && menuFolder ? <PointerMenu point={menu} items={MENU} label="Folder options" onClose={() => setMenu(null)} onPick={(id) => pick(menuFolder, id)} /> : null,
    refresh,
    /** Whether a grant is one of the folders shared with me (as last read). */
    has: (grantId: string) => Boolean(folders?.some((item) => item.grantId === grantId)),
  };
}
