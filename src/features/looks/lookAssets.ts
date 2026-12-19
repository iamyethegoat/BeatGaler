// Ola 8: the drawn pieces (/looks/*.svg, BeatGaler's own static files) are read once and drawn inline, so a piece with
// `tint: "HEAD"` can take the head's colour through `currentColor` (an <img> could not). The files only come from the repo, and
// they still go through a short allow list here: no scripts, no foreign content, no event handlers, no links out of the file.
import { useEffect, useState } from "react";

const cache = new Map<string, Promise<string | null>>();
const ready = new Map<string, string | null>();
const SAFE_SRC = /^\/looks\/[a-z0-9][a-z0-9-]{0,63}\.svg$/;
const DROP = new Set(["script", "foreignobject", "metadata", "iframe", "a", "style"]);

function clean(text: string): string | null {
  if (typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || doc.getElementsByTagName("parsererror").length) return null;
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (DROP.has(child.nodeName.toLowerCase())) { child.remove(); continue; }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const external = (name === "href" || name === "xlink:href") && !attr.value.startsWith("#");
        if (name.startsWith("on") || external) child.removeAttribute(attr.name);
      }
      walk(child);
    }
  };
  walk(root);
  const serializer = new XMLSerializer();
  return Array.from(root.childNodes).map((node) => serializer.serializeToString(node)).join("");
}

/** The inner markup of a piece's SVG (null while it loads, or when it cannot be used). */
export function loadPiece(src: string): Promise<string | null> {
  if (!SAFE_SRC.test(src)) return Promise.resolve(null);
  let pending = cache.get(src);
  if (!pending) {
    pending = (typeof fetch === "function" ? fetch(src, { credentials: "same-origin" }) : Promise.reject(new Error("no fetch")))
      .then((response) => (response.ok ? response.text() : null))
      .then((text) => (text ? clean(text) : null), () => null)
      .then((markup) => { ready.set(src, markup); if (markup === null) cache.delete(src); return markup; });
    cache.set(src, pending);
  }
  return pending;
}

/** Every id inside one drawn copy gets the copy's own suffix, so two pictures on a page never share a gradient or a clip. */
export function scopeIds(markup: string, suffix: string): string {
  return markup.replace(/\bid="([^"]+)"/g, `id="$1-${suffix}"`).replace(/url\(#([^)]+)\)/g, `url(#$1-${suffix})`).replace(/href="#([^"]+)"/g, `href="#$1-${suffix}"`);
}

export function usePiece(src: string | null): string | null {
  const [markup, setMarkup] = useState<string | null>(() => (src ? ready.get(src) ?? null : null));
  useEffect(() => {
    if (!src) { setMarkup(null); return; }
    if (ready.has(src)) { setMarkup(ready.get(src) ?? null); return; }
    let live = true;
    void loadPiece(src).then((value) => { if (live) setMarkup(value); });
    return () => { live = false; };
  }, [src]);
  return markup;
}

/** For tests: forget what was read. */
export function resetPieceCache() { cache.clear(); ready.clear(); }
