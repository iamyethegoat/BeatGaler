// jsdom no implementa layout ni medios: polyfills mínimos para montar el shell aprobado de la Gallery (la cabecera usa
// matchMedia/ResizeObserver; las portadas, canvas; el motor de audio usa HTMLMediaElement).
export function installDomPolyfills() {
  if (typeof window.matchMedia !== "function") (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
  if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === "undefined") (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (typeof (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver === "undefined") (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class { constructor(private cb: (entries: unknown[]) => void) {} observe(el: Element) { this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 }]); } unobserve() {} disconnect() {} takeRecords() { return []; } };
  const canvas = HTMLCanvasElement.prototype as unknown as { getContext: unknown };
  // Contexto 2D inerte: cualquier método es no-op; las lecturas de píxeles devuelven buffers vacíos del tamaño pedido.
  const image = (w: number, h: number) => ({ data: new Uint8ClampedArray(Math.max(1, w | 0) * Math.max(1, h | 0) * 4), width: w | 0, height: h | 0 });
  canvas.getContext = () => new Proxy({}, { get(_t, key) {
    if (key === "measureText") return () => ({ width: 0 });
    if (key === "createLinearGradient" || key === "createRadialGradient" || key === "createPattern") return () => ({ addColorStop() {} });
    if (key === "createImageData" || key === "getImageData") return (a: number | { width: number; height: number }, b?: number, c?: number, d?: number) => (typeof a === "object" ? image(a.width, a.height) : image(c ?? a, d ?? (b ?? 1)));
    if (key === "canvas") return document.createElement("canvas");
    if (typeof key === "string") return () => undefined;
    return undefined;
  }, set() { return true; } });
  (HTMLCanvasElement.prototype as unknown as { toDataURL: unknown }).toDataURL = () => "data:image/png;base64,";
  const media = HTMLMediaElement.prototype as unknown as { play: unknown; pause: unknown; load: unknown };
  media.play = () => Promise.resolve(); media.pause = () => {}; media.load = () => {};
  const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
  if (!url.createObjectURL) { url.createObjectURL = () => `blob:fake/${Math.random().toString(36).slice(2)}`; url.revokeObjectURL = () => {}; }
}
