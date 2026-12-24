// Sharing from the Gallery: the Quick Pack object (dock, card menus) and Copy link (beat object, card menu), with the
// yellow dot of the beats that a link opens. Without the server's sharing capability (`api` null) nothing here is
// wired and the controls stay "Coming soon".
import { useCallback, useMemo, useRef, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { errorNotice, infoNotice, successNotice, type Notice } from "../../lib/notice";
import type { Beat } from "../../types";
import { track } from "../analytics/analytics";
import { QuickPackObject } from "./QuickPackObject";
import { PACK_BEATS_MIN, shareUrl, type SharesApi } from "./sharesApi";
import { useShares } from "./useShares";

/** The Gallery's selection as the Quick Pack needs it: the server's token, and the selected beats this page holds. */
export interface SharingSelection { selectionId: string | null; selectionVersion: string | null; defaultSelected: boolean; count: number; beats: readonly Beat[] }
type Opened = { beats: readonly Beat[]; selection: { selectionId: string; selectionVersion: string } | null };

export function useGallerySharing({ api, selection, planName, notify, onSeePlans, onOpenPack, select }: {
  api: SharesApi | null; selection: SharingSelection; planName: string | null; notify: (notice: Notice) => void; onSeePlans: () => void;
  /** The owner's page of a pack (`?pack=`). */ onOpenPack: (packId: string) => void;
  /** Select mode with this beat already chosen: «Quick Pack» of one beat starts the pick of the others. */ select: (beat: Beat) => void;
}) {
  const { shares, sharedBeatIds, refresh, settled } = useShares(api);
  const [opened, setOpened] = useState<Opened | null>(null);
  const current = useRef({ selection, notify, select }); current.current = { selection, notify, select };

  const copy = useCallback((path: string) => {
    void navigator.clipboard.writeText(shareUrl(path)).then(
      () => current.current.notify(successNotice("Link copied")),
      () => current.current.notify(errorNotice("Couldn't copy the link."))); // the browser refused the clipboard
  }, []);
  const handlers = useMemo(() => api && {
    /** A pack is never of one beat (PACK_BEATS_MIN): this one is selected and the owner picks the others, then Quick Pack again. */
    onQuickPack: (beat: Beat) => {
      current.current.select(beat);
      current.current.notify(infoNotice("Select at least one more beat, then choose Quick Pack."));
    },
    /** Select All, or more selected beats than this page holds: the pack takes the server selection; otherwise its ids. */
    onBulkQuickPack: () => {
      const { selectionId, selectionVersion, defaultSelected, count, beats } = current.current.selection;
      if (count < PACK_BEATS_MIN) { current.current.notify(infoNotice("Select at least one more beat for a Quick Pack.")); return; }
      const whole = (defaultSelected || beats.length < count) && selectionId && selectionVersion;
      setOpened({ beats, selection: whole ? { selectionId, selectionVersion } : null });
    },
    onCopyLink: (beat: Beat) => {
      api.linkForBeat(beat.id, { idempotencyKey: defaultIdempotencyKey() }).then(({ link }) => { track("beat_shared", { how: "link" }); copy(link.path); refresh(); },
        () => current.current.notify(errorNotice("Couldn't make the link. Try again.")));
    },
  }, [api, copy, refresh]);

  const close = useCallback(() => setOpened(null), []);
  const layer = api && opened && (
    <ObjectLayer kind="share" onClose={close}>
      <QuickPackObject api={api} beats={opened.beats} selection={opened.selection} planName={planName}
        onCreated={() => { track("beat_shared", { how: "pack" }); refresh(); }} onCopy={copy} onSeePlans={() => { close(); onSeePlans(); }} onClose={close}
        onOpen={(pack) => { close(); onOpenPack(pack.packId); }} />
    </ObjectLayer>
  );
  return { shares, settled, refresh, copy, sharedBeatIds, handlers, layer };
}
