/** Visual QA only (excluded from the production build): the real Gallery shell over the catalog's doubles with folders and
 * the profile on, answered in the page by the doubles of the tests (tests/helpers). No accounts, Cloud calls or user data;
 * covers are the procedural background of each beat.
 * `?open=folder|add|public|profile|page` leaves that screen open (`profile`: «My profile», from Settings → Account; `&row=1` stays on the
 * row; `page`: a public profile, `&as=<handle>` with beats, `&visitor=1` as somebody else, `&theme=light`); `&looks=1` gives the account its
 * BeatGaler picture, pieces and invites, and `&unlock=<piece,piece>` makes those pieces of its just unlocked (their screen opens over the
 * Gallery); `&latency=<ms>` then makes every list answer that late (to see a change of place while it loads); with `looks`,
 * `&day=2027-04-05` sets the date (the beta's calendar: the account is a beta tester on Studio until it ends).
 * `&store=none|ONBOARDING|READY|…` turns the beat store on with the producer in that state (with `&looks=1`: sales in the Inbox too);
 * `&store=` with `&return=1` is the way back from Stripe; `&store=remote` asks the page's own server instead of a double of its own (the whole
 * path of the store: scripts/prueba-manual/sonda-tienda-compra.mjs).
 */
import "../../src/design-system/base";
import React from "react";
import { createRoot } from "react-dom/client";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { getProceduralBeatBackgroundDataUrl } from "../../src/lib/proceduralBeatBackground";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { folderId, foldersProfileServer, profileOf } from "../helpers/foldersProfileFakeServer";
import PublicProfilePage from "../../src/features/profile/PublicProfilePage";
import { createPublicProfileApi, parsePublicProfileRoute } from "../../src/features/profile/publicProfileApi";
import { sellerOf, storeServer, type FakeStoreBeat } from "../helpers/storeFakeServer";
import type { Sale, SellerState } from "../../src/features/store/seller/sellerApi";
import type { LookAsset, LookLayer, LookPiece, LooksMe, LookSlot } from "../../src/features/looks/looksApi";
import { setTagColor } from "../../src/lib/tagColors";

