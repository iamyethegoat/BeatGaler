// Everything the producer's side of the store adds to the Gallery — Settings → Selling, «For sale» in Edit and «Sell» on a
// selection — in one hook for the shell. With the store off (no `/store/v1` on the server) it gives nothing and nothing is drawn.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Beat } from "../../../types";
import { later, preloadWhenIdle } from "../../../components/later";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { GlassObject } from "../../../design-system/components";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import type { CatalogMutations } from "../../library/catalog/catalogMutations";
import { profileAddress } from "../../profile/myProfileApi";
import type { BeatSaleEdit } from "./BeatSale";
import type { CatalogBeatDto } from "../../library/catalog/catalogApi";
import { bulkText, saleBeat, sellBeats, type SaleBeat } from "./bulkSell";
import { listingTiers, readMyPrices, type Prices } from "./prices";
import { storeRefusal } from "../storeClient";
import { countryOf, providerOf, sellerErrorText, sellerStep, type SaleOptions, type SellerApi, type SellerStatus } from "./sellerApi";
import type { SellingView } from "./SellingPane";
import type { Pending } from "./SellWindow";
import { onOpenSales, takeStoreReturn } from "./storeReturn";

// Only who can sell brings the producer's side, all of it at once.
const loadSelling = () => import("./sellingWindows");
const AcceptTerms = later(() => loadSelling().then((module) => module.AcceptTerms));
const BeatSale = later(() => loadSelling().then((module) => module.BeatSale));
const SellingPane = later(() => loadSelling().then((module) => module.SellingPane));
const SellMany = later(() => loadSelling().then((module) => module.SellMany));
export const SELLING_WINDOWS = [AcceptTerms, BeatSale, SellingPane, SellMany];

const FINISH_AGAIN_MS = 2_000;

/** Every beat of the current selection. */
type SelectedBeats = (signal?: AbortSignal) => Promise<CatalogBeatDto[]>;

