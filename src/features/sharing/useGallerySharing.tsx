// Sharing from the Gallery: the Quick Pack object (dock, card menus) and Copy link (beat object, card menu), with the
// yellow dot of the beats that a link opens. Without the server's sharing capability (`api` null) nothing here is
// wired and the controls stay "Coming soon".
import { useCallback, useMemo, useRef, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { defaultIdempotencyKey } from "../library/catalog/catalogIdempotencyKey";
import { errorNotice, successNotice, type Notice } from "../../lib/notice";
import type { Beat } from "../../types";
import { QuickPackObject } from "./QuickPackObject";
import { shareUrl, type Pack, type SharesApi } from "./sharesApi";
import { useShares } from "./useShares";

/** The Gallery's selection as the Quick Pack needs it: the server's token, and the selected beats this page holds. */
export interface SharingSelection { selectionId: string | null; selectionVersion: string | null; defaultSelected: boolean; count: number; beats: readonly Beat[] }
type Opened = { beats: readonly Beat[]; selection: { selectionId: string; selectionVersion: string } | null };

export function useGallerySharing({ api, selection, planName, notify, onSeePlans }: {
  api: SharesApi | null; selection: SharingSelection; planName: string | null; notify: (notice: Notice) => void; onSeePlans: () => void;
}) {
  const { shares, sharedBeatIds, refresh } = useShares(api);
  const [opened, setOpened] = useState<Opened | null>(null);
  const current = useRef({ selection, notify }); current.current = { selection, notify };

  const copy = useCallback((path: string) => {
    void navigator.clipboard.writeText(shareUrl(path)).then(
      () => current.current.notify(successNotice("Link copied")),
      () => current.current.notify(errorNotice("Couldn't copy the link."))); // the browser refused the clipboard
  }, []);
  const handlers = useMemo(() => api && {
    onQuickPack: (beat: Beat) => setOpened({ beats: [beat], selection: null }),
    /** Select All, or more selected beats than this page holds: the pack takes the server selection; otherwise its ids. */
    onBulkQuickPack: () => {
      const { selectionId, selectionVersion, defaultSelected, count, beats } = current.current.selection;
      const whole = (defaultSelected || beats.length < count) && selectionId && selectionVersion;
      setOpened({ beats, selection: whole ? { selectionId, selectionVersion } : null });
    },
    onCopyLink: (beat: Beat) => {
      api.linkForBeat(beat.id, { idempotencyKey: defaultIdempotencyKey() }).then(({ link }) => { copy(link.path); refresh(); },
        () => current.current.notify(errorNotice("Couldn't make the link. Try again.")));
    },
  }, [api, copy, refresh]);

  /** The beat's link, once it exists: the beat object shows its "Allow download" switch (D3: listen only by default). */
  const linkFor = (beatId: string) => {
    const link = shares?.links.find((item) => item.beatId === beatId);
    return api && link ? {
      allowDownload: link.allowDownload,
      onAllowDownload: (allowDownload: boolean) => {
        api.updateLink(link.linkId, { allowDownload }, { idempotencyKey: defaultIdempotencyKey(), expectedVersion: link.version }).then(refresh,
          () => { current.current.notify(errorNotice("Couldn't change the link. Try again.")); refresh(); });
      },
    } : null;
  };

  const close = useCallback(() => setOpened(null), []);
  const layer = api && opened && (
    <ObjectLayer kind="share" onClose={close}>
      <QuickPackObject api={api} beats={opened.beats} selection={opened.selection} planName={planName}
        onCreated={refresh} onCopy={copy} onSeePlans={() => { close(); onSeePlans(); }} onClose={close}
        // The owner's page of the pack comes with the packs row; until then the page the link opens.
        onOpen={(pack: Pack) => window.open(shareUrl(pack.path), "_blank", "noopener")} />
    </ObjectLayer>
  );
  return { sharedBeatIds, handlers, linkFor, layer };
}
