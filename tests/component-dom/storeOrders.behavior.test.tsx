// @vitest-environment jsdom
// Después de pagar: la página del pedido (/o/<token>), guardar la compra en una cuenta y las compras dentro de la Gallery («Licensed» y su
// contrato). El Cloud es un doble del contrato de la tienda; los archivos, uno que no toca la red.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberPurchase, markAccountPurchases } from "../../src/features/store/buy/startedPurchase";
import { ClaimOrder } from "../../src/features/store/orders/ClaimOrder";
import { LicenseText } from "../../src/features/store/orders/LicenseText";
import { OrderPage } from "../../src/features/store/orders/OrderPage";
import { LicensedMark, PurchasedLicense } from "../../src/features/store/orders/Purchased";
import { createPurchases, purchases, type PurchasesApi } from "../../src/features/store/orders/purchases";
import { openPurchase, usePurchasesInGallery } from "../../src/features/store/orders/usePurchasesInGallery";
import { inboxRow } from "../../src/features/social/inbox/inboxRows";
import type { MyOrder } from "../../src/features/store/buyerApi";
import type { Order, StoreClient } from "../../src/features/store/storeClient";
import { ShareApiError } from "../../src/share/shareApi";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";
const FILES: Order["files"] = [
  { slot: "MASTER", role: "MASTER", filename: "Night Drive.mp3", mime: null, plainSize: 8 * 1024 ** 2 },
  { slot: "FILES:0", role: "WAV", filename: "Night Drive.wav", mime: null, plainSize: 40 * 1024 ** 2 },
  { slot: "ARTWORK", role: "ARTWORK", filename: "cover.jpg", mime: "image/jpeg", plainSize: 9_000 },
];
const order = (over: Partial<Order> = {}): Order => ({
  orderId: "o1", status: "PAID", delivered: true, available: true, beatId: "b1", beatName: "Night Drive", bpm: 92, key: "D minor", tier: "PREMIUM", licenseName: "Premium", amountMinor: 4900,
  seller: { handle: "maya", name: "Maya Sample" }, claimed: false, license: { samples: false }, terms: { text: "# Beat License Agreement" }, files: FILES, ...over,
});
const pending = order({ status: "PENDING", delivered: false, available: false, files: [] });
const notFound = () => new ShareApiError(404, "NOT_FOUND", null, {});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", `/o/${TOKEN}`);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); purchases.open(null); sessionStorage.clear(); localStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const draw = (view: ReactElement) => act(async () => { root.render(view); });
const page = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === label);
const press = (label: string) => act(async () => { button(label)!.click(); });
const link = (text: string) => [...document.querySelectorAll("a")].find(item => item.textContent === text)?.getAttribute("href");

async function open(answers: (Order | Error)[], { canceled = false, paymentStatus = vi.fn(), payOrder = vi.fn(), save = vi.fn(async (_order: Order, _file: unknown, _progress: (done: number) => void) => {}) } = {}) {
  const openOrder = vi.fn(async (_token: string) => {
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next instanceof Error) throw next;
    return { order: next };
  });
  await draw(<OrderPage token={TOKEN} client={{ openOrder, paymentStatus, payOrder }} files={{ cover: async () => "blob:cover", save }} canceled={canceled} />);
  return { openOrder, save };
}

it("an order of a beat with uncleared samples keeps saying it; one without them doesn't", async () => {
  await open([order({ license: { samples: true } })]);
  expect(page()).toContain("Contains uncleared samples");
  act(() => root.unmount()); root = createRoot(host);
  await open([order()]);
  expect(page()).not.toContain("samples");
});

