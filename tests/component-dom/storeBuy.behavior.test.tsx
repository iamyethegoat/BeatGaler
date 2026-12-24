// @vitest-environment jsdom
// Comprar un beat en un perfil público: los precios de las tarjetas, la hoja de licencias y lo que se manda al pagar. El Cloud es un doble del
// contrato de la tienda (docs/plans/tienda/CONTRATO.md); la página de pago, una función que apunta a dónde se iría.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BeatPrice, BeatStore, BuyBeat } from "../../src/features/store/buy/BeatStore";
import LicenseSheet from "../../src/features/store/buy/LicenseSheet";
import { createBuyerApi } from "../../src/features/store/buyerApi";
import { guessCountry } from "../../src/features/store/countries";
import { money, type LicenseTier } from "../../src/features/store/licenses";
import { hasAccountPurchases, isPaymentUrl, purchaseOfOrder } from "../../src/features/store/buy/startedPurchase";
import { createStoreClient, orderToken, type License, type StoreClient } from "../../src/features/store/storeClient";
import { PublicBeatGrid } from "../../src/features/profile/PublicBeatGrid";
import type { PublicBeat } from "../../src/features/profile/publicProfileApi";
import { ShareApiError } from "../../src/share/shareApi";

const beat = (beatId: string, name = beatId): PublicBeat => ({
  beatId, name, bpm: 92, key: "D minor", tags: [], color: null, color2: null, artwork: null, publishedOn: "2026-12-16", price: null, owner: { handle: "maya" },
});
const license = (tier: LicenseTier, name: string, priceMinor: number, more: Partial<License> = {}): License => ({
  tier, name, priceMinor, files: ["MP3"], term: "10 years",
  limits: { audioStreams: 100_000, sales: 2_000, musicVideos: 1, videoStreams: 0, exclusive: false }, ...more,
});
const EXCLUSIVE = license("EXCLUSIVE", "Exclusive", 49900, { files: ["MP3", "WAV", "STEMS", "PROJECT"], limits: { audioStreams: null, sales: null, musicVideos: null, videoStreams: null, exclusive: true } });
const OFFER = {
  beatId: "b1", name: "Night Drive", seller: { handle: "maya", name: "Maya Sample" }, soldExclusive: false, samples: false, termsVersion: "v2", buyerCountries: ["US", "MX"], europeCountries: [] as string[], priorLicenses: 2,
  licenses: [license("BASIC", "Basic", 2900), license("PREMIUM", "Premium", 4950, { files: ["MP3", "WAV"] }), EXCLUSIVE],
};
const PAY = "https://pay.example.test/session", TOKEN = "AbCdEfGhIjKlMnOpQrStUv";
const refused = (status: number, code: string, detail: Record<string, unknown> = {}) => new ShareApiError(status, code, null, detail);

