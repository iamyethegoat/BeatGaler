// @vitest-environment jsdom
// Ola 3 · W4a — sharing from the Gallery (contract §3.2/§4.3): Quick Pack from the dock and the card menus, Copy link from
// the beat object and the card menu, and the yellow dot of the beats a link opens. Everything stays "Coming soon" unless
// the server announces capabilities.sharing. The owner's /catalog/v1 sharing routes are a fake that follows §3.2.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { QuickPackObject } from "../../src/features/sharing/QuickPackObject";
import { createSharesApi, type PackSummary, type ShareLink } from "../../src/features/sharing/sharesApi";
import { Dot, PileCard } from "../../src/design-system/components";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import type { Beat } from "../../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = "https://cloud.invalid/api";
type Call = { method: string; path: string; headers: Record<string, string>; body: Record<string, unknown> | undefined };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The owner's sharing routes (§3.2) in front of the catalog fake: everything else goes on to `inner`. */
function sharesServer(inner: typeof fetch = async () => json(404, {}), { sharedBeatIds = [] as string[], createError = null as { status: number; body: unknown } | null } = {}) {
  const calls: Call[] = [];
  const state = { sharedBeatIds: [...sharedBeatIds], packs: [] as PackSummary[], links: [] as ShareLink[] };
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname.replace(/^\/api/, "");
    if (init.method === "PATCH") {
      calls.push({ method: init.method, path, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return inner(input, init);
    }
    if (!/^\/catalog\/v1\/(shares|packs|beats\/[^/]+\/link|links\/[^/]+)$/.test(path)) return inner(input, init);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method: init.method ?? "GET", path, headers: { ...(init.headers as Record<string, string>) }, body });
    if (path === "/catalog/v1/shares") return json(200, { packs: state.packs, links: state.links, sharedBeatIds: state.sharedBeatIds, limits: { maxPacks: 3, maxPackBeats: 20, livePacks: state.packs.length } });
    if (path === "/catalog/v1/packs") {
      if (createError) return json(createError.status, createError.body);
      const ids = (body!.beatIds as string[] | undefined) ?? ["g0", "g1", "g2"];
      // Cloud's clock can be slightly ahead of the browser when it creates a pack.
      const created = Date.now() + 60_000;
      const term = body!.expires === "30d" ? 30 : 7;
      const expiresAt = body!.expires === "never" ? null : new Date(created + term * 86_400_000).toISOString();
      const summary: PackSummary = { packId: `door-00000000-0000-4000-8000-${String(state.packs.length + 1).padStart(12, "0")}`, title: String(body!.title), state: "ON", createdAt: new Date(created).toISOString(), expiresAt, plays: 0, beatCount: ids.length, coverBeatIds: ids.slice(0, 3), path: "/p/PACKTOKEN0000000000000", version: "1" };
      state.packs.unshift(summary); state.sharedBeatIds.push(...ids);
      return json(201, { pack: { ...summary, allowDownloads: body!.allowDownloads, beats: [] }, replay: false });
    }
    const beatId = decodeURIComponent(path.split("/")[4]);
    state.sharedBeatIds.push(beatId);
    const link: ShareLink = { linkId: `door-link-${beatId}`, beatId, state: "ON", path: `/l/LINK-${beatId}`, version: "1" };
    state.links.push(link);
    return json(200, { link, created: true });
  }) as typeof fetch;
  const of = (path: string) => calls.filter((call) => call.path === `/catalog/v1${path}`);
  return { fetchImpl, calls, state, of };
}

let roots: Root[] = [];
let clipboard: ReturnType<typeof vi.fn>;
beforeEach(() => {
  clipboard = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
});
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.restoreAllMocks(); });
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const byText = (text: string, scope: ParentNode = document) => buttons(scope).find((b) => b.textContent?.trim() === text);
const menuItem = (label: string) => buttons().find((b) => b.getAttribute("role") === "menuitem" && b.textContent?.startsWith(label));
const press = (node: Element | undefined) => { expect(node).toBeDefined(); act(() => (node as HTMLElement).click()); };
const dialog = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function mountGallery({ sharing, sharedBeatIds = [] as string[] }: { sharing: boolean; sharedBeatIds?: string[] }) {
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(6) });
  const shares = sharesServer(catalog.fetchImpl, { sharedBeatIds });
  const services = createCatalogServices({ api: createCatalogFakeApi({ n: 6 }) as never, accountId: "u1", fetchImpl: shares.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: sharing ? { sharing: true, beatDownload: true } : {} } });
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>);
  await flush(10);
  const select = async (id: string) => {
    const { filters, sort } = services.store.getSnapshot();
    await act(async () => { await services.interaction.toggle(id, { shiftKey: false, ordinal: Number(id.slice(1)), query: { filters, sort, revision: catalog.revision() } }); });
    await flush(4);
  };
  const openCardMenu = (id: string) => press(el.querySelector(`[data-beat-card-id="${id}"] .bg-card-more`)!);
  return { el, services, shares, select, openCardMenu, teardown: () => act(async () => { await services.teardown(); }) };
}

