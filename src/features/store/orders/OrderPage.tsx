// A purchase's own page (`/o/<token>`): where the payment page comes back to and what the email links to. Anyone with the link sees the order and its files,
// without an account. It lives in the light entry of the shared links (src/share), so it opens at once on a phone.
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../../../components/appTheme"; // the theme this browser already uses
import { Button, List, Row } from "../../../design-system/components";
import { copyText } from "../../../lib/copyText";
import { ShareBrand, ShareGone, ShareSkeleton } from "../../../share/SharePackPage";
import type { ShareTransportRuntime } from "../../../share/shareTransport";
import { buyPath, purchaseOfOrder } from "../buy/startedPurchase";
import { FILE_NAME, money } from "../licenses";
import { isStoreNotFound, storeClient, type Order, type OrderFile, type StoreClient } from "../storeClient";
import { LicenseText } from "./LicenseText";
import { createOrderFiles, type OrderFiles } from "./orderFiles";
import "./order.css";

const CardPayment = lazy(() => import("../pay/CardPayment").then(({ CardPayment }) => ({ default: CardPayment })));

/** The payment is confirmed in seconds: asked often at first, then calmly. */
const pollDelay = (elapsedMs: number) => (elapsedMs < 30_000 ? 2_000 : 6_000);
const SLOW_MS = 40_000;
/** A payment in review takes hours or days. */
const REVIEW_POLL_MS = 60_000;
/** A phone keeps a download in memory: from here on, a computer is the safe place. */
const LARGE_BYTES = 300 * 1024 * 1024;
const kindOf = ({ slot, role }: OrderFile) => (slot === "MASTER" ? FILE_NAME.MP3 : slot === "PROJECT" ? FILE_NAME.PROJECT : role === "STEMS" ? FILE_NAME.STEMS : role === "WAV" ? FILE_NAME.WAV : "File");
const sizeOf = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(.1, bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`);
/** The browsers inside social apps can't save a file. */
const insideApp = () => /Instagram|FBAN|FBAV|musical_ly|BytedanceWebview|TikTok/i.test(navigator.userAgent);

const OTHER_COUNTRY = "You paid from a different country than the one you chose. Start again and choose the country where you live. ";
/** Where the money of a sale that couldn't be is. */
const REFUND: Record<NonNullable<Order["refund"]>, string> = {
  BACK: "We're returning your payment.",
  SELLER: "The producer has to return your payment in PayPal. If it doesn't arrive in a few days, write to support@beatgaler.com.",
  DONE: "Your payment was returned.",
  UNKNOWN: "If you see a charge, write to support@beatgaler.com.",
};
/** What the page says of an order that has nothing to download; null when its files are ready. */
function standing(order: Order, slow: boolean): { title: string; text: string; busy?: boolean } | null {
  switch (order.status) {
    case "PENDING":
      if (order.review) return { title: "Your payment is in review", text: "PayPal is checking it. This can take a few days. We'll email you the link to your files when it clears." };
      return { busy: true, title: "Confirming your payment…", text: slow ? "It's taking longer than usual. You can close this page: we'll email you the link to your files." : "It takes a few seconds. Your files will show up here." };
    case "PAID":
      if (!order.delivered) return { busy: true, title: "Paid. Preparing your files…", text: slow ? "It's taking longer than usual. You can close this page: we'll email you the link to your files." : "It takes a few seconds." };
      return order.available ? null : { title: "Downloads are paused", text: "This beat is under review. Write to support@beatgaler.com if you need your files now." };
    case "DISPUTED": return { title: "Downloads are paused", text: "This payment is being disputed. Your files come back if the payment stands." };
    case "REFUNDED": return { title: "Refunded", text: "The payment was returned, so this license has ended." };
    case "REVOKED": if (order.delivered) return { title: "This license has ended", text: "The payment was reversed." };
      return { title: "This sale couldn't be completed", text: `${order.countryMismatch ? OTHER_COUNTRY : ""}${order.refund ? REFUND[order.refund] : "The payment was reversed."}` };
    case "EXPIRED": return { title: "This payment wasn't completed", text: `${order.countryMismatch ? OTHER_COUNTRY : ""}${order.refund ? REFUND[order.refund] : "You weren't charged."}` };
  }
}

export function OrderPage({ token, client, files, canceled }: { token: string; client: Pick<StoreClient, "openOrder" | "payOrder" | "paymentStatus">; files: OrderFiles; /** Back from the payment page without paying. */ canceled: boolean }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [failed, setFailed] = useState<"gone" | "failed" | null>(null);
  const [slow, setSlow] = useState(false);
  const [cover, setCover] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [payDone, setPayDone] = useState(false); // on this page: from here on the order says how it went
  const started = purchaseOfOrder(`/o/${token}`);

  useEffect(() => {
    const since = Date.now();
    let timer = 0, live = true, known = false;
    async function look() {
      let review = false;
      try {
        const { order: found } = await client.openOrder(token);
        if (!live) return;
        known = true;
        setOrder(found);
        review = found.review === true;
        if (found.pay && !payDone) return; // its form follows the payment
        if (!(found.status === "PENDING" && (!canceled || found.review)) && !(found.status === "PAID" && !found.delivered)) return;
      } catch (error) {
        if (!live) return;
        if (isStoreNotFound(error)) return setFailed("gone");
        if (!known) return setFailed("failed"); // while it is being confirmed, a lost answer is only asked again
      }
      const elapsed = Date.now() - since;
      setSlow(elapsed > SLOW_MS);
      timer = window.setTimeout(look, review ? REVIEW_POLL_MS : pollDelay(elapsed));
    }
    void look();
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, token, canceled, payDone]);

  const ready = order?.status === "PAID" && order.available;
  const hasCover = ready && order.files.some(file => file.slot === "ARTWORK");
  useEffect(() => { if (hasCover) void files.cover().then(setCover, () => {}); }, [hasCover, files]);
  useEffect(() => { document.title = ready ? "Your files are ready — BeatGaler" : "Your purchase — BeatGaler"; }, [ready]);

  if (failed === "gone") return <ShareGone text="This link isn't available." />;
  if (failed) return <ShareGone text="Couldn't open your purchase." onRetry={() => window.location.reload()} />;
  if (!order) return <ShareSkeleton kind="link" />;

  const { beatId, tier, seller: { handle } } = order;
  const beatPath = buyPath({ handle, beatId, tier });
  if (order.status === "PENDING" && canceled && !order.review) return <Shell>
    <Head title="Payment canceled" text="You weren't charged." />
    <div className="bgb-order-acts">
      {started && <Button variant="primary" size={48} onClick={() => window.location.assign(started.checkoutUrl)}>Continue to payment</Button>}
      <a className="bg-btn" data-size="48" data-variant={started ? undefined : "primary"} href={beatPath}>{started ? "Choose another license" : "Back to the beat"}</a>
    </div>
  </Shell>;

  if (order.status === "PENDING" && order.pay && order.tax && !payDone) return <Shell>
    <Head title="Pay for your license" text={`${order.beatName} · ${order.licenseName} license`} />
    <Suspense fallback={null}><CardPayment bill={{ priceMinor: order.amountMinor, taxName: order.tax.name, rateBps: order.tax.rateBps, taxMinor: order.tax.taxMinor, country: order.tax.country }} seller={order.seller.name}
      publishableKey={order.pay.publishableKey} api={{ pay: cardId => client.payOrder(token, cardId), resume: () => client.paymentStatus(token) }} onDone={() => setPayDone(true)} /></Suspense>
  </Shell>;

  if (reading) return <Shell reading>
    <div className="bgb-order-bar"><Button variant="bare" size={36} icon="back" label="Back to your files" onClick={() => setReading(false)} /><h1>{order.licenseName} license</h1></div>
    <LicenseText text={order.terms.text} saveAs={`${order.beatName} - ${order.licenseName} license`} />
  </Shell>;

  const wait = standing(order, slow);
  const paid = !["PENDING", "EXPIRED"].includes(order.status) && !(order.status === "REVOKED" && !order.delivered);
  return <Shell>
    {wait ? <Head title={wait.title} text={wait.text} busy={wait.busy} /> : <Head title="Purchased" text="Your files are ready." cover={cover} />}
    <p className="bgb-order-what"><b>{order.beatName}</b><span>{order.licenseName} license · {money(order.amountMinor)}{order.tax && ` + ${money(order.tax.taxMinor)} ${order.tax.name}`} · <a href={`/${handle}`}>@{handle}</a></span>{order.license.samples && <span>Contains uncleared samples</span>}</p>
    {ready && insideApp() && <InsideApp />}
    {paid && <List>
      {ready && order.files.filter(file => file.slot !== "ARTWORK").map(file => <FileRow key={file.slot} file={file} save={progress => files.save(order, file, progress)} />)}
      <Row large hover={false} title="License" note={`Your contract with @${handle}`} end={<Button size={36} onClick={() => setReading(true)}>Read</Button>} />
    </List>}
    {!paid && order.status !== "PENDING" && <div className="bgb-order-acts"><a className="bg-btn" data-variant="primary" data-size="48" href={beatPath}>Back to the beat</a></div>}
    {ready && (order.claimed || started?.account
      ? <div className="bgb-order-keep"><div><b>It's in your Gallery</b><small>Play it whenever you want.</small></div><a className="bg-btn" href="/gallery">Open</a></div>
      : <div className="bgb-order-keep"><div><b>Keep it in your Gallery</b><small>Free. Play it whenever you want.</small></div><a className="bg-btn" data-size="36" href={`/save#order=${token}`}>Save</a></div>)}
    {ready && <p className="bgb-order-fine">This link is also in your email. Keep it private: it opens your files.</p>}
  </Shell>;
}