function cloud(over: Partial<Record<keyof StoreClient, unknown>> = {}) {
  return {
    prices: vi.fn(async () => ({ prices: { b1: { fromMinor: 2900, soldExclusive: false }, b2: { fromMinor: null, soldExclusive: true } } })),
    offer: vi.fn(async () => OFFER),
    terms: vi.fn(async () => ({ text: "# Beat License Agreement\n\nOne **new** song." })),
    checkout: vi.fn(async () => ({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` })),
    ...over,
  } as unknown as StoreClient & Record<"prices" | "offer" | "terms" | "checkout", ReturnType<typeof vi.fn>>;
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/maya");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); sessionStorage.clear(); localStorage.clear(); vi.unstubAllGlobals(); });

const draw = (view: ReactElement) => act(async () => { root.render(view); });
const button = (label: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => {
  const text = item.getAttribute("aria-label") ?? item.textContent ?? "";
  return typeof label === "string" ? text === label : label.test(text);
});
const press = (label: string | RegExp) => act(async () => { button(label)!.click(); });
const field = (name: string) => document.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)!;
const write = (name: string, value: string) => act(async () => {
  const input = field(name), select = input instanceof HTMLSelectElement;
  Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
});
const alertText = () => document.querySelector('.bgb-pay [role="alert"]')?.textContent;
const page = () => document.body.textContent ?? "";

const shelf = (client: StoreClient, { on = true, isOwner = false, beats = [beat("b1", "Night Drive"), beat("b2", "Fable"), beat("b3", "Kairo")], open }: { on?: boolean; isOwner?: boolean; beats?: PublicBeat[]; open?: PublicBeat } = {}) =>
  <BeatStore open={on} handle="maya" isOwner={isOwner} signedIn={false} coverOf={() => undefined} beat={open} client={client}>
    {beats.map(item => <article key={item.beatId} id={item.beatId}><BeatPrice beat={item} /></article>)}
    {open && <section id="object"><BuyBeat beat={open} /></section>}
  </BeatStore>;
const cardText = (id: string) => document.querySelector(`#${id}`)!.textContent;

it("asks for the prices of a page once, together, and only the beats for sale show something", async () => {
  const client = cloud();
  await draw(shelf(client));
  expect(client.prices).toHaveBeenCalledTimes(1);
  expect(client.prices).toHaveBeenCalledWith("maya", ["b1", "b2", "b3"]);
  expect(cardText("b1")).toBe("from $29");
  expect(cardText("b2")).toBe("Sold exclusive");
  expect(document.querySelector("#b2 button")).toBeNull();
  expect(cardText("b3")).toBe("");
});

it("where the server does not announce the store nothing shows, the beat's window and ?buy included, and nothing is asked", async () => {
  window.history.replaceState(null, "", "/maya/b/b1?buy=PREMIUM");
  const client = cloud();
  await draw(shelf(client, { on: false, open: beat("b1") }));
  expect(host.textContent).toBe("");
  expect(document.querySelector("button")).toBeNull();
  expect(client.prices).not.toHaveBeenCalled();
  expect(client.offer).not.toHaveBeenCalled();
});

it("a folder's rows say the price too, and pressing it buys instead of playing", async () => {
  const onPlay = vi.fn(), client = cloud();
  await draw(<BeatStore open handle="maya" isOwner={false} signedIn={false} coverOf={() => undefined} client={client}>
    <PublicBeatGrid list folders={[]} beats={[beat("b1", "Night Drive"), beat("b3", "Kairo")]} actions={{ signedIn: false, onPlay }} isOwner={false} onFolder={vi.fn()} onOpen={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} />
  </BeatStore>);
  expect([...document.querySelectorAll(".bg-row small")].map(item => item.textContent)).toEqual(["from $2992 BPM · Dm", "92 BPM · Dm"]);
  await press("Buy Night Drive, from $29");
  await vi.waitFor(() => expect(client.offer).toHaveBeenCalledWith("maya", "b1"));
  expect(onPlay).not.toHaveBeenCalled();
});

it("on your own profile the price is only told: there is nothing to press", async () => {
  await draw(shelf(cloud(), { isOwner: true, open: beat("b1", "Night Drive") }));
  expect(cardText("b1")).toBe("from $29");
  expect(document.querySelector("#object")!.textContent).toBe("from $29");
  expect(host.querySelector("button")).toBeNull();
});

it("the price of a card and «Buy» of the beat's window open its licenses", async () => {
  const client = cloud();
  await draw(shelf(client, { open: beat("b1", "Night Drive") }));
  expect(button("Buy from $29")).toBeTruthy();
  await press("Buy Night Drive, from $29");
  await vi.waitFor(() => expect(document.querySelectorAll(".bgb-tiers button")).toHaveLength(3));
  expect(client.offer).toHaveBeenCalledWith("maya", "b1");
});

it("coming back from the payment page (?buy=PREMIUM) opens the beat with that license chosen", async () => {
  window.history.replaceState(null, "", "/maya/b/b1?buy=PREMIUM");
  await draw(shelf(cloud(), { open: beat("b1", "Night Drive") }));
  await vi.waitFor(() => expect(button("Pay $49.50")).toBeTruthy());
  await press("Close");
  expect(window.location.pathname + window.location.search).toBe("/maya/b/b1");
});

// ---------- the sheet ----------
async function sheet(over: Partial<Record<keyof StoreClient, unknown>> = {}, { signedIn = false, tier }: { signedIn?: boolean; tier?: LicenseTier } = {}) {
  const client = cloud(over), leave = vi.fn(), buyer = { checkout: vi.fn(client.checkout as never) };
  await draw(<LicenseSheet client={client} buyer={buyer as never} handle="maya" beat={beat("b1", "Night Drive")} tier={tier} signedIn={signedIn} onClose={vi.fn()} leave={leave} />);
  return { client, buyer, leave };
}
async function fillIn({ email = true } = {}) {
  await write("legalName", " Sam Sample ");
  if (email) await write("email", "sam@example.com");
  await write("country", "US");
  await act(async () => { (field("accept") as HTMLInputElement).click(); });
}

it("compares the licenses at a glance: files, limits and price; and the exclusive says what it is", async () => {
  await sheet();
  const rows = [...document.querySelectorAll(".bgb-tiers button")].map(item => item.textContent);
  expect(rows).toEqual(["Basic$29MP3100K streams · 2K sales · 1 video", "Premium$49.50MP3, WAV100K streams · 2K sales · 1 video", "Exclusive$499MP3, WAV, stems, projectNo limits, and nobody else can buy it"]);
});

it("without an account: sends what the buyer saw and wrote, remembers the purchase and leaves for the payment page", async () => {
  const { client, buyer, leave } = await sheet({}, { tier: "PREMIUM" });
  await fillIn();
  await press("Pay $49.50");
  expect(client.checkout).toHaveBeenCalledWith({ handle: "maya", beatId: "b1", tier: "PREMIUM", priceMinor: 4950, files: ["MP3", "WAV"], samples: false, termsVersion: "v2", legalName: "Sam Sample", country: "US", email: "sam@example.com" });
  expect(buyer.checkout).not.toHaveBeenCalled();
  expect(leave).toHaveBeenCalledWith(PAY);
  expect(purchaseOfOrder(`/o/${TOKEN}`)).toMatchObject({ beatId: "b1", tier: "PREMIUM", account: false });
  expect(hasAccountPurchases()).toBe(false);
  expect(window.location.search).toBe("?buy=PREMIUM"); // the browser's Back finds this license
  expect(button("Opening payment…")!.disabled).toBe(true);
});

it("with an account there is one field less, and the Gallery will know there is a purchase to bring", async () => {
  const { buyer } = await sheet({}, { signedIn: true, tier: "BASIC" });
  expect(field("email")).toBeNull();
  await fillIn({ email: false });
  await press("Pay $29");
  expect(buyer.checkout.mock.calls[0]).toEqual([expect.not.objectContaining({ email: expect.anything() })]);
  expect(hasAccountPurchases()).toBe(true);
});

it("what is missing is said one thing at a time, with the cursor on it, and nothing is sent", async () => {
  const { client } = await sheet({}, { tier: "BASIC" });
  await write("country", "US");
  await press("Pay $29");
  expect(alertText()).toMatch(/full legal name/);
  expect(document.activeElement).toBe(field("legalName"));
  await write("legalName", "Sam Sample");
  await press("Pay $29");
  expect(alertText()).toMatch(/email/);
  await write("email", "sam@example.com");
  await press("Pay $29");
  expect(alertText()).toMatch(/Tick the box/);
  expect(client.checkout).not.toHaveBeenCalled();
});

it("a country where the store is not open says so and does not let pay", async () => {
  await sheet({}, { tier: "BASIC" });
  await write("country", "JP");
  expect(page()).toContain("This beat isn't sold in your country yet.");
  expect(button("Pay $29")!.disabled).toBe(true);
  await write("country", "MX");
  expect(button("Pay $29")!.disabled).toBe(false);
});

const EUROPE = { ...OFFER, europeCountries: ["DE", "GB"] };
it("in Europe the price goes without VAT, the 14 days are given up in their own box, and Exclusive is not sold", async () => {
  const { client, leave } = await sheet({ offer: vi.fn(async () => EUROPE) }, { tier: "BASIC" });
  await fillIn();
  expect([Boolean(field("withdrawal")), Boolean(button("Pay $29"))]).toEqual([false, true]);
  await write("country", "DE");
  expect(page()).toContain("You'll see the total with VAT before you pay.");
  await press("Pay $29 + VAT");
  expect([alertText(), document.activeElement]).toEqual(["Tick the box to get your files now.", field("withdrawal")]);
  await act(async () => { (field("withdrawal") as HTMLInputElement).click(); });
  await press("Pay $29 + VAT");
  expect(client.checkout.mock.calls.map(([input]) => [input.country, input.withdrawal])).toEqual([["DE", true]]);
  expect(leave).toHaveBeenCalledWith(PAY);
});
it("Exclusive in Europe: says so and does not let pay; elsewhere it is sold as always", async () => {
  await sheet({ offer: vi.fn(async () => EUROPE) }, { tier: "EXCLUSIVE" });
  await write("country", "GB");
  expect(page()).toContain("Exclusive isn't sold in Europe yet. Choose another license.");
  expect([button("Pay $499 + VAT")!.disabled, field("withdrawal")]).toEqual([true, null]);
  await write("country", "US");
  expect(button("Pay $499")!.disabled).toBe(false);
});
it("back from a European payment page, the same order goes on in a page that works; if it can't, a new one is made", async () => {
  const NEXT = "https://pay.example.test/again";
  const payAgain = vi.fn().mockResolvedValueOnce({ checkoutUrl: NEXT, orderPath: `/o/${TOKEN}` }).mockRejectedValueOnce(refused(409, "ORDER_NOT_AVAILABLE"));
  const { client, leave } = await sheet({ offer: vi.fn(async () => EUROPE), payAgain }, { tier: "BASIC" });
  await fillIn();
  await write("country", "DE");
  await act(async () => { (field("withdrawal") as HTMLInputElement).click(); });
  const back = () => act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
  for (let i = 0; i < 3; i++) { await press("Pay $29 + VAT"); await back(); }
  expect(leave.mock.calls).toEqual([[PAY], [NEXT], [PAY]]);
  expect([payAgain.mock.calls, client.checkout.mock.calls.length]).toEqual([[[TOKEN], [TOKEN]], 2]);
  await write("legalName", "Another Name"); // another contract: another order
  await press("Pay $29 + VAT");
  expect([payAgain.mock.calls.length, client.checkout.mock.calls.length]).toEqual([2, 3]);
});

it.each([
  ["EXCLUSIVE_UNAVAILABLE", 409, {}, /Someone else is buying the exclusive/],
  ["COUNTRY_NOT_AVAILABLE", 409, { role: "BUYER" }, /isn't sold in your country/],
  ["COUNTRY_NOT_AVAILABLE", 409, { role: "SELLER" }, /This producer can't sell right now/],
  ["OWN_BEAT", 409, {}, /your own beat/],
  ["INPUT_INVALID", 400, { reason: "EMAIL" }, /Check your email/],
  ["RATE_LIMITED", 429, {}, /Wait a minute/],
  ["PAYMENT_PROVIDER_UNAVAILABLE", 502, {}, /You weren't charged/],
])("%s (%i %o) is explained and the buyer can go on", async (code, status, detail, text) => {
  const { leave } = await sheet({ checkout: vi.fn(async () => { throw refused(status, code, detail); }) }, { tier: "EXCLUSIVE" });
  await fillIn();
  await press("Pay $499");
  expect(alertText()).toMatch(text);
  expect(leave).not.toHaveBeenCalled();
  expect((field("legalName") as HTMLInputElement).value).toBe(" Sam Sample ");
});

it("a price that changed: shows the new one and asks to accept again before charging it", async () => {
  const offers = [OFFER, { ...OFFER, licenses: [license("BASIC", "Basic", 3900)] }];
  const { client } = await sheet({ offer: vi.fn(async () => offers.shift() ?? OFFER), checkout: vi.fn(async () => { throw refused(409, "PRICE_CHANGED", { priceMinor: 3900 }); }) }, { tier: "BASIC" });
  await fillIn();
  await press("Pay $29");
  expect(alertText()).toBe("The price is now $39.");
  expect(button("Pay $39")).toBeTruthy();
  await press("Pay $39");
  expect(alertText()).toMatch(/Tick the box/);
  expect(client.checkout).toHaveBeenCalledTimes(1);
});

it("the stems were taken away with the sheet open: says what it brings now, asks to accept again and sends what was seen last", async () => {
  const full = license("UNLIMITED", "Unlimited", 19900, { files: ["MP3", "WAV", "STEMS"] }), less = { ...full, files: ["MP3", "WAV"] as License["files"] };
  const offers = [{ ...OFFER, licenses: [full] }, { ...OFFER, licenses: [less] }];
  const checkout = vi.fn().mockRejectedValueOnce(refused(409, "FILES_CHANGED", { files: less.files })).mockResolvedValue({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` });
  const { leave } = await sheet({ offer: vi.fn(async () => offers.shift()), checkout }, { tier: "UNLIMITED" });
  expect(document.querySelector(".bgb-gist")!.textContent).toMatch(/^MP3, WAV, stems/);
  await fillIn();
  await press("Pay $199");
  expect(alertText()).toBe("Unlimited now brings: MP3, WAV. Accept it again to pay.");
  expect(document.querySelector(".bgb-gist")!.textContent).not.toContain("stems");
  await press("Pay $199");
  expect(checkout).toHaveBeenCalledTimes(1); // not accepted yet
  await act(async () => { (field("accept") as HTMLInputElement).click(); });
  await press("Pay $199");
  expect(checkout.mock.calls.map(([input]) => input.files)).toEqual([["MP3", "WAV", "STEMS"], ["MP3", "WAV"]]);
  expect(leave).toHaveBeenCalledWith(PAY);
});

const NOTICE = "Contains uncleared samples";
it("a beat with uncleared samples says just that, while choosing and before paying, and the server is told it was seen", async () => {
  const { client } = await sheet({ offer: vi.fn(async () => ({ ...OFFER, samples: true })) });
  expect(document.querySelector(".bgb-beat")!.textContent).toBe(`Night Drive@maya${NOTICE}`);
  await press(/^Exclusive/);
  expect(document.querySelector(".bgb-gist")!.textContent).toBe(`MP3, WAV, stems, projectNo limits, and nobody else can buy it10 years${NOTICE}`);
  expect(document.querySelector(".bgb-accept")!.textContent).not.toMatch(/samples/);
  await fillIn();
  await press("Pay $499");
  expect(client.checkout.mock.calls[0][0]).toMatchObject({ samples: true });
});

it("a beat without them says nothing about samples; if they are declared with the sheet open, it is told and accepted again", async () => {
  const offers = [OFFER, { ...OFFER, samples: true }];
  const checkout = vi.fn().mockRejectedValueOnce(refused(409, "SAMPLES_CHANGED", { samples: true })).mockResolvedValue({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` });
  const { leave } = await sheet({ offer: vi.fn(async () => offers.shift()), checkout }, { tier: "PREMIUM" });
  expect(page()).not.toContain(NOTICE);
  await fillIn();
  await press("Pay $49.50");
  expect(alertText()).toBe("This beat contains uncleared samples. Accept again to pay.");
  expect(document.querySelector(".bgb-gist")!.textContent).toContain(NOTICE);
  await press("Pay $49.50");
  expect(checkout).toHaveBeenCalledTimes(1); // not accepted yet
  await act(async () => { (field("accept") as HTMLInputElement).click(); });
  await press("Pay $49.50");
  expect(checkout.mock.calls.map(([input]) => input.samples)).toEqual([false, true]);
  expect(leave).toHaveBeenCalledWith(PAY);
});

it("a license withdrawn meanwhile goes back to the others; an exclusive sold meanwhile ends the sale", async () => {
  const less = { ...OFFER, licenses: [OFFER.licenses[0]] };
  let offers: unknown[] = [OFFER, less];
  await sheet({ offer: vi.fn(async () => offers.shift()), checkout: vi.fn(async () => { throw refused(409, "NOT_FOR_SALE"); }) }, { tier: "PREMIUM" });
  await fillIn();
  await press("Pay $49.50");
  expect(document.querySelector(".bgb")!.getAttribute("data-step")).toBe("choose");
  expect(page()).toContain("Premium isn't for sale any more. Choose another license.");
  act(() => root.unmount());
  root = createRoot(host);
  offers = [OFFER, { ...OFFER, soldExclusive: true, licenses: [] }];
  await sheet({ offer: vi.fn(async () => offers.shift()), checkout: vi.fn(async () => { throw refused(409, "SOLD_EXCLUSIVE"); }) }, { tier: "BASIC" });
  await fillIn();
  await press("Pay $29");
  expect(page()).toContain("Sold exclusive. This beat isn't for sale any more.");
  expect(button(/^Pay/)).toBeUndefined();
});

it("a session that ended asks for the email and the same purchase goes on without an account", async () => {
  const checkout = vi.fn().mockRejectedValueOnce(refused(401, "UNAUTHENTICATED")).mockResolvedValue({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` });
  const { buyer, leave } = await sheet({ checkout }, { signedIn: true, tier: "BASIC" });
  await fillIn({ email: false });
  await press("Pay $29");
  expect(alertText()).toMatch(/Your session ended/);
  await write("email", "sam@example.com");
  await press("Pay $29");
  expect(buyer.checkout).toHaveBeenCalledTimes(1);
  expect(checkout.mock.calls[1]).toEqual([expect.objectContaining({ email: "sam@example.com" })]);
  expect(leave).toHaveBeenCalledWith(PAY);
});

it("back from an exclusive's payment page, the hold is one's own: paying again returns to the same payment", async () => {
  const checkout = vi.fn().mockResolvedValueOnce({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` }).mockRejectedValue(refused(409, "EXCLUSIVE_UNAVAILABLE"));
  const { leave } = await sheet({ checkout }, { tier: "EXCLUSIVE" });
  await fillIn();
  await press("Pay $499");
  await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
  await press("Pay $499");
  expect(checkout).toHaveBeenCalledTimes(2);
  expect(leave.mock.calls).toEqual([[PAY], [PAY]]);
});

it("back from an exclusive's payment page to accept what changed, it says the hold is one's own and doesn't go back to the old payment", async () => {
  const offers = [OFFER, { ...OFFER, samples: true }];
  const checkout = vi.fn().mockResolvedValueOnce({ orderId: "o1", checkoutUrl: PAY, orderPath: `/o/${TOKEN}` }).mockRejectedValueOnce(refused(409, "SAMPLES_CHANGED", { samples: true })).mockRejectedValue(refused(409, "EXCLUSIVE_UNAVAILABLE"));
  const { leave } = await sheet({ offer: vi.fn(async () => offers.shift()), checkout }, { tier: "EXCLUSIVE" });
  await fillIn();
  await press("Pay $499");
  await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
  await press("Pay $499");
  await act(async () => { (field("accept") as HTMLInputElement).click(); });
  await press("Pay $499");
  expect(alertText()).toBe("The payment you started before is still holding this exclusive. Try again in half an hour.");
  expect(leave.mock.calls).toEqual([[PAY]]);
});

it("the exclusive tells the earlier licenses that stay valid; the whole contract can be read before accepting", async () => {
  const { client } = await sheet({}, { tier: "EXCLUSIVE" });
  expect(page()).toContain("2 earlier licenses of this beat stay valid until they end.");
  await press("Read the full license");
  expect(client.terms).toHaveBeenCalledWith("maya", "b1", "EXCLUSIVE");
  expect(document.querySelector(".bgb-license h3")!.textContent).toBe("Beat License Agreement");
  expect(document.querySelector(".bgb-license b")!.textContent).toBe("new");
  await press("Back to payment");
  expect(button("Pay $499")).toBeTruthy();
});

it("a beat that is not for sale and a failure to load say so; the failure can be tried again", async () => {
  await sheet({ offer: vi.fn(async () => { throw refused(404, "NOT_FOUND"); }) });
  expect(page()).toContain("This beat isn't for sale any more.");
  act(() => root.unmount());
  root = createRoot(host);
  await sheet({ offer: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(OFFER) });
  expect(page()).toContain("Couldn't load the licenses.");
  await press("Try again");
  expect(document.querySelectorAll(".bgb-tiers button")).toHaveLength(3);
});

// ---------- pieces ----------
it("never leaves for a payment address that is not https", async () => {
  expect(isPaymentUrl("https://pay.example.test/x")).toBe(true);
  for (const url of ["http://pay.example.test/x", "javascript:alert(1)", "", "nothing"]) expect(isPaymentUrl(url)).toBe(false);
  const { leave } = await sheet({ checkout: vi.fn(async () => ({ orderId: "o1", checkoutUrl: "javascript:alert(1)", orderPath: `/o/${TOKEN}` })) }, { tier: "BASIC" });
  await fillIn();
  await press("Pay $29");
  expect(leave).not.toHaveBeenCalled();
  expect(alertText()).toMatch(/didn't open/);
});

it("proposes the country of the phone's clock; without one, the language's only if it is open", () => {
  vi.stubGlobal("Intl", { ...Intl, DateTimeFormat: Intl.DateTimeFormat, Locale: class {
    region?: string;
    constructor(tag: string, options?: { region?: string }) { this.region = options?.region ?? tag.split("-")[1]; }
    getTimeZones() { return this.region === "MX" ? ["America/Mexico_City"] : this.region === "JP" ? ["Asia/Tokyo"] : []; }
  } });
  expect(guessCountry(["US"], "America/Mexico_City", "en-US")).toBe("MX");
  expect(guessCountry(["US"], "Asia/Tokyo", "en-US")).toBe("JP");
  expect(guessCountry(["US"], "Nowhere/Else", "en-US")).toBe("US");
  expect(guessCountry(["US"], "Nowhere/Else", "fr-FR")).toBe("");
});

it("money and the address of an order", () => {
  expect([2900, 2950, 120000].map(money)).toEqual(["$29", "$29.50", "$1,200"]);
  expect(orderToken(`/o/${TOKEN}`)).toBe(TOKEN);
  for (const path of ["/o/", "/o/short", `/p/${TOKEN}`, `/o/${TOKEN}/x`]) expect(orderToken(path)).toBeNull();
});

it("the client: public routes travel without credentials; the account's with its session, CSRF and generation; a refusal keeps its code and detail", async () => {
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ order: {} }));
  const client = createStoreClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
  await client.openOrder(TOKEN);
  expect(fetchImpl.mock.calls[0][0]).toBe("/beatgaler-api/store/v1/public/orders/open");
  expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer", body: JSON.stringify({ token: TOKEN }) });
  await createBuyerApi({ fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: () => "https://cloud.invalid/api", token: () => null, csrf: () => "c", headers: () => ({ era: "e1", epoch: "7" }) }).claim(TOKEN);
  expect(fetchImpl.mock.calls[1][0]).toBe("https://cloud.invalid/api/store/v1/orders/claim");
  expect(fetchImpl.mock.calls[1][1]).toMatchObject({ credentials: "include", body: JSON.stringify({ token: TOKEN }) });
  expect(Object.fromEntries(new Headers(fetchImpl.mock.calls[1][1]!.headers))).toMatchObject({ "x-catalog-era": "e1", "x-catalog-epoch": "7", "x-beatgaler-csrf": "c" });
  fetchImpl.mockResolvedValueOnce(Response.json({ code: "PRICE_CHANGED", detail: { priceMinor: 3900 } }, { status: 409 }));
  await expect(client.offer("maya", "b1")).rejects.toMatchObject({ status: 409, code: "PRICE_CHANGED", detail: { priceMinor: 3900 } });
});