describe("Coming soon follows the server's sharing capability", () => {
  it("off: Quick Pack and Copy link stay Coming soon, the card menu has no Copy link and nothing is asked", async () => {
    const g = await mountGallery({ sharing: false });
    await g.select("g0");
    const dock = g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(byText("Quick Pack", dock)!.disabled).toBe(true);
    expect(byText("Quick Pack", dock)!.closest(".bgs-soon")).not.toBeNull();
    g.openCardMenu("g1");
    expect(menuItem("Quick Pack")!.disabled).toBe(true);
    expect(menuItem("Quick Pack")!.textContent).toContain("Coming soon");
    expect(menuItem("Copy link")).toBeUndefined();
    press(menuItem("View detail"));
    const copy = document.querySelector('button[aria-label="Copy link"]')!;
    expect(copy.closest(".bgs-soon")).not.toBeNull();
    expect(g.shares.calls).toEqual([]);
    await g.teardown();
  });

  it("on: the dock, the card menu and the beat object offer them; Copy link sits right after Download", async () => {
    const g = await mountGallery({ sharing: true });
    expect(g.shares.of("/shares").length).toBe(1);
    await g.select("g0");
    const dock = g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(byText("Quick Pack", dock)!.disabled).toBe(false);
    expect(byText("Quick Pack", dock)!.closest(".bgs-soon")).toBeNull();
    g.openCardMenu("g1");
    const labels = buttons().filter((b) => b.getAttribute("role") === "menuitem").map((b) => b.textContent);
    expect(labels.indexOf("Copy link")).toBe(labels.indexOf("Download") + 1);
    expect(menuItem("Quick Pack")!.disabled).toBe(false);
    press(menuItem("View detail"));
    expect(document.querySelector('button[aria-label="Copy link"]')!.closest(".bgs-soon")).toBeNull();
    await g.teardown();
  });
});

