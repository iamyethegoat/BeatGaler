/** Visual QA only (excluded from the production build): the real Gallery shell over the catalog's doubles with folders and
 * the profile on, answered in the page by the doubles of the tests (tests/helpers). No accounts, Cloud calls or user data;
 * covers are the procedural background of each beat.
 * `?open=folder|add|public|profile` leaves that screen open; `&latency=<ms>` then makes every list answer that late (to see a
 * change of place while it loads).
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { getProceduralBeatBackgroundDataUrl } from "../../src/lib/proceduralBeatBackground";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { folderId, ola4Server, profileOf } from "../helpers/ola4FakeServer";
import "../../src/styles/design-foundations.css";

// The catalog's double signs its cursors with Node's Buffer: the two calls it makes, for the browser.
const b64 = { enc: (text: string) => btoa(unescape(encodeURIComponent(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), dec: (text: string) => decodeURIComponent(escape(atob(text.replace(/-/g, "+").replace(/_/g, "/")))) };
(globalThis as Record<string, unknown>).Buffer ??= { from: (text: string, encoding?: string) => ({ toString: (to?: string) => (to === "base64url" ? b64.enc(text) : encoding === "base64url" ? b64.dec(text) : text) }) };

const N = 40;
const names = ["Vanta", "Kairo", "Fable", "Drift", "Bloom", "Orbit", "Haze", "Pulse", "Frost", "Night Drive", "Amethyst", "Blue Hour", "Slow Motion", "Afterglow", "Velvet", "Dawn"];
const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `g${from + i}`);
const ref = (beatId: string) => ({ fileId: `art-${beatId}`, revision: "1" });

const catalog = createCatalogFakeCommands({ beats: fakeBeats(N) });
const ola4 = ola4Server(catalog.fetchImpl, { profile: profileOf(), folders: [
  { folderId: folderId(1), name: "Late nights", visibility: "PRIVATE", version: 1, beatIds: ids(1, 12) },
  { folderId: folderId(2), name: "Best of", visibility: "PUBLIC", version: 4, beatIds: ids(13, 8) },
  { folderId: folderId(3), name: "For placements", visibility: "PRIVATE", version: 1, beatIds: ids(21, 5) },
] });
/** The folders' covers point at a file, like the server's: the media double below paints it. */
const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const response = await ola4.fetchImpl(input, init);
  if (!new URL(String(input)).pathname.endsWith("/catalog/v1/folders") || (init?.method ?? "GET") !== "GET") return response;
  const body = await response.json() as { items: { covers: { beatId: string; artwork: unknown }[] }[] };
  for (const folder of body.items) for (const cover of folder.covers) cover.artwork = ref(cover.beatId);
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const { api } = ola4.withFolders(createCatalogFakeApi({ n: N, generate: (i) => ({ name: names[i % names.length], rating: 1 + (i % 5) }) }));
const listBeats = api.listBeats.bind(api);
const withArt = { ...api, listBeats: async (...args: Parameters<typeof listBeats>) => {
  const page = await listBeats(...args);
  return { ...page, items: page.items.map((beat) => ({ ...beat, visibility: beat.id === "g0" ? "PUBLIC" : undefined, artwork: ref(beat.id), hasArtwork: true })) };
} };
const context = { authority_era: "e1", authority_epoch: "1", revision: "1", capabilities: { folders: true, profile: true, visibility: true } };
const made = createCatalogServices({ api: withArt as never, accountId: "u1", fetchImpl, baseUrl: () => `${window.location.origin}/api`, token: () => "tok", csrf: () => "c", context });
const services = { ...made, media: { ...made.media, loadArtwork: async (_ref: unknown, beatId: string) => getProceduralBeatBackgroundDataUrl(beatId) } } as typeof made;

const asked = new URLSearchParams(window.location.search);
window.history.replaceState(null, "", "/gallery");
createRoot(document.getElementById("root")!).render(<CatalogAppShell services={services} accountId="u1" context={context} />);

const find = async <T extends Element>(pick: () => T | null | undefined): Promise<T> => {
  for (let tries = 0; tries < 100; tries++) { const node = pick(); if (node) return node; await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error("fixture: the screen never came");
};
const button = (text: string) => () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim().startsWith(text));
const open = asked.get("open");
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
  if (!asked.has("row")) (await find(button("Edit profile"))).click();
}
if (asked.has("latency")) api.fake.setLatency(Number(asked.get("latency")));
