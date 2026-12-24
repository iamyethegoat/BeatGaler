// «For sale» inside Edit: one row under the cover with its switch. On opens the window with the licenses already filled in; off takes the
// beat off sale at once. The row itself opens the window to change prices.
import { useEffect, useState, type ReactNode } from "react";
import type { Beat } from "../../../types";
import { OverLayer } from "../../../components/ObjectLayer";
import { appConfirm } from "../../../lib/dialog";
import { List, Row, Switch } from "../../../design-system/components";
import { fileWord, listingTiers, money, pricesOf, type FileClass, type LicenseTier, type Prices } from "./licenses";
import { SellOne } from "./SellWindow";
import { sellerErrorText, type BeatListing, type SellerApi } from "./sellerApi";

/** What Edit gives the row: the beat as it was read, whether it has unsaved changes, the files waiting to be saved, and its own file picker. */
export interface BeatSaleEdit { beat: Beat; dirty: boolean; pending: Partial<Record<"MASTER" | "WAV" | "STEMS" | "PROJECT", File>>; onPickFile: (kind: "MASTER" | "WAV" | "STEMS" | "PROJECT") => void }
export interface BeatSalePorts {
  api: Pick<SellerApi, "listing" | "sell">; prices: () => Prices; /** Where the producer's public beats show. */ address: string; /** Makes the beat public; false if it could not (it says why itself). */ makePublic: (beat: Beat) => Promise<boolean>;
  /** Leaves Edit for Settings → Selling. */ onConnect: () => void; notify: (text: string) => void;
}
const SLOT = { MP3: "MASTER", WAV: "WAV", STEMS: "STEMS", PROJECT: "PROJECT" } as const;

export function BeatSale({ beat, dirty, pending, onPickFile, api, prices, address, makePublic, onConnect, notify }: BeatSaleEdit & BeatSalePorts) {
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
  const ready = known?.sellerState === "READY";
  const has: Record<FileClass, boolean> = { MP3: Boolean(beat.assets?.master), WAV: beat.has_wav, STEMS: beat.has_stems, PROJECT: Boolean(beat.assets?.project) };

  const save = async (tiers: ReturnType<typeof listingTiers>, includeProject = false) => {
    setBusy(true); setError(null);
    try {
      const sells = Object.keys(tiers).length > 0;
      if (sells && !isPublic && !(await makePublic(beat))) return;
      const next = await api.sell(beat.id, tiers, includeProject);
      setRead(next); setOpen(false);
      notify(!sells ? "Not for sale" : next.sellerState !== "READY" ? "Prices saved. Connect Stripe to start selling" : onSale ? "Prices saved" : "On sale");
    } catch (cause) {
      if (open) setError(sellerErrorText(cause)); else notify(sellerErrorText(cause));
    } finally { setBusy(false); }
  };

  const connect = async () => {
    if (dirty && !(await appConfirm({ title: "Discard your changes?", message: "Edit has changes you haven't saved. Connecting Stripe leaves Edit.", confirmLabel: "Discard and continue", danger: true }))) return;
    setOpen(false);
    onConnect();
  };
  const missingOf = (tier: LicenseTier): ReactNode => {
    const files: FileClass[] = tier === "BASIC" ? ["MP3"] : tier === "PREMIUM" ? ["MP3", "WAV"] : ["MP3", "WAV", "STEMS"];
    const missing = files.filter((file) => !has[file]);
    if (!missing.length) return null;
    return missing.map((file) => pending[SLOT[file]] ? <span key={file} className="bgsl-missing">{fileWord(file)} on Save </span>
      : <button key={file} type="button" className="bgsl-add" onClick={() => onPickFile(SLOT[file])}>Add {fileWord(file)}</button>);
  };

  const available = listing?.tiers.filter((tier) => tier.available) ?? [];
  const waiting = listing && onSale && !available.length ? listing.tiers.find((tier) => tier.missing.length)?.missing[0] : undefined;
  const status = read === null ? "…" : !listing ? "Couldn't read its prices"
    : listing.soldExclusive ? "Sold with an Exclusive license"
    : !onSale ? "Set your licenses and prices"
    : available.length ? `From ${money(Math.min(...available.map((tier) => tier.priceMinor)))} · ${available.length} license${available.length === 1 ? "" : "s"}`
    : !isPublic ? "Private: nobody can buy it"
    : !ready ? "Connect Stripe to start selling"
    : waiting ? `Add ${fileWord(waiting)} to start selling` : "Not on sale yet";
  const usable = Boolean(listing && !listing.soldExclusive && !busy);
  const openWindow = () => { if (usable) { setError(null); setOpen(true); } };
  return (
    <section className="bgsl-row" aria-label="For sale" data-prevent-enter-save="true">
      <List>
        <Row hover={usable} title="For sale" note={<span data-tone={available.length ? "money" : onSale ? "warn" : undefined}>{status}</span>} onClick={openWindow}
          end={<span onClick={(event) => event.stopPropagation()}><Switch label="For sale" checked={onSale && !listing?.soldExclusive} disabled={!usable} onChange={(on) => { if (on) openWindow(); else void save({}); }} /></span>} />
      </List>
      {open && listing && <OverLayer onClose={() => { if (!busy) setOpen(false); }}>
        <SellOne name={beat.name} initial={onSale ? pricesOf(listing.tiers, prices()) : prices()} onSale={onSale} isPublic={isPublic} address={address}
          project={has.PROJECT ? listing.tiers.some((tier) => tier.includeProject) : undefined} connect={ready ? undefined : () => void connect()} busy={busy} error={error} missingOf={missingOf}
          onSell={(chosen, includeProject) => void save(listingTiers(chosen), includeProject)} onClose={() => setOpen(false)} />
      </OverLayer>}
    </section>
  );
}