describe("Quick Pack object", () => {
  it("from a card menu: sends name, beat, downloads and expiry with the write headers, then shows the link with Copy and Open page", async () => {
    const g = await mountGallery({ sharing: true });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    g.openCardMenu("g2");
    press(menuItem("Quick Pack"));
    const form = dialog("Quick Pack")!;
    const name = form.querySelector<HTMLInputElement>('input[aria-label="Pack name"]')!;
    expect(name.value).toBe("Quick Pack");
    expect(form.querySelector(".bg-row-remove")).toBeNull(); // the last beat cannot be taken out
    type(name, "Late night");
    press(form.querySelector('[role="switch"][aria-label="Allow downloads"]')!);
    press(byText("30 days", form));
    press(byText("Create link", form));
    await flush();
    const [create] = g.shares.of("/packs");
    expect(create.method).toBe("POST");
    expect(create.body).toEqual({ title: "Late night", beatIds: ["g2"], allowDownloads: false, expires: "30d" });
    expect(create.headers).toMatchObject({ "X-Catalog-Era": "e1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "c", "Content-Type": "application/json" });
    expect(create.headers["Idempotency-Key"]).toBeTruthy();
    const done = dialog("Late night")!;
    expect(done.querySelector(".bgo-url")!.textContent).toContain("/p/PACKTOKEN0000000000000");
    expect(done.textContent).toContain("Link ready · expires in 30 days.");
    expect(document.querySelector("[data-pack]")?.textContent).toContain("30 days left");
    press(byText("Copy", done));
    await flush(2);
    expect(clipboard).toHaveBeenCalledWith(`${window.location.origin}/p/PACKTOKEN0000000000000`);
    expect(document.querySelector(".bg-floating-notice")!.textContent).toContain("Link copied");
    // The new pack's beats carry the yellow dot: /shares is read again after the command.
    expect(g.shares.of("/shares").length).toBe(2);
    expect(g.el.querySelector('[data-beat-card-id="g2"] .bg-dot[data-tone="shared"]')).not.toBeNull();
    // Open page is the owner's page of the pack (W4b), not the visitor's.
    press(byText("Open page", done));
    expect(open).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get("pack")).toBe("door-00000000-0000-4000-8000-000000000001");
    window.history.replaceState(null, "", "/");
    await g.teardown();
  });

  it("from the dock: the selected beats in order (X takes one out); with Select All, the server selection instead of ids", async () => {
    const g = await mountGallery({ sharing: true });
    await g.select("g1"); await g.select("g3"); await g.select("g4");
    press(byText("Quick Pack", g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!));
    const form = dialog("Quick Pack")!;
    // Gallery order (the order of the cards), not the order of the clicks.
    const order = [...g.el.querySelectorAll("[data-beat-card-id]")].map((card) => card.getAttribute("data-beat-card-id")!).filter((id) => ["g1", "g3", "g4"].includes(id));
    const nameOf = (id: string) => g.el.querySelector(`[data-beat-card-id="${id}"] .bg-card-title`)!.textContent;
    expect([...form.querySelector(".bg-list")!.querySelectorAll(".bg-row b")].map((b) => b.textContent)).toEqual(order.map(nameOf));
    press(form.querySelectorAll(".bg-row-remove")[1]);
    press(byText("Create link", form));
    await flush();
    expect(g.shares.of("/packs")[0].body).toMatchObject({ beatIds: [order[0], order[2]], allowDownloads: true, expires: "7d" });
    press(dialog("Quick Pack")!.querySelector(".bg-object-close")!);

    press(byText("Select All", g.el));
    await flush(6);
    const { selectionId, selectionVersion } = g.services.interaction.getSnapshot().selection;
    press(byText("Quick Pack", g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!));
    press(byText("Create link", dialog("Quick Pack")!));
    await flush();
    const body = g.shares.of("/packs")[1].body!;
    expect(body.selection).toEqual({ selectionId, selectionVersion });
    expect(body).not.toHaveProperty("beatIds");
    await g.teardown();
  });

  it("PACK_LIMIT: says what the plan includes and offers See plans; another refusal keeps Create link", async () => {
    const limit = sharesServer(undefined, { createError: { status: 409, body: { error: "Pack limit", code: "PACK_LIMIT", detail: { max: 3, live: 3 } } } });
    const api = createSharesApi({ fetchImpl: limit.fetchImpl, baseUrl: () => BASE, token: () => null, csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
    const onSeePlans = vi.fn();
    const beat = { id: "g0", name: "Beat 0", bpm: "120", key: "C minor", image_base64: null } as unknown as Beat;
    mount(<QuickPackObject api={api} beats={[beat]} planName="Free" onCreated={vi.fn()} onCopy={vi.fn()} onOpen={vi.fn()} onSeePlans={onSeePlans} onClose={vi.fn()} />);
    press(byText("Create link"));
    await flush();
    expect(document.querySelector('[role="alert"]')!.textContent).toBe("Free includes 3 Quick Packs.");
    expect(byText("Create link")).toBeUndefined();
    press(byText("See plans"));
    expect(onSeePlans).toHaveBeenCalledTimes(1);

    const busy = sharesServer(undefined, { createError: { status: 503, body: { error: "Busy", code: "CATALOG_UNAVAILABLE" } } });
    const other = createSharesApi({ fetchImpl: busy.fetchImpl, baseUrl: () => BASE, token: () => null, csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }) });
    act(() => roots[0].render(<QuickPackObject key="again" api={other} beats={[beat]} planName="Free" onCreated={vi.fn()} onCopy={vi.fn()} onOpen={vi.fn()} onSeePlans={onSeePlans} onClose={vi.fn()} />));
    press(byText("Create link"));
    await flush();
    expect(byText("See plans")).toBeUndefined();
    press(byText("Create link"));
    await flush();
    // The same pack tried again repeats its Idempotency-Key.
    expect(busy.of("/packs").map((c) => c.headers["Idempotency-Key"])).toEqual([busy.of("/packs")[0].headers["Idempotency-Key"], busy.of("/packs")[0].headers["Idempotency-Key"]]);
  });
});

describe("Copy link and the yellow dot", () => {
  it("Copy link from the card menu and from the beat object makes the beat's link, copies it and says so", async () => {
    const g = await mountGallery({ sharing: true });
    g.openCardMenu("g1");
    press(menuItem("Copy link"));
    await flush();
    expect(g.shares.of("/beats/g1/link")).toMatchObject([{ method: "POST", body: {} }]);
    expect(g.shares.of("/beats/g1/link")[0].headers["Idempotency-Key"]).toBeTruthy();
    expect(clipboard).toHaveBeenLastCalledWith(`${window.location.origin}/l/LINK-g1`);
    expect(document.querySelector(".bg-floating-notice")!.textContent).toContain("Link copied");

    press(g.el.querySelector('[data-beat-card-id="g5"] .bg-card-title')!);
    press(document.querySelector('[data-beat-object="g5"] button[aria-label="Copy link"]')!);
    await flush();
    expect(g.shares.of("/beats/g5/link").length).toBe(1);
    expect(clipboard).toHaveBeenLastCalledWith(`${window.location.origin}/l/LINK-g5`);
    await g.teardown();
  });

  it("Allow download edits the beat with If-Match before and after Copy link", async () => {
    const g = await mountGallery({ sharing: true });
    press(g.el.querySelector('[data-beat-card-id="g4"] .bg-card-title')!);
    const allow = document.querySelector<HTMLElement>('[data-beat-object="g4"] [role="switch"][aria-label="Allow download"]')!;
    expect(allow.getAttribute("aria-checked")).toBe("false");
    press(allow);
    await flush();
    expect(allow.getAttribute("aria-checked")).toBe("true");
    press(document.querySelector('[data-beat-object="g4"] button[aria-label="Copy link"]')!);
    await flush();
    expect(g.shares.of("/beats/g4/link")[0].body).toEqual({});
    press(allow);
    await flush();
    expect(allow.getAttribute("aria-checked")).toBe("false");
    expect(g.shares.of("/beats/g4")).toMatchObject([true, false].map(downloadable => ({
      method: "PATCH", body: { sharing: { downloadable } }, headers: { "If-Match": expect.any(String) },
    })));
    expect(g.shares.of("/links/door-link-g4")).toEqual([]);
    await g.teardown();
  });

  it("the yellow dot sits beside the name only of the beats in sharedBeatIds", async () => {
    const g = await mountGallery({ sharing: true, sharedBeatIds: ["g0", "g3"] });
    const dotted = [...g.el.querySelectorAll("[data-beat-card-id]")].filter((card) => card.querySelector('.bg-card-name > .bg-dot[data-tone="shared"]')).map((card) => card.getAttribute("data-beat-card-id"));
    expect(dotted.sort()).toEqual(["g0", "g3"]);
    await g.teardown();
    const off = await mountGallery({ sharing: false });
    expect(off.el.querySelector(".bg-dot")).toBeNull();
    await off.teardown();
  });
});

describe("Dot and PileCard (restored from d3d5bc4)", () => {
  it("draw the same markup as the approved system", () => {
    const el = mount(<>
      <Dot tone="shared" /><Dot tone="public" /><Dot tone="private" />
      <PileCard title="Late night" note="Link off" covers={["a.png", null, "c.png", "d.png"]} tone="shared" onOpen={() => {}} onMore={() => {}} />
      <PileCard title="Plain" note="x" covers={[]} />
    </>);
    expect(el.innerHTML).toBe(
      '<i class="bg-dot" data-tone="shared" role="img" aria-label="Shared"></i><i class="bg-dot" data-tone="public" role="img" aria-label="Public"></i><i class="bg-dot" data-tone="private" role="img" aria-label="Private"></i>'
      + '<article class="bg-card"><button type="button" class="bg-pile" aria-label="Open Late night"><img src="a.png" alt="" draggable="false"><img src="c.png" alt="" draggable="false"></button>'
      + '<div class="bg-card-name"><i class="bg-dot" data-tone="shared" role="img" aria-label="Shared"></i><span>Late night</span><button type="button" class="bg-card-more" aria-label="More options for Late night">···</button></div><div class="bg-card-sub">Link off</div></article>'
      + '<article class="bg-card"><button type="button" class="bg-pile" aria-label="Open Plain"></button><div class="bg-card-name"><span>Plain</span></div><div class="bg-card-sub">x</div></article>');
  });
});
