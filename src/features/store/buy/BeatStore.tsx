// The store on a public profile (Wave 7): the prices of the beats on screen and the way to buy them. There is no store page: the profile is it.
// The page is wrapped once with <BeatStore>; a card shows <BeatPrice>, and the beat's own window <BuyBeat>. Without a price for a beat — the owner does
// not sell it, or there is no store, and then nothing is asked — both render nothing and the profile stays exactly as it was.
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../../design-system/components";
import { readWebCsrfToken } from "../../../lib/webCsrfToken";
import { createBuyerApi, type BuyerApi } from "../buyerApi";
import { money, type LicenseTier } from "../licenses";
import { storeClient, type BeatPrice as Price, type StoreClient } from "../storeClient";
import type { PublicBeat } from "../../profile/publicProfileApi";
import "./store.css";

const loadSheet = () => import("./LicenseSheet");
const LicenseSheet = lazy(loadSheet);
/** Most beats whose price is asked for at once (the server's limit). */
const PRICES_MAX = 48;
/** The session of a public page is only its cookies. */
const visitorBuyer = createBuyerApi({ csrf: readWebCsrfToken, token: () => null, baseUrl: () => "/beatgaler-api" });

interface Shelf { prices: Readonly<Record<string, Price>>; ask(beatId: string): void; buy: ((beat: PublicBeat) => void) | null }
const ShelfContext = createContext<Shelf | null>(null);

function usePrices(client: StoreClient, handle: string, open: boolean) {
  const [prices, setPrices] = useState<Readonly<Record<string, Price>>>({});
  const asked = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const ask = useCallback((beatId: string) => {
    if (!open || asked.current.has(beatId)) return;
    asked.current.add(beatId);
    waiting.current.push(beatId);
    // The cards of a page mount together: their prices travel in one request.
    if (waiting.current.length === 1) queueMicrotask(() => {
      const beatIds = waiting.current;
      waiting.current = [];
      for (let from = 0; from < beatIds.length; from += PRICES_MAX) {
        const some = beatIds.slice(from, from + PRICES_MAX);
        void client.prices(handle, some).then(found => {
          if (Object.keys(found.prices).length) setPrices(known => ({ ...known, ...found.prices }));
        }, () => { for (const id of some) asked.current.delete(id); });
      }
    });
  }, [client, handle, open]);
  return { prices, ask };
}

/** `?buy` (or `?buy=PREMIUM`) on a beat's own page opens its licenses: the way back from the payment page. */
function askedTier(): LicenseTier | "" | null {
  const value = new URLSearchParams(window.location.search).get("buy");
  return value === null ? null : /^[A-Z]+$/.test(value) ? value as LicenseTier : "";
}

export function BeatStore({ open, handle, isOwner, signedIn, coverOf, beat, client = storeClient, buyer = visitorBuyer, children }: {
  /** The server has the store on. */ open: boolean; handle: string; isOwner: boolean; signedIn: boolean; coverOf: (beat: PublicBeat) => string | undefined;
  /** The beat of the page's own address, if it is a beat's. */ beat?: PublicBeat; client?: StoreClient; buyer?: Pick<BuyerApi, "checkout">; children: ReactNode;
}) {
  const { prices, ask } = usePrices(client, handle, open);
  const [buying, setBuying] = useState<{ beat: PublicBeat; tier?: LicenseTier } | null>(() => {
    const tier = askedTier();
    return open && beat && !isOwner && tier !== null ? { beat, tier: tier || undefined } : null;
  });
  const selling = Object.keys(prices).length > 0;
  useEffect(() => { if (selling && !isOwner) void loadSheet().catch(() => {}); }, [selling, isOwner]);
  const shelf = useMemo<Shelf>(() => ({ prices, ask, buy: isOwner ? null : item => setBuying({ beat: item }) }), [prices, ask, isOwner]);
  function close() {
    setBuying(null);
    if (askedTier() !== null) window.history.replaceState(window.history.state, "", window.location.pathname);
  }
  return <ShelfContext.Provider value={shelf}>
    {children}
    {buying && <Suspense fallback={null}>
      <LicenseSheet key={buying.beat.beatId} client={client} buyer={buyer} handle={handle} beat={buying.beat} tier={buying.tier} signedIn={signedIn} cover={coverOf(buying.beat)} onClose={close} />
    </Suspense>}
  </ShelfContext.Provider>;
}

function useShelf(beatId: string) {
  const shelf = useContext(ShelfContext);
  const ask = shelf?.ask;
  useEffect(() => { ask?.(beatId); }, [ask, beatId]);
  return { price: shelf?.prices[beatId], buy: shelf?.buy ?? null };
}

/** Whether this visitor can buy the beat: then «Buy» is its window's one strong button. */
export function useForSale(beatId: string): boolean {
  const { price, buy } = useShelf(beatId);
  return Boolean(buy && price && !price.soldExclusive && price.fromMinor !== null);
}

/** On a card: «from $29». It opens the licenses; on your own profile it only says the price. */
export function BeatPrice({ beat }: { beat: PublicBeat }) {
  const { price, buy } = useShelf(beat.beatId);
  if (!price) return null;
  if (price.soldExclusive) return <span className="bgb-sold">Sold exclusive</span>;
  if (price.fromMinor === null) return null;
  const label = `from ${money(price.fromMinor)}`;
  if (!buy) return <span className="bgb-price">{label}</span>;
  return <button type="button" className="bgb-price" aria-label={`Buy ${beat.name}, ${label}`} aria-haspopup="dialog"
    onClick={event => { event.stopPropagation(); buy(beat); }}>{label}</button>;
}

/** In the beat's own window: the one thing to do after listening. */
export function BuyBeat({ beat }: { beat: PublicBeat }) {
  const { price, buy } = useShelf(beat.beatId);
  if (!price) return null;
  if (price.soldExclusive) return <p className="bgb-buy bgb-sold">Sold exclusive</p>;
  if (price.fromMinor === null) return null;
  if (!buy) return <p className="bgb-buy bgb-price">from {money(price.fromMinor)}</p>;
  return <div className="bgb-buy"><Button variant="primary" size={48} aria-haspopup="dialog" onClick={() => buy(beat)}>Buy from {money(price.fromMinor)}</Button></div>;
}