export function useSelling({ service, selectedBeats, accountId, mutations, handle, requireProfile, makePublic, rejectOffline, settings, closeEdit, startSelecting, finishSelection, refresh, notify }: {
  service: SellerApi | null; selectedBeats: SelectedBeats; accountId: string; mutations: Pick<CatalogMutations, "patchBeat">; /** The producer's @. */ handle: string | null;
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
  const [termsLater, setTermsLater] = useState(false);
  const [returned] = useState(takeStoreReturn);
  const [failed, setFailed] = useState<string>();
  const { show, open: settingsOpen } = settings;
  const openSelling = useCallback((next: SellingView) => { setView(next); setFirst(true); show(true); }, [show]);

  // The store is on if it answers. Coming back from Stripe the account is read again there; from PayPal, it is connected now.
  const back = useRef<Promise<SellerStatus>>(undefined);
  useEffect(() => {
    let live = true;
    if (!service) return undefined;
    const paypal = returned === "paypal-return";
    // PayPal didn't answer the server: the same approval still counts, so it is asked again.
    const finish = (left: number): Promise<SellerStatus> => service.finishPaypal().catch((cause) => {
      if (!left || storeRefusal(cause).code !== "PAYMENT_PROVIDER_UNAVAILABLE") throw cause;
      return new Promise((go) => window.setTimeout(go, FINISH_AGAIN_MS)).then(() => finish(left - 1));
    });
    const comeBack = () => (paypal ? finish(2) : service.refresh())
      .catch((cause) => { if (paypal) setFailed(sellerErrorText(cause, "PayPal")); return service.status(); });
    void (returned ? back.current ??= comeBack() : service.status())
      .then((next) => { if (live) { setStatus(next); if (returned) openSelling("setup"); } }, () => {});
    return () => { live = false; };
  }, [service, returned, openSelling]);
  useEffect(() => { if (!settingsOpen) setFirst(false); }, [settingsOpen]);
  // Nobody is told about a store they can't sell in: with no country open to this account and nothing started, it is as if it were off.
  const on = Boolean(service && status && (status.seller || status.sellerCountries.length));
  useEffect(() => (on ? onOpenSales(() => openSelling("sales")) : undefined), [on, openSelling]);

  useEffect(() => (on ? preloadWhenIdle(SELLING_WINDOWS) : undefined), [on]);

  const provider = status && providerOf(status, countryOf(status));
  const address = handle ? profileAddress(handle) : "your public profile";
  const connect = useCallback(() => { closeEdit(); openSelling("setup"); }, [closeEdit, openSelling]);
  const renderSale = useMemo(() => service && on ? (edit: BeatSaleEdit) => (
    <BeatSale key={edit.beat.id} {...edit} api={service} provider={provider} prices={() => readMyPrices(accountId)} address={address} makePublic={makePublic} onConnect={connect} notify={notify} />
  ) : undefined, [service, on, provider, accountId, address, makePublic, connect, notify]);
  const onBulkSell = useMemo(() => on ? () => { if (!rejectOffline("Selling beats")) setBulk(true); } : undefined, [on, rejectOffline]);
  if (!service || !status || !on) return { layer: null };

  const step = sellerStep(status.seller?.state ?? "NONE", provider);
  // Who was already selling finds out here that the store stopped, not when a sale doesn't come: once per visit, over the Gallery.
  const { seller } = status;
  const terms = seller?.state === "SIGNATURE_REQUIRED" && seller.chargesEnabled && !termsLater && !settingsOpen && !bulk;
  return {
    renderSale, onBulkSell,
    place: { first, pane: <SellingPane accountId={accountId} api={service} status={status} onStatus={setStatus} view={view} onView={setView} failed={failed}
      requireProfile={requireProfile && (() => { if (!requireProfile()) return false; show(false); return true; })}
      onChooseBeats={() => { show(false); startSelecting(); }} /> },
    layer: terms ? <ObjectLayer kind="meta" onClose={() => setTermsLater(true)}>
      <GlassObject size="small" title="Your store is paused" onClose={() => setTermsLater(true)}>
        <div className="bgsl-window"><AcceptTerms api={service} status={status} seller={seller} onStatus={(next) => { setStatus(next); notify(successNotice("Your store is open again")); }} go={(url) => window.location.assign(url)} /></div>
      </GlassObject>
    </ObjectLayer> : bulk && <BulkSell service={service} selectedBeats={selectedBeats} mutations={mutations} accountId={accountId} requireProfile={requireProfile} connect={step && { ...step, run: connect }}
      onClose={() => setBulk(false)} onDone={(notice) => { setBulk(false); finishSelection(); refresh(); notify(notice); }} />,
  };
}

/** «Sell» on a selection: reads every beat of it, says what will happen and does it. */
function BulkSell({ service, selectedBeats, mutations, accountId, requireProfile, connect, onClose, onDone }: {
  service: SellerApi; selectedBeats: SelectedBeats; mutations: Pick<CatalogMutations, "patchBeat">; accountId: string; requireProfile?: () => boolean; connect?: Pending;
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
    selectedBeats(controller.signal).then((beats) => setAll(beats.map(saleBeat)), () => { if (!controller.signal.aborted) setError("Couldn't read your selection. Close this and try again."); });
    return () => { closed.current = true; controller.abort(); };
  }, [selectedBeats]);
  const mine = useMemo(() => all?.filter((beat) => !beat.copy) ?? null, [all]);
  const sell = async (prices: Prices, { makePublic, ...options }: SaleOptions & { makePublic: boolean }) => {
    const beats = mine?.filter((beat) => beat.public || makePublic) ?? [];
    if (beats.some((beat) => !beat.public) && requireProfile?.()) { onClose(); return; }
    setProgress(0); setError(null);
    try {
      const result = await sellBeats({ beats, tiers: listingTiers(prices), options, api: service, mutations, onProgress: setProgress, stopped: () => closed.current });
      const text = bulkText(result);
      onDone(result.sold ? successNotice(connect ? `${text}. ${connect.todo} to start selling` : text) : errorNotice(text));
    } catch (cause) { setError(sellerErrorText(cause)); setProgress(null); }
  };
  return (
    <ObjectLayer kind="meta" onClose={onClose}>
      <SellMany initial={initial} beats={mine} copies={(all?.length ?? 0) - (mine?.length ?? 0)}
        connect={connect && { ...connect, run: () => { onClose(); connect.run(); } }} progress={progress} error={error} onSell={(prices, options) => void sell(prices, options)} onClose={onClose} />
    </ObjectLayer>
  );
}