it("a paid order: its files, its contract and the way to keep it in an account, without asking for one", async () => {
  await open([order()]);
  expect(host.querySelector("h1")!.textContent).toBe("Purchased");
  expect(page()).toContain("Your files are ready.");
  expect([button("Download MP3"), button("Download WAV")].every(Boolean)).toBe(true);
  expect(host.querySelectorAll('[aria-label^="Download"]')).toHaveLength(2); // the cover is not a file to download
  expect(host.querySelector("header img")!.getAttribute("src")).toBe("blob:cover");
  expect(link("Save")).toBe(`/save#order=${TOKEN}`);
  await press("Read");
  expect(host.querySelector(".bgb-license h3")!.textContent).toBe("Beat License Agreement");
  await press("Back to your files");
  expect(button("Download MP3")).toBeTruthy();
});

it("while the payment is being confirmed it waits, survives a lost answer and turns into the files on its own", async () => {
  vi.useFakeTimers();
  const { openOrder } = await open([pending, new Error("offline"), order({ delivered: false, available: false, files: [] }), order()]);
  expect(page()).toContain("Confirming your payment…");
  expect(button("Download MP3")).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(page()).toContain("Confirming your payment…");
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(page()).toContain("Paid. Preparing your files…");
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(page()).toContain("Your files are ready.");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(openOrder).toHaveBeenCalledTimes(4); // ready: it stops asking
});

it("a confirmation that takes long says the page can be closed", async () => {
  vi.useFakeTimers();
  await open([pending]);
  expect(page()).not.toContain("You can close this page");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(page()).toContain("You can close this page");
});

it("an order with a tax is paid on its own page: it doesn't ask by itself while paying, and when it is paid the files show up", async () => {
  vi.useFakeTimers();
  const tax = { name: "VAT", country: "DE", rateBps: 1900, taxMinor: 931 };
  const paymentStatus = vi.fn().mockResolvedValueOnce({ status: "WAITING", problem: null, action: null }).mockResolvedValue({ status: "PAID", problem: null, action: null });
  const { openOrder } = await open([{ ...pending, tax, pay: { publishableKey: "pk_test_1" } }, { ...pending, tax }, order({ tax })], { paymentStatus });
  await vi.waitFor(() => expect(document.querySelector(".bgb-bill")).toBeTruthy());
  expect([host.querySelector("h1")!.textContent, page().includes("Total$58.31"), openOrder.mock.calls.length]).toEqual(["Pay for your license", true, 1]);
  expect(paymentStatus).toHaveBeenCalledWith(TOKEN);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(host.querySelector("h1")!.textContent).toBe("Confirming your payment…"); // paid, and not on the order yet
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(page()).toContain("Your files are ready.");
  expect(page()).toContain("Premium license · $49 + $9.31 VAT");
});

it("paid from another country with a tax: it says why, that the money comes back, and the way to start again", async () => {
  await open([order({ status: "REVOKED", available: false, delivered: false, files: [], countryMismatch: true, refund: "BACK" })]);
  expect(host.querySelector("h1")!.textContent).toBe("This sale couldn't be completed");
  expect(page()).toContain("choose the country where you live. We're returning your payment.");
  expect([link("Back to the beat"), button("Read")]).toEqual(["/maya/b/b1?buy=PREMIUM", undefined]);
  act(() => root.unmount()); root = createRoot(host);
  await open([order({ status: "EXPIRED", available: false, delivered: false, files: [], countryMismatch: true })]);
  expect(page()).toContain("choose the country where you live. You weren't charged.");
});

it.each([
  ["REVOKED", "SELLER", "The producer has to return your payment in PayPal."], ["REVOKED", "DONE", "Your payment was returned."], ["REVOKED", undefined, "The payment was reversed."],
  ["EXPIRED", "SELLER", "The producer has to return your payment in PayPal."], ["EXPIRED", "BACK", "We're returning your payment."], ["EXPIRED", "UNKNOWN", "If you see a charge, write to"],
] as const)("a sale that couldn't be (%s, money %s) says only what happens with the money", async (status, refund, text) => {
  await open([order({ status, available: false, delivered: false, files: [], refund })]);
  expect(page()).toContain(text);
  expect(page()).not.toContain("You weren't charged");
});

