import { PointerMenu, type MenuItem } from "../../../design-system/components";
// Ola 4 · W2: the owner's folders in the Gallery (DISENO-OLA4 §3 «Carpetas en la galería», with the owner's decisions of §8).
//  - The piles come first in the grid, only without a search or a tag; the grid after them shows the beats outside every
//    folder (the query's `loose`, catalogQueryIdentity.withFolderScope).
//  - An open folder is the same Gallery with its beats (`folder=`), under its head.
//  - «Add to folder» (dock, card menus) opens the picker; inside a folder a card can be taken out of it.
// Without the server's folders capability (`api` null) there is none of it and nothing is asked.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { PileCard } from "../../../design-system/components";
import { pickCovers } from "../../../design-system/pileCovers";

/** The pile's covers (3 of the candidates, at random for this page load); the first one is on top. */
const pileOfFolder = (folder: CatalogFolder) => pickCovers(folder.covers, folder.folderId, (cover) => cover.beatId);
import { ObjectLayer } from "../../../components/ObjectLayer";
import { appConfirm } from "../../../lib/dialog";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { getProceduralBeatBackgroundDataUrl } from "../../../lib/proceduralBeatBackground";
import type { Beat } from "../../../types";
import type { CatalogFileRef } from "./catalogApi";
import { CatalogApiError } from "./catalogHttp";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { CatalogFolderHeader, beatsOf, folderNote } from "./CatalogFolderHeader";
import { FOLDER_BATCH_MAX, type CatalogFolder, type CatalogFoldersApi, type FolderVisibility } from "./catalogFoldersApi";
import { FolderPickerObject, FolderPublicObject } from "./folderPicker";

const COVERS_AT_ONCE = 4;
const REFRESH_DELAY_MS = 400;
const codeOf = (error: unknown) => (error instanceof CatalogApiError ? error.code : null);
type CoverRef = CatalogFolder["covers"][number];
const coverKey = (ref: CatalogFileRef) => `${ref.fileId}:${ref.revision}`;

/** The covers of the folders that are on screen: each one is decrypted once by the catalog's media client, a few at a time. */
function useFolderCovers(loadArtwork: (ref: CatalogFileRef, beatId: string) => Promise<string>) {
  const [known, setKnown] = useState<ReadonlyMap<string, string>>(() => new Map());
  const load = useRef(loadArtwork); load.current = loadArtwork;
  const work = useRef({ asked: new Set<string>(), queue: [] as CoverRef[], running: 0 });
  const want = useCallback((covers: readonly CoverRef[]) => {
    const state = work.current;
    for (const cover of covers) {
      if (!cover.artwork || state.asked.has(coverKey(cover.artwork))) continue;
      state.asked.add(coverKey(cover.artwork)); state.queue.push(cover);
    }
    const pump = () => {
      while (state.running < COVERS_AT_ONCE && state.queue.length) {
        const { artwork, beatId } = state.queue.shift()!;
        const key = coverKey(artwork!);
        state.running++;
        // A cover that fails is asked again the next time its folder is drawn.
        load.current(artwork!, beatId).then((url) => setKnown((previous) => new Map(previous).set(key, url)), () => { state.asked.delete(key); })
          .finally(() => { state.running--; pump(); });
      }
    };
    pump();
  }, []);
  const urlOf = useCallback((cover: CoverRef | undefined) => (cover ? (cover.artwork && known.get(coverKey(cover.artwork))) || getProceduralBeatBackgroundDataUrl(cover.beatId) : null), [known]);
  return { want, urlOf };
}

/** A folder in the grid: the beat card with a pile of its first covers (its first beat on top). */
function FolderCard({ folder, showVisibility, want, urlOf, onOpen, onMenu }: {
  onMenu: (x: number, y: number) => void; folder: CatalogFolder; showVisibility: boolean; want: (covers: readonly CoverRef[]) => void; urlOf: (cover: CoverRef | undefined) => string | null; onOpen: () => void }) {
  const pile = useMemo(() => pileOfFolder(folder), [folder]);
  useEffect(() => { want(pile); }, [pile, want]);
  return <PileCard title={folder.name} tone={showVisibility && folder.visibility === "PUBLIC" ? "public" : undefined} covers={[...pile].reverse().map(urlOf)} note={showVisibility ? folderNote(folder) : beatsOf(folder.beatCount)} onOpen={onOpen} onContext={onMenu} />;
}

