// @vitest-environment jsdom
// Display-size covers (src/lib/coverThumbs.ts): a small slot shows a copy at 2–3× its CSS size, made off the main thread and kept
// while a slot shows it; a big slot, a browser that can't make copies or a copy that fails shows the original. A cover never breaks.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCoverThumbs, thumbPx, useCoverThumb, type CoverThumbs } from "../../src/lib/coverThumbs";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let roots: Root[] = [];
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.resetModules(); });
const flush = async (n = 4) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function render(node: React.ReactNode) {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host); roots.push(root);
  act(() => root.render(node));
  return { host, rerender: (next: React.ReactNode) => act(() => root.render(next)) };
}

/** A store whose copies are made by hand: `finish(src)` resolves the copy of `src` (a blob of `bytes`, or null: show the original). */
function manual(options: { budgetBytes?: number; concurrency?: number } = {}) {
  const asked: string[] = [];
  const pending = new Map<string, { resolve: (blob: Blob | null) => void; reject: (error: Error) => void }>();
  let n = 0;
  const revoked: string[] = [];
  const store = createCoverThumbs({
    supported: true, ...options,
    make: (src, px) => new Promise((resolve, reject) => { asked.push(`${px}|${src}`); pending.set(src, { resolve, reject }); }),
    createURL: () => `blob:thumb-${++n}`, revokeURL: (url) => { revoked.push(url); },
  });
  const finish = async (src: string, bytes: number | null = 1000) => { pending.get(src)!.resolve(bytes === null ? null : new Blob([new Uint8Array(bytes)])); await flush(); };
  const fail = async (src: string) => { pending.get(src)!.reject(new Error("decode")); await flush(); };
  return { store, asked, revoked, finish, fail };
}