it("a payment in review: it says so, without hurry, and the files show up when it clears", async () => {
  vi.useFakeTimers();
  const { openOrder } = await open([{ ...pending, review: true }, order()], { canceled: true }); // even in the tab where it was canceled first
  expect(host.querySelector("h1")!.textContent).toBe("Your payment is in review");
  expect(page()).toContain("We'll email you the link");
  await act(async () => { await vi.advanceTimersByTimeAsync(50_000); });
  expect(openOrder).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(host.querySelector("h1")!.textContent).toBe("Purchased");
});

it("a canceled payment: nothing charged, the same payment or another license; from another tab, only the way back to the beat", async () => {
  rememberPurchase({ orderPath: `/o/${TOKEN}`, checkoutUrl: "https://pay.example.test/s", handle: "maya", beatId: "b1", tier: "PREMIUM", files: ["MP3", "WAV"], samples: false, account: false });
  await open([pending], { canceled: true });
  expect(page()).toContain("You weren't charged.");
  expect(button("Continue to payment")).toBeTruthy();
  expect(link("Choose another license")).toBe("/maya/b/b1?buy=PREMIUM");
  sessionStorage.clear();
  act(() => root.unmount());
  root = createRoot(host);
  await open([pending], { canceled: true });
  expect(button("Continue to payment")).toBeUndefined();
  expect(link("Back to the beat")).toBe("/maya/b/b1?buy=PREMIUM");
});

it("canceled=1 left in the address of an order that was paid after all shows the files", async () => {
  await open([order()], { canceled: true });
  expect(page()).toContain("Your files are ready.");
});

it.each([
  [{ status: "DISPUTED" }, "Downloads are paused"], [{ status: "REFUNDED" }, "Refunded"], [{ status: "REVOKED" }, "This license has ended"],
  [{ status: "PAID", available: false }, "Downloads are paused"],
] as const)("an order that is %o gives no files, but its contract can still be read", async (over, title) => {
  await open([order({ available: false, files: [], ...over })]);
  expect(host.querySelector("h1")!.textContent).toBe(title);
  expect(host.querySelector('[aria-label^="Download"]')).toBeNull();
  expect(button("Read")).toBeTruthy();
  expect(link("Save")).toBeUndefined();
});

it("an expired payment and an address that does not exist", async () => {
  await open([order({ status: "EXPIRED", available: false, delivered: false, files: [] })]);
  expect(page()).toContain("This payment wasn't completed");
  expect(button("Read")).toBeUndefined();
  act(() => root.unmount());
  root = createRoot(host);
  await open([notFound()]);
  expect(page()).toContain("This link isn't available.");
});

it("a download shows how far it goes, can fail and be tried again", async () => {
  let progress = (_done: number) => {}, end = () => {}, fail = () => {};
  const save = vi.fn((_order: Order, _file: unknown, onProgress: (done: number) => void) => { progress = onProgress; return new Promise<void>((resolve, reject) => { end = resolve; fail = () => reject(new Error("lost")); }); });
  await open([order()], { save });
  await press("Download WAV");
  act(() => progress(.5));
  expect(page()).toContain("Downloading… 50%");
  expect(button("Download WAV")!.disabled).toBe(true);
  expect(button("Download MP3")!.disabled).toBe(false);
  await act(async () => fail());
  expect(page()).toContain("The download stopped. Try again.");
  await press("Download WAV");
  await act(async () => end());
  expect(page()).toContain("Saved to your downloads");
  expect(save.mock.calls[1][1]).toBe(FILES[1]);
});

it("inside Instagram, where nothing can be saved, it says to open the page in the browser", async () => {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone) Instagram 350.0", language: "en-US" });
  await open([order()]);
  expect(page()).toContain("Open this page in your browser");
});

it("bought with an account, or already kept in one, it points to the Gallery instead of offering to save it", async () => {
  await open([order({ claimed: true })]);
  expect(link("Open")).toBe("/gallery");
  expect(link("Save")).toBeUndefined();
});

// ---------- keeping it in an account ----------
/** The account's Cloud: its library, and what it answers to keeping the purchase. */
const library = (claim: (init?: RequestInit) => Response) => vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
  (String(url).endsWith("/orders/claim") ? claim(init) : Response.json({ authority_era: "era", authority_epoch: "7" }))));
