// Ola 7: everything the producer's side of the store adds to the Gallery — Settings → Selling, «For sale» in Edit and «Sell» on a
// selection — in one hook for the shell. With the store off (no `/store/v1` on the server) it gives nothing and nothing is drawn.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Beat } from "../../../types";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import type { CatalogMutations } from "../../library/catalog/catalogMutations";
import { profileAddress } from "../../profile/myProfileApi";
import { BeatSale, type BeatSaleEdit } from "./BeatSale";
import { bulkText, sellBeats } from "./bulkSell";
import { listingTiers, readMyPrices, type Prices } from "./licenses";
import type { SaleBeat, SelectedBeatsReader } from "./selectedBeats";
import { sellerErrorText, type SellerApi, type SellerStatus } from "./sellerApi";
import { SellingPane, type SellingView } from "./SellingPane";
import { SellMany } from "./SellWindow";
import { onOpenSales, takeStoreReturn } from "./storeReturn";

export interface SellingService extends SellerApi { /** Every beat of the current selection. */ selectedBeats: SelectedBeatsReader }

export function useSelling({ service, accountId, mutations, handle, requireProfile, makePublic, rejectOffline, settings, closeEdit, startSelecting, finishSelection, refresh, notify }: {
  service: SellingService | null; accountId: string; mutations: Pick<CatalogMutations, "patchBeat">; /** The producer's @. */ handle: string | null;
  requireProfile?: () => boolean; makePublic: (beat: Beat) => Promise<boolean>; rejectOffline: (action: string) => boolean;
  settings: { open: boolean; show: (open: boolean) => void }; closeEdit: () => void; startSelecting: () => void; finishSelection: () => void; refresh: () => void; notify: (notice: Notice) => void;
}): {
  /** Settings' own place; `first`: Settings opens there. */ place?: { pane: ReactNode; first: boolean };
  renderSale?: (edit: BeatSaleEdit) => ReactNode; onBulkSell?: () => void; layer: ReactNode;
} {
  const [status, setStatus] = useState<SellerStatus | null>(null);
  const [first, setFirst] = useState(false);
  const [view, setView] = useState<SellingView>("setup");
  const [bulk, setBulk] = useState(false);
  const [returned] = useState(takeStoreReturn);
  const { show, open: settingsOpen } = settings;
  const openSelling = useCallback((next: SellingView) => { setView(next); setFirst(true); show(true); }, [show]);

  // The store is on if it answers. Coming back from Stripe, the account is read again there.
  useEffect(() => {
    let live = true;
    if (service) void (returned ? service.refresh().catch(() => service.status()) : service.status())
      .then((next) => { if (live) { setStatus(next); if (returned) openSelling("setup"); } }, () => {});
    return () => { live = false; };
  }, [service, returned, openSelling]);
  useEffect(() => { if (!settingsOpen) setFirst(false); }, [settingsOpen]);
  const on = Boolean(service && status);
  useEffect(() => (on ? onOpenSales(() => openSelling("sales")) : undefined), [on, openSelling]);

  const address = handle ? profileAddress(handle) : "your public profile";
  const say = useCallback((text: string) => notify(successNotice(text)), [notify]);
  const connect = useCallback(() => { closeEdit(); openSelling("setup"); }, [closeEdit, openSelling]);
  const renderSale = useMemo(() => service && on ? (edit: BeatSaleEdit) => (
    <BeatSale key={edit.beat.id} {...edit} api={service} prices={() => readMyPrices(accountId)} address={address} makePublic={makePublic} onConnect={connect} notify={say} />
  ) : undefined, [service, on, accountId, address, makePublic, connect, say]);
  const onBulkSell = useMemo(() => on ? () => { if (!rejectOffline("Selling beats")) setBulk(true); } : undefined, [on, rejectOffline]);
  if (!service || !status) return { layer: null };

  const ready = status.seller?.state === "READY";
  return {
    renderSale, onBulkSell,
    place: { first, pane: <SellingPane accountId={accountId} api={service} status={status} onStatus={setStatus} view={view} onView={setView}
      requireProfile={requireProfile && (() => { if (!requireProfile()) return false; show(false); return true; })}
      onChooseBeats={() => { show(false); startSelecting(); }} /> },
    layer: bulk && <BulkSell service={service} mutations={mutations} accountId={accountId} address={address} requireProfile={requireProfile} connect={ready ? undefined : connect}
      onClose={() => setBulk(false)} onDone={(notice) => { setBulk(false); finishSelection(); refresh(); notify(notice); }} />,
  };
}

/** «Sell» on a selection: reads every beat of it, says what will happen and does it. */
function BulkSell({ service, mutations, accountId, address, requireProfile, connect, onClose, onDone }: {
  service: SellingService; mutations: Pick<CatalogMutations, "patchBeat">; accountId: string; address: string; requireProfile?: () => boolean; connect?: () => void;
  onClose: () => void; onDone: (notice: Notice) => void;
}) {
  const [all, setAll] = useState<SaleBeat[] | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [initial] = useState(() => readMyPrices(accountId));
  const closed = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    closed.current = false;
    service.selectedBeats(controller.signal).then(setAll, () => { if (!controller.signal.aborted) setError("Couldn't read your selection. Close this and try again."); });
    return () => { closed.current = true; controller.abort(); };
  }, [service]);
  const mine = useMemo(() => all?.filter((beat) => !beat.copy) ?? null, [all]);
  const lacking = { WAV: mine?.filter((beat) => !beat.hasWav).length, STEMS: mine?.filter((beat) => !beat.hasStems).length };
  const sell = async (prices: Prices, publish: boolean) => {
    const beats = mine?.filter((beat) => beat.public || publish) ?? [];
    if (beats.some((beat) => !beat.public) && requireProfile?.()) { onClose(); return; }
    setProgress(0); setError(null);
    try {
      const result = await sellBeats({ beats, tiers: listingTiers(prices), api: service, mutations, onProgress: setProgress, stopped: () => closed.current });
      const text = bulkText(result);
      onDone(result.sold ? successNotice(connect ? `${text}. Connect Stripe to start selling` : text) : errorNotice(text));
    } catch (cause) { setError(sellerErrorText(cause)); setProgress(null); }
  };
  return (
    <ObjectLayer kind="meta" onClose={onClose}>
      <SellMany initial={initial} count={mine?.length ?? null} privateCount={mine?.filter((beat) => !beat.public).length ?? 0} copies={(all?.length ?? 0) - (mine?.length ?? 0)} lacking={lacking}
        address={address} connect={connect && (() => { onClose(); connect(); })} progress={progress} error={error} onSell={(prices, publish) => void sell(prices, publish)} onClose={onClose} />
    </ObjectLayer>
  );
}
