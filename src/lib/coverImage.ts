// Portada para subir: el mismo formato que el recorte del Drawer (ImageCropModal): cuadrado, JPEG de calidad COVER_JPEG_QUALITY y
// como máximo COVER_PX de lado. Así una imagen soltada sobre la tarjeta o la portada incrustada en un MP3 no se suben a tamaño original.
export const COVER_PX = 900;
export const COVER_JPEG_QUALITY = 0.94;

/** Dibuja el cuadrado (sx, sy, size) de `source` en un lienzo de `out` × `out` píxeles. */
export function drawCoverCanvas(source: CanvasImageSource, sx: number, sy: number, size: number, out = COVER_PX): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = out;
  canvas.height = out;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not crop image");
  ctx.drawImage(source, sx, sy, size, size, 0, 0, out, out);
  return canvas;
}

/**
 * Cuadrado centrado de como máximo COVER_PX (sin ampliar) en JPEG. null = subir la imagen tal cual: ya es cuadrada y cabe, o este
 * navegador no puede decodificarla aquí (antes se subía siempre el original, así que nunca empeora).
 */
export async function squareCoverBlob(blob: Blob): Promise<Blob | null> {
  // Una GIF animada perdería la animación al pasar por el lienzo: se sube tal cual.
  if (blob.type === "image/gif") return null;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" }); } catch { return null; }
  try {
    const { width: w, height: h } = bitmap;
    const side = Math.min(w, h);
    if (!(side > 0) || (w === h && side <= COVER_PX)) return null;
    const canvas = drawCoverCanvas(bitmap, (w - side) / 2, (h - side) / 2, side, Math.min(COVER_PX, side));
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", COVER_JPEG_QUALITY));
  } catch { return null; } finally { bitmap.close?.(); }
}

/** Archivo de portada listo para subir (normalizado o el mismo si no hace falta). */
export async function coverFileForUpload(file: File): Promise<File> {
  const blob = await squareCoverBlob(file);
  if (!blob) return file;
  const base = (file.name || "").replace(/\.[^.]*$/, "") || "artwork";
  return new File([blob], `${base}.jpg`, { type: "image/jpeg" });
}

/** data URL de la portada normalizada; null si hay que conservar la original. */
export async function squareCoverDataUrl(blob: Blob): Promise<string | null> {
  const square = await squareCoverBlob(blob);
  if (!square) return null;
  return await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(square);
  });
}