it("«Save» puts the purchase in the account only when pressed, and opens the beat in the Gallery", async () => {
  const claim = vi.fn((_init?: RequestInit) => Response.json({ beatId: "copy 1" })), goTo = vi.fn();
  library(claim);
  await draw(<ClaimOrder token={TOKEN} onClose={vi.fn()} client={{ openOrder: async () => ({ order: order() }) }} open={goTo} />);
  expect(page()).toContain("“Night Drive” with its files and your Premium license.");
  expect(claim).not.toHaveBeenCalled();
  await press("Save");
  const sent = claim.mock.calls[0][0]!;
  expect(JSON.parse(String(sent.body))).toEqual({ token: TOKEN });
  expect(Object.fromEntries(new Headers(sent.headers))).toMatchObject({ "x-catalog-era": "era", "x-catalog-epoch": "7" });
  expect(goTo).toHaveBeenCalledWith("/gallery#copy=copy%201");
});

it("a purchase already in someone else's account is explained and can not be taken", async () => {
  library(() => Response.json({ code: "NOT_FOUND" }, { status: 404 }));
  const goTo = vi.fn();
  await draw(<ClaimOrder token={TOKEN} onClose={vi.fn()} client={{ openOrder: async () => ({ order: order() }) }} open={goTo} />);
  await press("Save");
  expect(page()).toContain("This purchase is already in another account.");
  expect(goTo).not.toHaveBeenCalled();
});

// ---------- in the Gallery ----------
const mine = (over: Partial<MyOrder> = {}): MyOrder => ({ orderId: "o1", status: "PAID", beatId: "b1", beatName: "Night Drive", tier: "PREMIUM", delivered: true, copyBeatId: null, orderPath: `/o/${TOKEN}`, ...over });
const account = (orders: MyOrder[], claim = vi.fn(async (_token: string) => "copy-1")) => ({ myOrders: vi.fn(async () => orders), claim, license: vi.fn(async () => "") }) satisfies PurchasesApi;
const opened = (api: PurchasesApi) => { const purchases = createPurchases(); purchases.open(api); return purchases; };

it("brings to the library what was paid and is missing, once; what was refunded or is still pending is not touched", async () => {
  const api = account([mine(), mine({ orderId: "o2", copyBeatId: "copy-2" }), mine({ orderId: "o3", status: "REFUNDED" }), mine({ orderId: "o4", status: "PENDING", delivered: false })]);
  const purchases = opened(api);
  expect((await purchases.bring()).map(item => item.orderId)).toEqual(["o1"]);
  expect(api.claim).toHaveBeenCalledTimes(1);
  expect(await purchases.bring()).toEqual([]);
  expect(api.myOrders).toHaveBeenCalledTimes(1);
  expect(purchases.of("copy-1")?.orderId).toBe("o1");
  expect(purchases.of("copy-2")?.tier).toBe("PREMIUM");
});

it("a purchase that can't be brought now waits for the next visit and does not stop the others", async () => {
  const claim = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("copy-2");
  const other = "ZbCdEfGhIjKlMnOpQrStUv";
  const purchases = opened(account([mine(), mine({ orderId: "o2", orderPath: `/o/${other}` })], claim));
  expect((await purchases.bring()).map(item => item.orderId)).toEqual(["o2"]);
  expect((await purchases.bring()).map(item => item.orderId)).toEqual(["o1"]);
});

it("a copy whose license ended is not marked; the purchases of an account end with it, also what it was still waiting for", async () => {
  const ended = opened(account([mine({ status: "REFUNDED", copyBeatId: "copy-1" })]));
  await ended.look();
  expect(ended.of("copy-1")).toBeUndefined();
  let answer = (_orders: MyOrder[]) => {};
  const slow = { ...account([]), myOrders: () => new Promise<MyOrder[]>(resolve => { answer = resolve; }) };
  const purchases = opened(slow), waiting = purchases.look();
  purchases.open(account([]));
  answer([mine({ copyBeatId: "copy-1" })]);
  await waiting;
  expect(purchases.of("copy-1")).toBeUndefined();
  await purchases.look();
  expect(purchases.of("copy-1")).toBeUndefined();
});