// The catalog's double signs its cursors with Node's Buffer: the two calls it makes, for the browser.
const b64 = { enc: (text: string) => btoa(unescape(encodeURIComponent(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), dec: (text: string) => decodeURIComponent(escape(atob(text.replace(/-/g, "+").replace(/_/g, "/")))) };
(globalThis as Record<string, unknown>).Buffer ??= { from: (text: string, encoding?: string) => ({ toString: (to?: string) => (to === "base64url" ? b64.enc(text) : encoding === "base64url" ? b64.dec(text) : text) }) };

const N = 40;
const names = ["Vanta", "Kairo", "Fable", "Drift", "Bloom", "Orbit", "Haze", "Pulse", "Frost", "Night Drive", "Amethyst", "Blue Hour", "Slow Motion", "Afterglow", "Velvet", "Dawn"];
const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `g${from + i}`);
const ref = (beatId: string) => ({ fileId: `art-${beatId}`, revision: "1" });

const catalog = createCatalogFakeCommands({ beats: fakeBeats(N) });
const server = foldersProfileServer(catalog.fetchImpl, { profile: profileOf(), folders: [
  { folderId: folderId(1), name: "Late nights", visibility: "PRIVATE", version: 1, beatIds: ids(1, 12) },
  { folderId: folderId(2), name: "Best of", visibility: "PUBLIC", version: 4, beatIds: ids(13, 8) },
  { folderId: folderId(3), name: "For placements", visibility: "PRIVATE", version: 1, beatIds: ids(21, 5) },
] });
const asked = new URLSearchParams(window.location.search);
/** `&looks=1`: the double of /looks/v1 for one account with a picture, pieces to wear, goals and invites. */
const looks = asked.has("looks") ? (() => {
  const piece = (id: string, name: string, slot: LookSlot, layer: LookPiece["layer"], asset: LookAsset = { kind: "SVG", src: `/looks/${id}.svg` }): LookPiece => ({ id, slot, layer, name, asset });
  const tone = (id: string, name: string, slot: "BACKGROUND" | "SILHOUETTE", color: string) => piece(id, name, slot, slot, { kind: "COLOR", color });
  const owned = [tone("bg-naranja", "Orange", "BACKGROUND", "#FF6600"), tone("bg-rosa", "Pink", "BACKGROUND", "#FF3399"), tone("bg-lima", "Lime", "BACKGROUND", "#B6E33B"), tone("bg-cielo", "Sky", "BACKGROUND", "#59B7FF"),
    tone("sil-marino", "Navy", "SILHOUETTE", "#003366"), tone("sil-crema", "Cream", "SILHOUETTE", "#F0F0D8"),
    piece("hat-beta", "Beta Hat", "HAT", "HAT"), piece("hat-christmas", "Christmas hat", "HAT", "HAT"), piece("ears-dark", "Headphones (dark)", "EARS", "ACCESSORY"), piece("sticker-zzz", "Zzz", "STICKER", "EXTRA"),
    piece("ears-light", "Headphones (light)", "EARS", "ACCESSORY"), piece("hat-horns", "Horns", "HAT", "HAT"), piece("hat-spikes", "Spikes", "HAT", "HAT"), piece("hat-dreads-brown", "Dreads", "HAT", "HAT"),
    piece("top-dragon-green", "Dragon", "HEAD", "HEAD"), piece("head-clock", "Clock", "HEAD", "HEAD"), piece("head-mask", "Mask", "HEAD", "HEAD")];
  const unlocked = (asked.get("unlock") ?? "").split(",");
  const byId = new Map(owned.map((item) => [item.id, item]));
  let equipped: Partial<Record<LookSlot, string>> = { BACKGROUND: "bg-naranja", SILHOUETTE: "sil-marino", HAT: "hat-beta" };
  let version = 4;
  const layers = (): LookLayer[] => (["BACKGROUND", "SILHOUETTE", "HEAD", "HAT", "EARS", "STICKER"] as const).flatMap((slot) => {
    const item = byId.get(equipped[slot] ?? "");
    return item ? [{ slot, itemId: item.id, asset: item.asset }] : [];
  });
  const me = (): LooksMe => ({ created: true, setup: "DONE", version: String(version), layers: layers(), equipped, newCount: 0,
    items: owned.map((item) => unlocked.includes(item.id)
      ? { ...item, source: "MILESTONE", unlockedBy: { metric: "BEATS_UPLOADED", target: 1 }, grantedAt: "2026-12-20T00:00:00.000Z", isNew: true }
      : { ...item, source: "STARTER", grantedAt: "2026-12-19T00:00:00.000Z", isNew: false }),
    locked: [{ milestoneId: "INVITE_3", metric: "INVITES_MONTH", target: 3, progress: 1, resetsAt: "2027-01-01T00:00:00.000Z", items: [piece("hat-spikes", "Spikes", "HAT", "HAT")] },
      { milestoneId: "BEATS_10", metric: "BEATS_UPLOADED", target: 10, progress: 4, items: [piece("hat-horns", "Horns", "HAT", "HAT")] },
      { milestoneId: "PAID_1", metric: "INVITES_PAID", target: 1, progress: 0, items: [piece("top-dragon-green", "Dragon", "HEAD", "HEAD")] }],
    invite: { handle: null, joined: 5, month: "2026-12", joinedThisMonth: 1, resetsAt: "2027-01-01T00:00:00.000Z", tiers: [], paid: 2, monthsEarned: 2, qualify: { verifiedEmail: true, beats: 5 } } });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  return (path: string, init?: RequestInit): Response | null => {
    if (!path.includes("/looks/v1/")) return null;
    if (path.endsWith("/me") && init?.method === "PUT") {
      equipped = Object.fromEntries(Object.entries({ ...equipped, ...(JSON.parse(String(init.body)) as { changes: Record<string, string | null> }).changes }).filter(([, id]) => id)) as typeof equipped;
      version++;
      return json({ version: String(version), layers: layers(), equipped });
    }
    return json(path.endsWith("/me") ? me() : path.endsWith("/users") ? { looks: {} } : {});
  };
})() : null;
/** `&store=`: g28, g29 and g34 are public; every third beat has no WAV and only g29 has stems. */
const seller = asked.get("store");
const facts = new Map<string, FakeStoreBeat>(Array.from({ length: N }, (_, i) => [`g${i}`, { public: [28, 29, 34].includes(i), classes: ["MP3", ...(i % 3 === 0 ? [] : ["WAV" as const]), ...(i === 29 ? ["STEMS" as const] : [])] }]));
const sale = (n: number, beatName: string, tier: string, amountMinor: number, buyerName: string, day: number, status = "PAID"): Sale =>
  ({ orderId: `00000000-0000-4000-8000-00000000000${n}`, status, beatId: `g${n}`, beatName, tier, amountMinor, currency: "usd", buyerName, paidAt: `2026-12-${day}T18:00:00.000Z` });
const remote = seller === "remote";
const store = seller !== null && !remote ? storeServer({ seller: seller === "none" ? null : sellerOf(seller as SellerState, asked.has("paypal") ? { provider: "PAYPAL", country: "AR" } : {}), ...(asked.has("paypal") ? { countries: ["AR", "CO"], paypal: ["AR", "CO"] } : {}), beats: (id) => facts.get(id) ?? null,
  sales: asked.has("empty") ? [] : [sale(1, "Kairo", "PREMIUM", 4900, "Mika Sol", 24), sale(2, "Vanta", "BASIC", 2900, "Jordan Lee", 23), sale(3, "Night Drive", "EXCLUSIVE", 49900, "Studio Nord", 21), sale(4, "Bloom", "BASIC", 2900, "T. Okafor", 19, "REFUNDED"), sale(5, "Drift", "PREMIUM", 4900, "Lena Voss", 18, "DISPUTED")] }) : null;
/** The folders' covers point at a file, like the server's: the media double below paints it. */
const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const picture = looks?.(new URL(String(input)).pathname, init);
  if (picture) return picture;
  if (remote && new URL(String(input)).pathname.includes("/store/v1/")) return window.fetch(input, init);
  const patched = /\/beats\/(g\d+)$/.exec(new URL(String(input)).pathname)?.[1];
  if (seller !== null && patched && init?.method === "PATCH" && String(init.body).includes('"PUBLIC"')) facts.get(patched)!.public = true;
  const response = await (store ? store.fetchOver(server.fetchImpl) : server.fetchImpl)(input, init);
  if (!new URL(String(input)).pathname.endsWith("/catalog/v1/folders") || (init?.method ?? "GET") !== "GET") return response;
  const body = await response.json() as { items: { covers: { beatId: string; artwork: unknown }[] }[] };
  for (const folder of body.items) for (const cover of folder.covers) cover.artwork = ref(cover.beatId);
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const { api } = server.withFolders(createCatalogFakeApi({ n: N, generate: (i) => ({ name: names[i % names.length], rating: 1 + (i % 5) }) }));
const listBeats = api.listBeats.bind(api);
const withArt = { ...api, listBeats: async (...args: Parameters<typeof listBeats>) => {
  const page = await listBeats(...args);
  return { ...page, items: page.items.map((beat) => ({ ...beat, ...(seller !== null ? { visibility: facts.get(beat.id)?.public ? "PUBLIC" : "PRIVATE", hasWav: facts.get(beat.id)?.classes.includes("WAV"), hasStems: facts.get(beat.id)?.classes.includes("STEMS") } : { visibility: beat.id === "g0" ? "PUBLIC" : undefined }), ...(remote && beat.id === "g27" ? { copy: { source: { userId: "u-sol", handle: "sol.wav" } } } : {}), artwork: ref(beat.id), hasArtwork: true })) };
} };
const context = { authority_era: "e1", authority_epoch: "1", revision: "1", capabilities: { folders: true, profile: true, visibility: true, ...(seller !== null ? { store: true } : {}), ...(looks ? { looks: true } : {}) } };
const made = createCatalogServices({ api: withArt as never, accountId: "u1", fetchImpl, baseUrl: () => `${window.location.origin}/api`, token: () => "tok", csrf: () => "c", context });
const services = { ...made, media: { ...made.media, loadArtwork: async (_ref: unknown, beatId: string) => getProceduralBeatBackgroundDataUrl(beatId) } } as typeof made;

// Friends, the Inbox and the plan ask the page's own fetch: in the double friends are on, as in production (the Inbox is the real
// one), and the account is a beta tester, on Studio while the beta lasts.
if (looks) {
  const real = window.fetch.bind(window);
  const beta = { ends_at: Date.parse("2027-03-31T23:59:59Z"), notice_from: Date.parse("2027-03-17T00:00:00Z"), discount_from: Date.parse("2027-04-01T00:00:00Z"), discount_until: Date.parse("2027-04-15T00:00:00Z") };
  const now = Date.now.bind(Date), shift = asked.has("day") ? Date.parse(asked.get("day")!) - now() : 0;
  Date.now = () => now() + shift;
  const entitlements = { upload_project: true, early_access: true }, studio = { max_beats: null, max_project_zip_bytes: 1_900_000_000 };
  const plan = Date.now() <= beta.ends_at
    ? { base_plan_id: "free", effective_plan_id: "highest_paid", label: "Studio", effective_until: beta.ends_at, access_source: "beta_tester", initial_checkout_allowed: true, beta, entitlements, quotas: studio, access: { billing: {} } }
    : { base_plan_id: "free", effective_plan_id: "free", label: "Free", initial_checkout_allowed: true, beta, entitlements: { upload_project: false, early_access: false }, quotas: { max_beats: 20, max_project_zip_bytes: 0 } };
  const price = (amount_minor: number, interval: "month" | "year", more = {}) => ({ amount_minor, currency: "usd", interval, offer_id: `${interval}-${amount_minor}`, ...more });
  const plans = [
    { id: "free", label: "Free", price: { amount_minor: 0, currency: "usd", interval: null, offer_id: null }, prices: [], entitlements: { upload_project: false, early_access: false }, quotas: { max_beats: 20, max_project_zip_bytes: 0 } },
    { id: "paid_entry", label: "Producer", checkout_available: true, price: price(699, "month"), prices: [price(699, "month"), price(4900, "year", { list_amount_minor: 8388, discount_first_year: true, beta_amount_minor: 2516 })],
      entitlements: { upload_project: true, early_access: false }, quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000 } },
    { id: "highest_paid", label: "Studio", checkout_available: true, price: price(1199, "month"), prices: [price(1199, "month"), price(9900, "year", { list_amount_minor: 14388, discount_first_year: true, beta_amount_minor: 4316 })], entitlements, quotas: studio },
  ];
  localStorage.setItem("beatgaler:web-session-present:v1", "1");
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname;
    return path.endsWith("/social/v1/inbox/summary") ? Promise.resolve(Response.json({ unread: 0, pendingRequests: 0, version: 1 }))
      : path.endsWith("/social/v1/inbox") ? Promise.resolve(Response.json({ next: null, items: store ? store.sold.slice(0, 2).map((sold, i) => ({ seq: 9 - i, kind: "SALE", actor: null, count: 1, unread: i === 0, createdAt: sold.paidAt, updatedAt: sold.paidAt, actions: [],
          subject: { orderId: sold.orderId, beatId: sold.beatId, name: sold.beatName, tier: sold.tier, amountMinor: sold.amountMinor, buyerName: sold.buyerName } })) : [] }))
      : path.endsWith("/auth/account") ? Promise.resolve(Response.json({ user: { id: "u1", username: "purp4821", storage_ready: true, email: "sam@example.com", has_password: true, mfa_enabled: false } }))
      : path.endsWith("/plans/catalog") ? Promise.resolve(Response.json({ plans }))
      : path.endsWith("/plans/me") ? Promise.resolve(Response.json({ plan })) : real(input, init);
  }) as typeof fetch;
}
const open = asked.get("open");
window.history.replaceState(null, "", asked.has("return") ? `/gallery?store=${asked.has("paypal") ? "paypal" : "onboarding"}-return` : "/gallery");
if (asked.get("theme") === "light") document.documentElement.dataset.theme = "light";
if (open === "page") {
  // A public page with what the server says of its owner (the picture and the plan): yours and empty, or `&as=<handle>` with beats, tags and a
  // folder. `&visitor=1`: someone else's, seen with a session. Your tag colours are this browser's, as in production.
  const handle = asked.get("as") ?? "purp4821", full = asked.has("as"), isOwner = !asked.has("visitor");
  const [back, front] = ({ purp4821: ["#FF6600", "#003366"], maya0713: ["#59B7FF", "#FF3399"], kenji2208: ["#B6E33B", "#6B2FD9"] } as Record<string, string[]>)[handle] ?? ["#FF3399", "#F0F0D8"];
  const tagSets = [["dark", "trap", "melodic", "guitar loop"], ["rage"], [], ["ambient", "late night drive", "youtube"], ["trap", "drill", "uk", "sample", "piano"], ["r&b soul with a long name", "trap"]];
  const beats = full ? names.map((name, i) => ({ beatId: `g${i}`, name: i === 3 ? "Drift through the longest night of the year" : name, bpm: i === 2 ? null : 120 + i, key: i === 2 ? null : i % 2 ? "D minor" : "G major",
    tags: tagSets[i % tagSets.length], color: "#333333", color2: null, artwork: null, publishedOn: "2026-12-16", price: null, owner: { handle } })) : [];
  const folder = { folderId: folderId(2), name: "Best of", beatCount: 9, coverBeatIds: ["g3", "g4", "g5", "g6"] };
  if (isOwner) for (const [tag, color] of [["trap", "#FF3B30"], ["melodic", "#007AFF"], ["guitar loop", "#AF52DE"], ["piano", "#34C759"], ["drill", "#FF9500"]]) setTagColor(tag, color);
  const owner = { handle, line: "Producer · Tokyo", colors: [], xVerified: false, publicBeats: beats.length, publicFolders: full ? 1 : 0, plan: { label: "Studio", betaTester: true },
    look: { layers: [{ slot: "BACKGROUND", itemId: "bg", asset: { kind: "COLOR", color: back } }, { slot: "SILHOUETTE", itemId: "sil", asset: { kind: "COLOR", color: front } }] } };
  const pageApi = createPublicProfileApi(async (input) => {
    const url = new URL(String(input), window.location.href), tag = url.searchParams.get("tag"), q = url.searchParams.get("q");
    if (url.pathname.endsWith(`/${handle}`)) return Response.json({ profile: owner, viewer: { isOwner } });
    if (url.pathname.endsWith("/tags")) return Response.json({ tags: [...new Set(beats.flatMap((beat) => beat.tags))].map((label) => ({ label, count: 1 })) });
    if (url.pathname.endsWith("/folders")) return Response.json({ items: full ? [folder] : [], nextCursor: null });
    if (url.pathname.endsWith(`/folders/${folder.folderId}`)) return Response.json({ folder });
    const shown = url.pathname.includes("/folders/") ? beats.slice(3, 12) : beats.filter((beat) => (!tag || beat.tags.includes(tag)) && (!q || beat.name.toLowerCase().includes(q)));
    return Response.json({ items: shown, nextCursor: null });
  });
  const done = async () => undefined;
  const Page = () => {
    const [path, go] = React.useState(`/${handle}`);
    return <PublicProfilePage key={path} route={parsePublicProfileRoute(path) ?? { handle }} api={pageApi} onNavigate={(next) => { console.info("navigate", next); if (next.startsWith(`/${handle}`)) go(next); }}
      actions={full ? { signedIn: true, onPlay: () => undefined, onDownload: done, onSaveCopy: done, onReport: isOwner ? undefined : () => undefined } : undefined} />;
  };
  createRoot(document.getElementById("root")!).render(<Page />);
} else createRoot(document.getElementById("root")!).render(<CatalogAppShell services={services} accountId="u1" context={context} />);

const find = async <T extends Element>(pick: () => T | null | undefined): Promise<T> => {
  for (let tries = 0; tries < 100; tries++) { const node = pick(); if (node) return node; await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error("fixture: the screen never came");
};
const button = (text: string) => () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim().startsWith(text));
if (open === "folder" || open === "public") {
  (await find(() => document.querySelector<HTMLButtonElement>(`button[aria-label="Open ${open === "public" ? "Late nights" : "Best of"}"]`))).click();
  if (open === "public") (await find(button("Public"))).click();
}
if (open === "add") {
  (await find(() => document.querySelector<HTMLButtonElement>("[data-beat-card-id] .bg-card-more"))).click();
  (await find(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith("Add to folder")))).click();
}
if (open === "profile") {
  const menuItem = (label: string) => () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith(label));
  (await find(() => document.querySelector<HTMLButtonElement>('button[aria-label="Account"]'))).click();
  (await find(menuItem("Settings"))).click();
  if (!asked.has("row")) (await find(button("My profile"))).click();
}
if (asked.has("latency")) api.fake.setLatency(Number(asked.get("latency")));