describe("coverThumbs store", () => {
  it("a slot gets the copy once it is made (nothing before), the subscribers hear it, and a second slot of the same size shares it", async () => {
    const { store, asked, finish } = manual();
    const heard = vi.fn(); store.subscribe(heard);
    const release = store.want("blob:a", 304);
    expect(store.peek("blob:a", 304)).toBeNull();
    const second = store.want("blob:a", 304);
    expect(asked).toEqual(["304|blob:a"]);
    await finish("blob:a");
    expect(store.peek("blob:a", 304)).toBe("blob:thumb-1");
    expect(heard).toHaveBeenCalled();
    expect(store.metrics).toMatchObject({ made: 1, bytes: 1000, entries: 1 });
    release(); second();
  });

  it("shows the original where no copy is made: unsupported browser, a non-blob URL, an original already small, a copy that fails", async () => {
    const off = createCoverThumbs({ supported: false, make: () => { throw new Error("never"); } });
    expect(off.peek("blob:a", 304)).toBe("blob:a");
    off.want("blob:a", 304)();
    const { store, finish, fail } = manual();
    expect(store.peek("data:image/png;base64,AAAA", 304)).toBe("data:image/png;base64,AAAA");
    store.want("blob:small", 304); store.want("blob:broken", 304);
    await finish("blob:small", null);
    await fail("blob:broken");
    expect(store.peek("blob:small", 304)).toBe("blob:small");
    expect(store.peek("blob:broken", 304)).toBe("blob:broken");
    expect(store.metrics).toMatchObject({ made: 0, originals: 1, failed: 1, bytes: 0 });
  });

  it("over budget only copies that no slot shows are revoked, least recently wanted first; a copy on screen is never revoked", async () => {
    const { store, revoked, finish } = manual({ budgetBytes: 2500 });
    const releases = ["blob:1", "blob:2", "blob:3"].map((src) => store.want(src, 304));
    for (const src of ["blob:1", "blob:2", "blob:3"]) await finish(src);
    expect(revoked).toEqual([]); // 3000 B over 2500 but all three on screen
    releases[1](); // blob:2 leaves the screen
    expect(revoked).toEqual(["blob:thumb-2"]);
    expect(store.peek("blob:2", 304)).toBeNull();
    expect(store.peek("blob:1", 304)).toBe("blob:thumb-1");
    expect(store.metrics.bytes).toBe(2000);
  });

  it("a copy whose slot left before its turn is not made; the most recently mounted slots go first", async () => {
    const { store, asked, finish } = manual({ concurrency: 1 });
    store.want("blob:first", 304);
    const goneSoon = store.want("blob:gone", 304);
    await flush(); // a later render
    store.want("blob:late", 304);
    goneSoon();
    await finish("blob:first");
    expect(asked).toEqual(["304|blob:first", "304|blob:late"]);
    expect(store.metrics.dropped).toBe(1);
  });

  it("clear() (logout / another account) revokes every copy, on screen or not", async () => {
    const { store, revoked, finish } = manual();
    store.want("blob:a", 304); store.want("blob:b", 304)();
    await finish("blob:a"); await finish("blob:b");
    store.clear();
    expect(revoked.sort()).toEqual(["blob:thumb-1", "blob:thumb-2"]);
    expect(store.peek("blob:a", 304)).toBeNull();
    expect(store.metrics).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("the copy is 2× the slot on a normal screen and 3× at most on a dense one, in steps of 16 px", () => {
    expect([thumbPx(150, 1), thumbPx(64, 1), thumbPx(48, 1), thumbPx(150, 2), thumbPx(150, 3), thumbPx(150, 4)]).toEqual([304, 128, 96, 304, 464, 464]);
  });
});

describe("useCoverThumb", () => {
  function Slot({ src, size, store }: { src: string | null; size: number; store: CoverThumbs }) {
    const url = useCoverThumb(src, size, store);
    return url ? <img data-slot src={url} alt="" /> : <i data-empty />;
  }

  it("a small slot shows the original at once, then the copy; a big slot shows the original and asks for no copy; unmounting releases it", async () => {
    const { store, asked, revoked, finish } = manual({ budgetBytes: 0 });
    const small = render(<Slot src="blob:a" size={150} store={store} />);
    expect(small.host.querySelector("img")!.getAttribute("src")).toBe("blob:a"); // never an empty cover while its copy is made
    await finish("blob:a");
    expect(small.host.querySelector("img")!.getAttribute("src")).toBe("blob:thumb-1");
    const big = render(<Slot src="blob:a" size={380} store={store} />);
    expect(big.host.querySelector("img")!.getAttribute("src")).toBe("blob:a");
    expect(asked).toEqual([`${thumbPx(150)}|blob:a`]);
    small.rerender(<Slot src={null} size={150} store={store} />);
    expect(revoked).toEqual(["blob:thumb-1"]); // budget 0: released, so it goes
  });

  it("a new cover shows at once (its original) while its copy is on its way, never the previous beat's picture", async () => {
    const { store, finish } = manual();
    const slot = render(<Slot src="blob:old" size={64} store={store} />);
    await finish("blob:old");
    slot.rerender(<Slot src="blob:new" size={64} store={store} />);
    expect(slot.host.querySelector("img")!.getAttribute("src")).toBe("blob:new");
    await finish("blob:new");
    expect(slot.host.querySelector("img")!.getAttribute("src")).toBe("blob:thumb-2");
  });
});

describe("makeThumb with the browser's decoder and encoder", () => {
  it("decodes the original, resizes it to the copy's size (shorter side = px, same proportions) and encodes it; a small original stays", async () => {
    const sizes = new Map([["blob:big", [900, 1200]], ["blob:small", [256, 256]]]);
    const resized: unknown[] = []; const drawn: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (src: string) => ({ blob: async () => Object.assign(new Blob(["x"], { type: "image/jpeg" }), { src }) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async (source: Blob & { src?: string } | { width: number; height: number }, options?: { resizeWidth?: number; resizeHeight?: number; resizeQuality?: string }) => {
      if (options?.resizeWidth) { resized.push(options); return { width: options.resizeWidth, height: options.resizeHeight!, close() {} }; }
      const [width, height] = sizes.get((source as { src: string }).src)!;
      return { width, height, close() {} };
    }));
    vi.stubGlobal("OffscreenCanvas", class { constructor(public width: number, public height: number) {}
      getContext() { return { drawImage: (...args: unknown[]) => drawn.push(args.slice(1)), imageSmoothingQuality: "low" }; }
      async convertToBlob(options: { type: string }) { return new Blob(["thumb"], { type: options.type }); } });
    const { makeThumb } = await import("../../src/lib/coverThumbs");
    const copy = await makeThumb("blob:big", 304);
    expect(copy?.type).toBe("image/webp");
    expect(resized).toEqual([{ resizeWidth: 304, resizeHeight: 405, resizeQuality: "high" }]);
    expect(drawn).toEqual([[0, 0, 304, 405]]);
    expect(await makeThumb("blob:small", 304)).toBeNull();
  });

  it("a card's Artwork shows its copy and the Drawer's keeps the original, when the browser can make copies", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ blob: async () => new Blob(["x"], { type: "image/jpeg" }) })));
    vi.stubGlobal("createImageBitmap", vi.fn(async (_source: unknown, options?: { resizeWidth: number; resizeHeight: number }) =>
      ({ width: options?.resizeWidth ?? 900, height: options?.resizeHeight ?? 900, close() {} })));
    vi.stubGlobal("OffscreenCanvas", class { getContext() { return { drawImage() {} }; } async convertToBlob() { return new Blob(["t"], { type: "image/webp" }); } });
    const created: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL: (blob: Blob) => { created.push(blob); return `blob:copy-${created.length}`; }, revokeObjectURL() {} }));
    const { Artwork } = await import("../../src/components/Artwork");
    const beat = { id: "b1", name: "One", image_base64: "blob:original", image_preview_base64: "blob:original", color: "#000", color2: "#111" };
    const card = render(<Artwork beat={beat} size={150} gallery />);
    expect(card.host.querySelector("img")!.getAttribute("src")).toBe("blob:original"); // at once, while its copy is made
    await flush(8);
    expect(card.host.querySelector("img")!.getAttribute("src")).toBe("blob:copy-1");
    expect(card.host.querySelector("img")!.getAttribute("decoding")).toBe("async");
    const drawer = render(<Artwork beat={beat} size={380} />);
    expect(drawer.host.querySelector("img")!.getAttribute("src")).toBe("blob:original");
  });
});
