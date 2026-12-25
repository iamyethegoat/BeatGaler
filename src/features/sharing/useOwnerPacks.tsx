// The owner's Quick Packs in the Gallery (contract §4.3): the row above the grid (also while searching; not in a folder), the
// pack's page at /gallery?pack=<packId> (it survives a reload; Back returns to the Gallery) and «Add beats», the Gallery
// in Select with a single action in the dock. Without the server's sharing capability (`api` null) there is none of it.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { codeOf } from "../../lib/errorCode";
import type { CatalogApiError } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import type { CatalogBeatDto, CatalogFileRef } from "../library/catalog/catalogApi";
import { errorNotice, successNotice, type Notice } from "../../lib/notice";
import type { Beat } from "../../types";
import { PackAddDock, PackHeader, PackPage, packMenu, usePack } from "./PackPage";
import { PacksRow, packCoverIds } from "./PacksRow";
import { PointerMenu } from "../../design-system/components";
import type { Pack, PackSummary, SharesApi, Shares } from "./sharesApi";
import { useBeatCovers } from "./useBeatCovers";

const PARAM = "pack";
/** The row shows what fits in one line; more packs than this never fit on a page. */
const ROW_MAX = 12;
const packInUrl = () => new URLSearchParams(window.location.search).get(PARAM);

