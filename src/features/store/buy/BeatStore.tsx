// The store on a public profile (Wave 7): the prices of the beats on screen and the way to buy them. There is no store page: the profile is it.
// The page is wrapped once with <BeatStore>; a card shows <BeatPrice>, and the beat's own window <BuyBeat>. Without a price for a beat — the owner does
// not sell it, or the store is off (the server answers 404 to everything) — both render nothing and the profile stays exactly as it was.
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../../design-system/components";
import { isStoreNotFound, money, storeClient, type BeatPrice as Price, type LicenseTier, type StoreClient } from "../storeClient";
import type { PublicBeat } from "../../profile/publicProfileApi";
import "./store.css";

const loadSheet = () => import("./LicenseSheet");
const LicenseSheet = lazy(loadSheet);
/** Most beats whose price is asked for at once (the server's limit). */
const PRICES_MAX = 48;

interface Shelf { prices: Readonly<Record<string, Price>>; ask(beatId: string): void; buy: ((beat: PublicBeat) => void) | null }
const ShelfContext = createContext<Shelf | null>(null);

function usePrices(client: StoreClient, handle: string) {
  const [prices, setPrices] = useState<Readonly<Record<string, Price>>>({});
  const asked = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const off = useRef(false);
  const ask = useCallback((beatId: string) => {
    if (off.current || asked.current.has(beatId)) return;
    asked.current.add(beatId);
    waiting.current.push(beatId);
    // The cards of a page mount together: their prices travel in one request.
    if (waiting.current.length === 1) queueMicrotask(() => {
      const beatIds = waiting.current;
      waiting.current = [];
      for (let from = 0; from < beatIds.length && !off.current; from += PRICES_MAX) {
        const some = beatIds.slice(from, from + PRICES_MAX);
        void client.prices(handle, some).then(found => {
          if (Object.keys(found.prices).length) setPrices(known => ({ ...known, ...found.prices }));
        }, (error: unknown) => {
          if (isStoreNotFound(error)) off.current = true; // no store here: nothing else is asked
          else for (const id of some) asked.current.delete(id);
        });
      }
    });
  }, [client, handle]);
  return { prices, ask };
}

/** `?buy` (or `?buy=PREMIUM`) on a beat's own page opens its licenses: the way back from the payment page. */
function askedTier(): LicenseTier | "" | null {
  const value = new URLSearchParams(window.location.search).get("buy");
  return value === null ? null : /^[A-Z]+$/.test(value) ? value as LicenseTier : "";
}

export function BeatStore({ handle, isOwner, signedIn, coverOf, beat, client = storeClient, children }: {
  handle: string; isOwner: boolean; signedIn: boolean; coverOf: (beat: PublicBeat) => string | undefined;
  /** The beat of the page's own address, if it is a beat's. */ beat?: PublicBeat; client?: StoreClient; children: ReactNode;
}) {
  const { prices, ask } = usePrices(client, handle);
  const [buying, setBuying] = useState<{ beat: PublicBeat; tier?: LicenseTier } | null>(() => {
    const tier = askedTier();
    return beat && !isOwner && tier !== null ? { beat, tier: tier || undefined } : null;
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
      <LicenseSheet key={buying.beat.beatId} client={client} handle={handle} beat={buying.beat} tier={buying.tier} signedIn={signedIn} cover={coverOf(buying.beat)} onClose={close} />
    </Suspense>}
  </ShelfContext.Provider>;
}

function useShelf(beatId: string) {
  const shelf = useContext(ShelfContext);
  const ask = shelf?.ask;
  useEffect(() => { ask?.(beatId); }, [ask, beatId]);
  return { price: shelf?.prices[beatId], buy: shelf?.buy ?? null };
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
