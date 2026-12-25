// «For sale» inside Edit: one row under the cover with its switch. On opens the window with the licenses already filled in; off takes the
// beat off sale at once. The row itself opens the window to change prices.
import { useEffect, useState } from "react";
import type { Beat } from "../../../types";
import { OverLayer } from "../../../components/ObjectLayer";
import { appConfirm } from "../../../lib/dialog";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import { Button, List, Row, Switch } from "../../../design-system/components";
import { money, type FileClass } from "../licenses";
import { listingTiers, pricesOf, type Prices } from "./prices";
import { SellOne } from "./SellWindow";
import { sellerErrorText, sellerStep, type BeatListing, type Provider, type SaleOptions, type SellerApi } from "./sellerApi";

/** What Edit gives the row: the beat as it was read, whether it has unsaved changes, the files waiting to be saved, and its own file picker. */
export interface BeatSaleEdit { beat: Beat; dirty: boolean; pending: Partial<Record<"MASTER" | "WAV" | "STEMS" | "PROJECT", File>>; onPickFile: (kind: "MASTER" | "WAV" | "STEMS" | "PROJECT") => void }
export interface BeatSalePorts {
  api: Pick<SellerApi, "listing" | "sell">; provider: Provider | null; prices: () => Prices; /** Where the producer's public beats show. */ address: string; /** Makes the beat public; false if it could not (it says why itself). */ makePublic: (beat: Beat) => Promise<boolean>;
  /** Leaves Edit for Settings → Selling. */ onConnect: () => void; notify: (notice: Notice) => void;
}
const SLOT = { MP3: "MASTER", WAV: "WAV", STEMS: "STEMS", PROJECT: "PROJECT" } as const;

export function BeatSale({ beat, dirty, pending, onPickFile, api, provider, prices, address, makePublic, onConnect, notify }: BeatSaleEdit & BeatSalePorts) {
  const [read, setRead] = useState<BeatListing | "failed" | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.listing(beat.id, controller.signal).then(setRead, () => { if (!controller.signal.aborted) setRead("failed"); });
    return () => controller.abort();
  }, [api, beat.id]);

  const known = read && read !== "failed" ? read : null;
  const listing = known?.listing ?? null;
  const onSale = Boolean(listing?.tiers.length);
  const isPublic = beat.visibility === "PUBLIC" || Boolean(listing?.public);
  const step = known ? sellerStep(known.sellerState, provider) : undefined;
  const has: Record<FileClass, boolean> = { MP3: Boolean(beat.assets?.master), WAV: beat.has_wav, STEMS: beat.has_stems, PROJECT: Boolean(beat.assets?.project) };
  const files = Object.fromEntries((Object.keys(SLOT) as FileClass[]).map((file) => [file, has[file] || (pending[SLOT[file]] ? "on Save" : false)])) as Record<FileClass, boolean | "on Save">;

  const save = async (tiers: ReturnType<typeof listingTiers>, options: SaleOptions = {}) => {
    setBusy(true); setError(null);
    try {
      const sells = Object.keys(tiers).length > 0;
      if (sells && !isPublic && !(await makePublic(beat))) return;
      const next = await api.sell(beat.id, tiers, options);
      setRead(next); setOpen(false);
      const left = sellerStep(next.sellerState, provider);
      notify(successNotice(!sells ? "Not for sale" : left ? `Prices saved. ${left.todo} to start selling` : onSale ? "Prices saved" : "On sale"));
    } catch (cause) {
      if (open) setError(sellerErrorText(cause)); else notify(errorNotice(sellerErrorText(cause)));
    } finally { setBusy(false); }
  };

  const connect = async () => {
    if (dirty && !(await appConfirm({ title: "Discard your changes?", message: "Edit has changes you haven't saved. This leaves Edit.", confirmLabel: "Discard and continue", danger: true }))) return;
    setOpen(false);
    onConnect();
  };
  const available = listing?.tiers.filter((tier) => tier.available) ?? [];
  const waiting = listing && onSale && !available.length ? listing.tiers.find((tier) => tier.missing.length)?.missing[0] : undefined;
  const status = read === null ? "…" : !listing ? "Couldn't read its prices"
    : listing.soldExclusive ? "Sold with an Exclusive license"
    : !onSale ? "Set your licenses and prices"
    : available.length ? `From ${money(Math.min(...available.map((tier) => tier.priceMinor)))} · ${available.length} license${available.length === 1 ? "" : "s"}`
    : !isPublic ? "Private: nobody can buy it"
    : step ? `${step.todo} to start selling`
    : waiting ? `${files[waiting] ? "Save the beat" : `Add ${waiting === "STEMS" ? "stems" : `the ${waiting}`}`} to start selling` : "Not on sale yet";
  const usable = Boolean(listing && !listing.soldExclusive && !busy);
  const openWindow = () => { if (usable) { setError(null); setOpen(true); } };
  return (
    <section className="bgsl-row" aria-label="For sale" data-prevent-enter-save="true">
      <List>
        <Row hover={usable} title="For sale" note={<span data-tone={available.length ? "money" : undefined}>{status}</span>} onClick={openWindow}
          end={<span onClick={(event) => event.stopPropagation()}>{onSale && usable && <Button variant="ghost" onClick={openWindow}>Prices</Button>}<Switch label="For sale" checked={onSale && !listing?.soldExclusive} disabled={!usable} onChange={(on) => { if (on) openWindow(); else void save({}); }} /></span>} />
      </List>
      {open && listing && <OverLayer onClose={() => { if (!busy) setOpen(false); }}>
        <SellOne initial={onSale ? pricesOf(listing.tiers, prices(), (Object.keys(files) as FileClass[]).filter((file) => files[file])) : prices()} onSale={onSale} isPublic={isPublic} address={address}
          project={has.PROJECT ? listing.tiers.some((tier) => tier.includeProject) : undefined} samples={listing.samples} connect={step && { ...step, run: () => void connect() }} busy={busy} error={error} files={files} onAddFile={(file) => onPickFile(SLOT[file])}
          onSell={(chosen, options) => void save(listingTiers(chosen), options)} onClose={() => setOpen(false)} />
      </OverLayer>}
    </section>
  );
}