const Shell = ({ reading, children }: { reading?: boolean; children: ReactNode }) => <main className="sm bg-root bgb-order" data-reading={reading ? "" : undefined}><ShareBrand /><div className="bgb-order-body">{children}</div></main>;

function Head({ title, text, cover, busy }: { title: string; text: string; cover?: string | null; busy?: boolean }) {
  return <header className="bgb-order-head">
    {cover && <img src={cover} alt="" />}
    {busy && <i className="sm-spin" aria-hidden="true" />}
    <h1 role="status">{title}</h1>
    <p>{text}</p>
  </header>;
}

function FileRow({ file, save }: { file: OrderFile; save: (onProgress: (done: number) => void) => Promise<void> }) {
  const [state, setState] = useState<{ done?: number; saved?: true; failed?: true }>({});
  const busy = state.done !== undefined;
  const download = useCallback(() => {
    setState({ done: 0 });
    save(done => setState({ done })).then(() => setState({ saved: true }), () => setState({ failed: true }));
  }, [save]);
  const large = file.plainSize > LARGE_BYTES && window.matchMedia?.("(pointer: coarse)").matches;
  const note = busy ? `Downloading… ${Math.round(state.done! * 100)}%` : state.failed ? "The download stopped. Try again." : state.saved ? "Saved to your downloads" : `${sizeOf(file.plainSize)}${large ? " · best on a computer" : ""}`;
  return <Row large wrap hover={false} title={kindOf(file)} note={<span role={busy || state.failed || state.saved ? "status" : undefined}>{note}</span>}
    end={<Button size={36} icon="download" disabled={busy} aria-label={`Download ${kindOf(file)}`} onClick={download}>Download</Button>} />;
}

function InsideApp() {
  const [copied, setCopied] = useState(false);
  return <div className="bgb-order-keep" data-tone="warn"><div><b>Open this page in your browser</b><small>This app can't save files. Copy the link and paste it in Safari or Chrome.</small></div>
    <Button size={36} onClick={async () => { if (await copyText(window.location.origin + window.location.pathname)) setCopied(true); }}>{copied ? "Copied" : "Copy link"}</Button></div>;
}

/** Called by the light entry (src/share/main.tsx) for `/o/<token>`. */
export function startOrderPage(container: HTMLElement, token: string, runtime: ShareTransportRuntime): void {
  const canceled = new URLSearchParams(window.location.search).get("canceled") === "1";
  createRoot(container).render(<OrderPage token={token} client={storeClient} files={createOrderFiles({ token, client: storeClient, runtime })} canceled={canceled} />);
}