/** `?pack=<packId>` in the address: the page of that pack. */
export function usePackRoute() {
  const [packId, setPackId] = useState(packInUrl);
  const pushed = useRef(false);
  useEffect(() => {
    const update = () => setPackId(packInUrl());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  const write = (id: string | null, push: boolean) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set(PARAM, id); else url.searchParams.delete(PARAM);
    window.history[push ? "pushState" : "replaceState"](window.history.state, "", url);
    setPackId(id);
  };
  return {
    packId,
    open: (id: string) => { pushed.current = true; write(id, true); },
    // A page opened from here goes back in the history; one that came with the address (a reload) is replaced.
    close: () => { if (pushed.current) { pushed.current = false; window.history.back(); } else write(null, false); },
  };
}
type PackRoute = ReturnType<typeof usePackRoute>;

export function useOwnerPacks({ api, route, shares, refresh, copy, notify, planName, hidden, selection, playingId, play, getBeat, loadArtwork, account }: {
  api: SharesApi | null; route: PackRoute; shares: Shares | null; refresh: () => void; copy: (path: string) => void; notify: (notice: Notice) => void; planName: string | null;
  /** A folder (mine or a shared one) or the «Shared» view is open: the row steps aside. A search or a tag keeps it on top (owner's
   *  decision, 2026-12-19), so beats found can be dropped on a pack. */ hidden: boolean;
  selection: { selectMode: boolean; count: number; status: string; beats: readonly Beat[]; enter: () => void; finish: () => void };
  playingId: string | null; play: (beat: CatalogBeatDto) => void;
  getBeat: (beatId: string) => Promise<CatalogBeatDto>; loadArtwork: (ref: CatalogFileRef, beatId: string) => Promise<string>; account: ReactNode;
}) {
  const [adding, setAdding] = useState<Pack | null>(null);
  const [menu, setMenu] = useState<{ pack: PackSummary; x: number; y: number } | null>(null);
  const [editRequest, setEditRequest] = useState(0);
  const [busy, setBusy] = useState(false);
  // Done (the dock's, the header's or Escape) ends «Add beats»: back to the pack's page.
  useEffect(() => { if (adding && !selection.selectMode) setAdding(null); }, [adding, selection.selectMode]);
  const view = usePack(api, adding ? null : route.packId, { notify, onChanged: refresh, onGone: (notice) => { route.close(); notify(notice); } });
  const onPage = Boolean(api && route.packId && !adding);

  const now = Date.now();
  const rowPacks = api && shares && !hidden && !adding && !onPage
    // D5: an expired pack is gone, also between two reads of the shares.
    ? shares.packs.filter((pack) => !pack.expiresAt || Date.parse(pack.expiresAt) > now).slice(0, ROW_MAX) : [];
  const ids = [...rowPacks.flatMap(packCoverIds), ...(onPage && view.pack ? view.pack.beats.map((beat) => beat.beatId) : [])];
  const key = ids.join("\n");
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);
  // The references the server sent with the packs and the page: those covers need no read of their beat.
  const refs = useMemo(() => {
    const out = new Map<string, CatalogFileRef | null>();
    for (const pack of rowPacks) for (const cover of pack.covers ?? []) out.set(cover.beatId, cover.artwork);
    if (onPage && view.pack) for (const beat of view.pack.beats) if (beat.artwork !== undefined) out.set(beat.beatId, beat.artwork);
    return out;
  }, [rowPacks, onPage, view.pack]);
  const covers = useBeatCovers(wanted, { getBeat, loadArtwork, refs });

  const playBeat = (beatId: string) => {
    const known = covers.dtoOf(beatId);
    if (known) { play(known); return; }
    getBeat(beatId).then(play, () => notify(errorNotice("Couldn't play the beat")));
  };
  /** The beats go in at the end of the pack, with its version; a refusal is said. `finish` ends the selection they came from. */
  const addBeats = async (pack: Pick<PackSummary, "packId" | "title" | "version">, ids: readonly string[], finish: boolean) => {
    setBusy(true);
    try {
      await api!.addPackBeats(pack.packId, [...ids], { idempotencyKey: defaultIdempotencyKey(), expectedVersion: pack.version });
      refresh(); notify(successNotice(`Added to ${pack.title}`)); if (finish) selection.finish();
    } catch (error) {
      const code = codeOf(error);
      if (code === "PACK_BEATS_LIMIT") notify(errorNotice(`${planName ?? "Your plan"} includes ${Number((error as CatalogApiError).detail.max)} beats in a Quick Pack.`));
      else if (code === "VERSION_CONFLICT") { notify(errorNotice("This Quick Pack changed. Try again.")); refresh(); if (finish) selection.finish(); }
      else if (code === "COPY_NOT_SHAREABLE") notify(errorNotice("A saved copy of someone else's beat can't go in a Quick Pack."));
      else notify(errorNotice("Couldn't add the beats. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const addTo = async (pack: Pack) => {
    const ids = selection.beats.map((beat) => beat.id);
    // A pack takes the beats themselves; more selected than this page holds (Select All) cannot be listed here.
    if (ids.length !== selection.count) { notify(errorNotice("Select the beats one by one to add them.")); return; }
    await addBeats(pack, ids, true);
  };

  const open = (packId: string) => { setEditRequest(0); route.open(packId); };
  const pick = (pack: PackSummary, id: string) => {
    if (id === "edit") { if (route.packId !== pack.packId) route.open(pack.packId); setEditRequest(n => n + 1); }
    else if (id === "copy") copy(pack.path);
    else if (id === "link") void view.setLinkOn(pack.state !== "ON", pack);
    else if (id === "delete") void view.remove(pack);
  };
  return {
    onPage,
    /** One of the packs in the row, by its id (a drop place for a held beat); null for anything else. */
    dropTarget: (id: string) => (rowPacks.some((pack) => pack.packId === id) ? id : null),
    /** A held beat (or the selection) dropped on a pack of the row: at its end, as «Add beats» does. */
    drop: (id: string, beatIds: readonly string[], fromSelection: boolean) => {
      const pack = rowPacks.find((item) => item.packId === id);
      if (pack && !busy) void addBeats(pack, beatIds, fromSelection);
    },
    row: rowPacks.length > 0 && <><PacksRow packs={rowPacks} coverOf={covers.coverOf} onOpen={open} onMenu={(pack, x, y) => setMenu({ pack, x, y })} />
      {menu && <PointerMenu point={menu} items={packMenu(menu.pack.state === "ON")} label="Pack options" onClose={() => setMenu(null)} onPick={id => pick(menu.pack, id)} />}</>,
    header: onPage && <PackHeader onBack={() => { setEditRequest(0); route.close(); }} account={account} />,
    page: onPage && <PackPage view={view} editRequest={editRequest} onMenu={pick} coverOf={covers.coverOf} playingId={playingId} onPlay={playBeat} onCopy={copy}
      onAddBeats={(pack) => { setAdding(pack); selection.finish(); selection.enter(); }} />,
    dock: adding && <PackAddDock title={adding.title} count={selection.count} ready={!busy && selection.status === "active"} onAdd={() => { void addTo(adding); }} onDone={selection.finish} />,
  };
}