it("a bought copy says «Licensed» on its card and opens its contract; any other beat asks nothing", async () => {
  const api = { ...account([mine({ copyBeatId: "copy-1" })]), license: vi.fn(async () => "# Your contract") };
  purchases.open(api);
  await draw(<LicensedMark beat={{ id: "own" }} />);
  expect(api.myOrders).not.toHaveBeenCalled();
  await draw(<><LicensedMark beat={{ id: "copy-1", copy: {} }} /><i id="saved"><LicensedMark beat={{ id: "copy-9", copy: {} }} /></i><PurchasedLicense beatId="copy-1" /></>);
  expect(host.querySelector(".bgb-licensed")!.textContent).toBe("Licensed");
  expect(host.querySelector("#saved")!.textContent).toBe("");
  expect(page()).toContain("Premium license");
  expect(link("All files")).toBe(`/o/${TOKEN}`);
  await press("Contract");
  expect(api.license).toHaveBeenCalledWith("o1");
  expect(document.querySelector(".bgb-license h3")!.textContent).toBe("Your contract");
  expect(api.myOrders).toHaveBeenCalledTimes(1);
});

it("the Gallery brings the purchases of this browser's account at opening and opens the one asked from the Inbox; without a store, nothing", async () => {
  const refresh = vi.fn(), notify = vi.fn(), getBeat = vi.fn(async () => { throw new Error("only the request matters here"); });
  const api = account([mine()]);
  const Gallery = ({ on }: { on: boolean }) => { usePurchasesInGallery({ api: on ? api : null, mutations: { getBeat } as never, setDrawer: vi.fn(), refresh, notify }); return null; };
  await draw(<Gallery on />);
  expect(api.myOrders).not.toHaveBeenCalled(); // nothing bought here with an account: not even a question
  markAccountPurchases();
  await draw(<Gallery on={false} />);
  await act(async () => openPurchase("o1"));
  expect(api.myOrders).not.toHaveBeenCalled();
  await draw(<Gallery on />);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ text: "“Night Drive” is in your Gallery" })));
  expect(refresh).toHaveBeenCalled();
  await act(async () => openPurchase("o1"));
  await vi.waitFor(() => expect(getBeat).toHaveBeenCalledWith("copy-1"));
});

it("the Inbox says what was bought and leads to it; a notice without its order says nothing", () => {
  const notice = (subject: Record<string, unknown>) => ({ seq: 1, kind: "PURCHASE_READY", unread: true, actor: null, count: 1, actions: [], createdAt: "2026-12-24T00:00:00Z", updatedAt: "2026-12-24T00:00:00Z", subject }) as unknown as Notification;
  const now = Date.parse("2026-12-24T01:00:00Z");
  expect(inboxRow(notice({ orderId: "o1", name: "Night Drive", tier: "PREMIUM" }), now)).toMatchObject({ title: ["You bought ", { bold: "Night Drive" }], note: "Premium license · Your files are ready", orderId: "o1" });
  expect(inboxRow(notice({ name: "Night Drive" }), now)).toBeNull();
});

// ---------- the contract ----------
it("the contract is drawn as text: what is not in its small format never becomes HTML or a link of another kind", async () => {
  await draw(<LicenseText text={"## Limits\n\n| **Beat** | <img src=x onerror=alert(1)> |\n|---|---|\n\n- One\n- [bad](javascript:alert(1)) and [good](https://example.com/a)"} />);
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector("td + td")!.textContent).toBe("<img src=x onerror=alert(1)>");
  expect([...host.querySelectorAll("a")].map(item => item.getAttribute("href"))).toEqual(["https://example.com/a"]);
  expect(host.querySelectorAll("li")).toHaveLength(2);
});
