// Ola 6 · what Edit adds (CatalogAppShell): on the owner's own beats, the conflict port (read the beat as it is now, with its version) and
// the version history (a row under the cover, its own window) when Galer Cloud announces it. On a shared beat (someone else's, edited
// through a grant) the conflict port and the save are createCoworkBeatEdit's (coworkBeatEdit.ts); here, only the same history row and
// window, through the grant (`shared`), «Restore this version» included (owner's decision, 2026-12-19: who edits also restores).
import { useMemo, type ReactNode } from "react";
import type { Beat } from "../../../types";
import type { EditConflictPort } from "../../../components/EditConflict";
import { later } from "../../../components/later";
import { successNotice, type Notice } from "../../../lib/notice";
import { socialApi } from "../../social/socialApi";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogHistoryApi } from "./catalogHistoryApi";
import { beatFromCatalogDetail } from "./catalogMutations";

export const BeatHistory = later(() => import("./BeatHistory").then((module) => module.BeatHistory));

/** A collaborator's public name: friends only (a grant needs a friendship), read once and kept while the gallery is open. */
function friendNames(): (userId: string) => Promise<string | null> {
  let all: Promise<Map<string, string>> | null = null;
  const read = async () => {
    const names = new Map<string, string>();
    let after: string | undefined;
    for (let pages = 0; pages < 5; pages++) {
      const page = await socialApi().friends(after);
      for (const { user } of page.items) if (user) names.set(user.userId, user.displayName || user.handle.replace(/^@/, ""));
      if (!page.next) break;
      after = page.next;
    }
    return names;
  };
  return async (userId) => {
    all ??= read().catch((error) => { all = null; throw error; });
    return (await all).get(userId) ?? null;
  };
}

export function useOwnerBeatEdit({ services, accountId, viewerName = null, editing, shared = null, pauseGallery, refresh, notify, close }: {
  services: CatalogServices; accountId: string;
  /** My @ (my own face on my rows of the history); null while unknown. */ viewerName?: string | null;
  /** Whether an Edit is open on one beat (never a saved copy). */
  editing: boolean;
  /** The open Edit is a shared beat: its history through the grant (restore included). */
  shared?: Pick<CatalogHistoryApi, "list" | "get" | "fileAccess" | "restore"> | null;
  pauseGallery?: () => void; refresh: () => void; notify: (notice: Notice) => void; close: () => void;
}): { conflict?: EditConflictPort; renderHistory?: (edit: { beat: Beat; dirty: boolean }) => ReactNode } {
  const { mutations, media, history, cowork } = services;
  const conflict = useMemo<EditConflictPort>(() => ({
    historyKept: Boolean(history),
    async readCurrent(shown) {
      const detail = await mutations.getBeat(shown.id);
      const artwork = detail.artwork ? await media.loadArtwork(detail.artwork, detail.id).catch(() => null) : null;
      return { beat: beatFromCatalogDetail(detail, artwork, !artwork), version: detail.version, savedBy: null };
    },
  }), [mutations, media, history]);
  const nameOf = useMemo(() => (cowork ? friendNames() : undefined), [cowork]);
  const onRestored = useMemo(() => () => { refresh(); close(); notify(successNotice("Restored. The version it replaced is in the history.")); }, [refresh, close, notify]);
  const renderHistory = useMemo(() => history ? ({ beat, dirty }: { beat: Beat; dirty: boolean }) => (
    <BeatHistory key={beat.id} beat={beat} dirty={dirty} api={history} media={media} viewerId={accountId} viewerName={viewerName} nameOf={nameOf} pauseGallery={pauseGallery}
      onRestored={onRestored} />
  ) : undefined, [history, media, accountId, viewerName, nameOf, pauseGallery, onRestored]);
  const renderShared = useMemo(() => history && shared ? ({ beat, dirty }: { beat: Beat; dirty: boolean }) => (
    <BeatHistory key={beat.id} beat={beat} dirty={dirty} shared api={shared} media={media} viewerId={accountId} viewerName={viewerName} nameOf={nameOf} pauseGallery={pauseGallery}
      onRestored={onRestored} />
  ) : undefined, [history, shared, media, accountId, viewerName, nameOf, pauseGallery, onRestored]);
  if (!editing) return {};
  return shared ? { renderHistory: renderShared } : { conflict, renderHistory };
}
