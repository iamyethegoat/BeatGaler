// Ola 6 · what Edit adds on the owner's own beats (CatalogAppShell): the conflict port (read the beat as it is now, with its version) and
// the version history (a row under the cover, its own window) when Galer Cloud announces it. A shared beat (someone else's, edited through a grant) never
// comes here: it takes createCoworkBeatEdit (coworkBeatEdit.ts), which has the conflict window and no history.
import { useMemo, type ReactNode } from "react";
import type { Beat } from "../../../types";
import type { EditConflictPort } from "../../../components/EditConflict";
import { successNotice, type Notice } from "../../../lib/notice";
import { socialApi } from "../../social/socialApi";
import { BeatHistory } from "./BeatHistory";
import type { CatalogServices } from "./catalogLibraryProvider";
import { beatFromCatalogDetail } from "./catalogMutations";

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

export function useOwnerBeatEdit({ services, accountId, viewerName = null, editing, pauseGallery, refresh, notify, close }: {
  services: CatalogServices; accountId: string;
  /** My @ (my own face on my rows of the history); null while unknown. */ viewerName?: string | null;
  /** Whether the open Edit is one of the owner's own beats (never a saved copy, never a shared beat). */
  editing: boolean;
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
  const renderHistory = useMemo(() => history ? ({ beat, dirty }: { beat: Beat; dirty: boolean }) => (
    <BeatHistory key={beat.id} beat={beat} dirty={dirty} api={history} media={media} viewerId={accountId} viewerName={viewerName} nameOf={nameOf} pauseGallery={pauseGallery}
      onRestored={() => { refresh(); close(); notify(successNotice("Restored. The version it replaced is in the history.")); }} />
  ) : undefined, [history, media, accountId, viewerName, nameOf, pauseGallery, refresh, close, notify]);
  return editing ? { conflict, renderHistory } : {};
}