/** `ids`: every beat being added (`beats` are the ones this page can show); `create`: it opens on «New folder». */
type Picking = { beats: readonly Beat[]; ids: readonly string[]; count: number; bulk: boolean; insideId: string | null; create?: boolean };

export function useGalleryFolders({ api, folderId, changing, open, filtering, selection, profile, visibility = false, revision, notify, refreshLibrary, loadArtwork, folderOfBeat, onInvite, requireProfile }: {
  api: CatalogFoldersApi | null; /** The open folder (the one whose beats are on show). */ folderId: string | null; /** Another query is already loading: the open folder is being left. */ changing: boolean; open: (folderId: string | null) => void;
  /** A search or a tag is on: the piles step aside. */ filtering: boolean;
  selection: { count: number; beats: readonly Beat[]; finish: () => void };
  /** The owner's @, where the server has profiles: without it a folder cannot be made public from here. */
  profile: { handle: string | null; refresh: () => Promise<unknown> };
  /** Ola 8: nothing is public without a profile; true when it opened «Create profile» instead. */
  requireProfile?: () => boolean;
  visibility?: boolean;
  /** The library's revision: a change in the library may be a change in a folder. */ revision: string | null;
  notify: (notice: Notice) => void; /** The beats in the grid changed (a beat entered or left a folder, or changed visibility). */ refreshLibrary: () => void;
  loadArtwork: (ref: CatalogFileRef, beatId: string) => Promise<string>; folderOfBeat: (beatId: string) => Promise<string | null>;
  /** Ola 6, where the server has Cowork: «Invite to collaborate» in the folder's menu (with its first cover). */
  onInvite?: (folder: CatalogFolder, cover: string | null) => void;
}) {
  const [folders, setFolders] = useState<CatalogFolder[] | null>(null);
  const [tried, setTried] = useState(false);
  const [picking, setPicking] = useState<Picking | null>(null);
  const [confirming, setConfirming] = useState<CatalogFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef({ selection, notify, refreshLibrary, open, folderOfBeat, profile, folderId, requireProfile });
  current.current = { selection, notify, refreshLibrary, open, folderOfBeat, profile, folderId, requireProfile };
  const covers = useFolderCovers(loadArtwork);

  const [context, setContext] = useState<{ id: string; x: number; y: number } | null>(null);
  const [edit, setEdit] = useState<{ id: string; revision: number } | null>(null);
  const latest = useRef(0);
  const known = useRef(false);
  const refresh = useCallback(() => {
    if (!api) return;
    const ticket = ++latest.current;
    // A failed read keeps what was known; the next refresh tries again.
    api.list().then(({ items }) => { if (ticket === latest.current) { known.current = true; setFolders(items); } }, () => {}).finally(() => setTried(true));
  }, [api]);
  useEffect(() => {
    if (!api) return;
    const timer = window.setTimeout(refresh, known.current ? REFRESH_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
  }, [api, refresh, revision]);
  useEffect(() => {
    if (!api) return;
    window.addEventListener("focus", refresh);
    return () => { latest.current++; window.removeEventListener("focus", refresh); };
  }, [api, refresh]);

  // The picker shows each folder's first cover.
  const { want } = covers;
  useEffect(() => { if (picking && folders) want(folders.flatMap((item) => pileOfFolder(item).slice(0, 1))); }, [picking, folders, want]);

  const folder = folderId ? folders?.find((item) => item.folderId === folderId) ?? null : null;
  // The open folder is not there any more (deleted in another window): back to the Gallery.
  const gone = Boolean(api && folderId && folders && !folder && !changing);
  useEffect(() => { if (gone) { current.current.open(null); current.current.notify(errorNotice("This folder no longer exists.")); } }, [gone]);

  /** One command; a refusal is said and the folders are read again. */
  const run = useCallback(async (command: (api: CatalogFoldersApi, key: string) => Promise<unknown>, done: () => void, refusal: (code: string | null, error: unknown) => string) => {
    if (!api) return;
    setBusy(true);
    try {
      await command(api, defaultIdempotencyKey());
      done();
    } catch (error) {
      const code = codeOf(error);
      current.current.notify(errorNotice(code === "VERSION_CONFLICT" ? "This folder changed. Try again." : code === "NOT_FOUND" ? "That folder or beat no longer exists." : refusal(code, error)));
    } finally {
      setBusy(false);
      refresh();
    }
  }, [api, refresh]);

  const pick = useCallback((beats: readonly Beat[], count: number, bulk: boolean) => {
    if (beats.length !== count || count > FOLDER_BATCH_MAX) { current.current.notify(errorNotice("Select the beats one by one to add them to a folder.")); return; }
    const inside = current.current.folderId;
    setPicking({ beats, ids: beats.map((beat) => beat.id), count, bulk, insideId: inside });
    // One beat among the results of a search may be in a folder already: the picker marks it.
    if (!inside && count === 1) void current.current.folderOfBeat(beats[0].id).then((insideId) => setPicking((now) => (now && now.beats === beats ? { ...now, insideId } : now)), () => {});
  }, []);
  const handlers = useMemo(() => api && {
    onAddToFolder: (beat: Beat) => pick([beat], 1, false),
    onBulkAddToFolder: () => pick(current.current.selection.beats, current.current.selection.count, true),
    /** Only inside a folder: the beat goes back to the Gallery (and to private, if the folder was public). */
    onRemoveFromFolder: (beat: Beat) => {
      const from = current.current.folderId;
      if (from) void run((a, idempotencyKey) => a.removeItems(from, [beat.id], { idempotencyKey }), () => { current.current.refreshLibrary(); current.current.notify(successNotice("Removed from the folder")); }, () => "Couldn't remove the beat. Try again.");
    },
  }, [api, pick, run]);

  const placed = (name: string) => {
    const was = picking;
    setPicking(null);
    current.current.refreshLibrary();
    current.current.notify(successNotice(`Added to ${name}`));
    if (was?.bulk) current.current.selection.finish();
  };
  const addRefusal = (code: string | null, error: unknown) =>
    code === "FOLDER_NAME_TAKEN" ? "You already have a folder with that name."
    : code === "FOLDER_LIMIT" ? `A library holds up to ${Number((error as CatalogApiError).detail.max)} folders.`
    : "Couldn't add to the folder. Try again.";
  const ids = () => [...picking!.ids];

  const setVisibility = (target: CatalogFolder, visibility: FolderVisibility) => {
    // Private is the safe direction: it happens at once. Public asks first.
    if (visibility === "PUBLIC") { if (!current.current.requireProfile?.()) setConfirming(target); return; }
    void run((a, idempotencyKey) => a.update(target.folderId, { visibility }, { idempotencyKey, expectedVersion: target.version }),
      () => { current.current.refreshLibrary(); current.current.notify(successNotice(`${target.name} is private`)); }, () => "Couldn't make it private. Try again.");
  };
  const makePublic = (target: CatalogFolder) => run(
    (a, idempotencyKey) => a.update(target.folderId, { visibility: "PUBLIC" }, { idempotencyKey, expectedVersion: target.version }),
    () => {
    setConfirming(null); current.current.refreshLibrary();
    void current.current.profile.refresh();
    current.current.notify(successNotice(target.beatCount ? `${target.name} and its ${beatsOf(target.beatCount)} are public` : `${target.name} is public`));
  }, () => "Couldn't make it public. Try again.");
  const copyLink = (target: CatalogFolder, handle: string) => {
    void navigator.clipboard.writeText(`${window.location.origin}/${handle}/f/${target.folderId}`).then(
      () => current.current.notify(successNotice("Link copied")), () => current.current.notify(errorNotice("Couldn't copy the link.")));
  };
  const remove = async (target: CatalogFolder) => {
    if (!await appConfirm({ title: `Delete ${target.name}?`, message: "Its beats stay in your Gallery.", confirmLabel: "Delete folder", danger: true })) return;
    await run((a, idempotencyKey) => a.remove(target.folderId, { idempotencyKey, expectedVersion: target.version }),
      () => { current.current.open(null); current.current.notify(successNotice("Folder deleted")); }, () => "Couldn't delete the folder. Try again.");
  };

  const { handle } = profile;
  const menuFor = (target: CatalogFolder): MenuItem[] => [
    { id: "rename", label: "Rename", icon: "edit" },
    ...(onInvite ? [{ id: "invite", label: "Invite to collaborate", icon: "user" as const }] : []),
    ...(visibility && (handle || target.visibility === "PUBLIC") ? [target.visibility === "PUBLIC"
      ? { id: "visibility", label: "Make private", icon: "lock" as const } : { id: "visibility", label: "Make public", icon: "globe" as const }] : []),
    ...(visibility && target.visibility === "PUBLIC" && handle ? [{ id: "copy", label: "Copy link", icon: "link" as const }] : []),
    { id: "delete", label: "Delete folder", icon: "trash", danger: true },
  ];
  const pickMenu = (target: CatalogFolder, id: string) => {
    if (id === "rename") {
      setEdit(old => ({ id: target.folderId, revision: (old?.revision ?? 0) + 1 }));
      if (folderId !== target.folderId) open(target.folderId);
    } else if (id === "visibility") setVisibility(target, target.visibility === "PUBLIC" ? "PRIVATE" : "PUBLIC");
    else if (id === "copy" && handle) copyLink(target, handle);
    else if (id === "invite") onInvite?.(target, covers.urlOf(pileOfFolder(target)[0]));
    else if (id === "delete") void remove(target);
  };
  const menuFolder = context && folders?.find(item => item.folderId === context.id);
  const head: ReactNode = api && folder && (
    <CatalogFolderHeader key={folder.folderId + (edit?.revision ?? 0)} folder={folder} editing={edit?.id === folder.folderId} menu={menuFor(folder)} onMenu={id => pickMenu(folder, id)} showVisibility={visibility} pending={confirming?.folderId === folder.folderId ? "PUBLIC" : null}
      // Saved: it stops asking for the name (a new name draws the title again, and it would open once more).
      onRename={(name) => { setEdit(null); void run((a, idempotencyKey) => a.update(folder.folderId, { name }, { idempotencyKey, expectedVersion: folder.version }), () => {}, (code) => (code === "FOLDER_NAME_TAKEN" ? "You already have a folder with that name." : "Couldn't rename the folder.")); }}
      // A folder that is public already can always go back to private.
      onVisibility={visibility && (handle || folder.visibility === "PUBLIC") ? (visibility) => setVisibility(folder, visibility) : undefined}
      onCopyLink={visibility && folder.visibility === "PUBLIC" && handle ? () => copyLink(folder, handle) : undefined} />
  );
  const piles = api && folders && !folderId && !filtering ? folders : [];
  const layer: ReactNode = api && (picking ? (
    <ObjectLayer kind="share" onClose={() => setPicking(null)}>
      <FolderPickerObject showVisibility={visibility} create={picking.create} beats={picking.beats} count={picking.count} folders={folders ?? []} insideId={picking.insideId} busy={busy} coverOf={(item) => covers.urlOf(pileOfFolder(item)[0])}
        onAdd={(target) => { void run((a, idempotencyKey) => a.addItems(target.folderId, ids(), { idempotencyKey }), () => placed(target.name), addRefusal); }}
        onCreate={(name) => { void run((a, idempotencyKey) => a.create({ name, beatIds: ids(), idempotencyKey }), () => placed(name), addRefusal); }}
        onClose={() => setPicking(null)} />
    </ObjectLayer>
  ) : visibility && confirming && handle ? (
    <ObjectLayer kind="share" onClose={() => setConfirming(null)}>
      <FolderPublicObject folder={confirming} handle={handle} busy={busy} onSave={() => { void makePublic(confirming); }} onClose={() => setConfirming(null)} />
    </ObjectLayer>
  ) : null);

  const tooMany = (beatIds: readonly string[]) => {
    if (beatIds.length > FOLDER_BATCH_MAX) current.current.notify(errorNotice("Select the beats one by one to add them to a folder."));
    return beatIds.length > FOLDER_BATCH_MAX;
  };
  /** Computer: beats dropped on one another make a folder, which opens with its name ready to type (Escape or leaving it keeps «New folder»). */
  const createOpen = (beatIds: readonly string[], fromSelection: boolean) => {
    if (tooMany(beatIds)) return;
    const taken = new Set(folders?.map((item) => item.name.toLowerCase()));
    let name = "New folder";
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New folder ${n}`;
    let made: CatalogFolder;
    void run(async (a, idempotencyKey) => { made = (await a.create({ name, beatIds: [...beatIds], idempotencyKey })).folder; }, () => {
      latest.current++; // a list asked for before it was made does not have it, and would close it
      // Drawn before it opens: the open folder is read from the library's store, which may draw first and take it for a deleted one.
      flushSync(() => {
        setFolders((now) => [made, ...(now ?? [])]);
        setEdit((old) => ({ id: made.folderId, revision: (old?.revision ?? 0) + 1 }));
      });
      current.current.refreshLibrary();
      current.current.open(made.folderId);
      if (fromSelection) current.current.selection.finish();
    }, addRefusal);
  };
  /** A beat (or the selection) held and dropped on a folder pile (useBeatDrag): straight into it, as the picker's «Add» does. */
  const dropInto = (target: CatalogFolder, beatIds: readonly string[], fromSelection: boolean) => {
    if (tooMany(beatIds)) return;
    void run((a, idempotencyKey) => a.addItems(target.folderId, [...beatIds], { idempotencyKey }), () => {
      current.current.refreshLibrary();
      current.current.notify(successNotice(`Added to ${target.name}`));
      if (fromSelection) current.current.selection.finish();
    }, addRefusal);
  };
  // Every folder of mine takes a beat, wherever it is drawn (a pile, a chip of the phone's tray), except the open one: its beats are in it.
  const droppable = api && folders ? folders.filter((item) => item.folderId !== folderId) : [];
  return {
    /** A folder is open: the Gallery shows its beats under `head`. */
    inFolder: Boolean(api && folderId),
    /** One of my folder piles on screen, by its id (a drop place); null for anything else. */
    dropTarget: (id: string) => (api && droppable.some((item) => item.folderId === id) ? id : null),
    drop: (id: string, beatIds: readonly string[], fromSelection: boolean) => { const target = folders?.find((item) => item.folderId === id); if (target) dropInto(target, beatIds, fromSelection); },
    /** Phone: the folders a carried beat can go into (the drag tray draws them: the piles only live at the top of the Gallery). */
    list: droppable,
    /** Phone: beats dropped on one another, or on «New folder»: the picker, open on the new folder's name. */
    createWith: (beatIds: readonly string[], fromSelection: boolean) => {
      if (tooMany(beatIds)) return;
      setPicking({ beats: [], ids: beatIds, count: beatIds.length, bulk: fromSelection, insideId: null, create: true });
    },
    createOpen,
    /** The first read came back (or failed): the piles it will draw are known. */
    settled: !api || folders !== null || tried,
    head,
    /** The piles, first in the grid: they keep their place while the grid scrolls. */
    leadCards: piles.map((item) => ({ id: item.folderId, kind: "folder" as const, node: <FolderCard folder={item} showVisibility={visibility} want={covers.want} urlOf={covers.urlOf} onOpen={() => { setEdit(null); open(item.folderId); }} onMenu={(x, y) => setContext({ id: item.folderId, x, y })} /> })),
    handlers,
    layer: <>{layer}{context && menuFolder && <PointerMenu point={context} items={menuFor(menuFolder)} label="Folder options"
      onClose={() => setContext(null)} onPick={id => pickMenu(menuFolder, id)} />}</>,
  };
}
