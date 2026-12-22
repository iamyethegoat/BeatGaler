// Display-size covers (coverThumbs.ts): the copy itself. Shared by the Worker that makes them (coverThumbs.worker.ts) and by the page
// where no Worker can; no React or DOM state here.

/** An original at most this much bigger than the copy is shown as it is. */
const WORTH = 1.2;

async function encode(bitmap: ImageBitmap, width: number, height: number): Promise<Blob | null> {
  const offscreen = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) : null;
  const canvas = offscreen ?? Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height); // the size again: a browser that ignores resizeWidth/Height still gets the copy's size
  // WebP keeps a cover's transparency and is small; a browser without its encoder answers PNG, which is fine at this size.
  if (offscreen) return offscreen.convertToBlob({ type: "image/webp", quality: 0.9 });
  return new Promise((resolve) => (canvas as HTMLCanvasElement).toBlob(resolve, "image/webp", 0.9));
}

/** The copy of `blob` whose shorter side is `px` (the same proportions: the slot crops it as it cropped the original). null = show the original. */
export async function thumbOfBlob(blob: Blob, px: number): Promise<Blob | null> {
  if (blob.type === "image/gif" || blob.type === "image/svg+xml") return null; // the animation / the vector stay as they are
  const full = await createImageBitmap(blob, { imageOrientation: "from-image" });
  let small: ImageBitmap | null = null;
  try {
    const side = Math.min(full.width, full.height);
    if (!(side > px * WORTH)) return null;
    const width = Math.max(1, Math.round((full.width * px) / side)); const height = Math.max(1, Math.round((full.height * px) / side));
    small = await createImageBitmap(full, { resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
    return await encode(small, width, height);
  } finally { full.close(); small?.close(); }
}

