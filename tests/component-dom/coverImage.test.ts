// @vitest-environment jsdom
// Ola 0 — Portadas al subir: una imagen soltada sobre la tarjeta (o la incrustada en un MP3) se sube como el recorte del Drawer: cuadrado
// centrado, JPEG 0,94, como máximo 900 px (sin ampliar). Si ya es cuadrada y cabe, o el navegador no puede decodificarla, va la original.
// jsdom no decodifica ni codifica imágenes: se simulan createImageBitmap y el lienzo, y se mide qué se dibuja y qué se sube.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COVER_JPEG_QUALITY, COVER_PX, coverFileForUpload } from "../../src/lib/coverImage";
import { createBeatEditor } from "../../src/features/library/catalog/catalogBeatEditor";
import { readId3Metadata } from "../../src/features/import/webId3Metadata";
import { browserId3Reader } from "../../src/lib/id3BrowserParser";

let size = { width: 0, height: 0 };
const drawn: unknown[][] = [];
const encoded: Array<{ type?: string; quality?: unknown; width: number; height: number }> = [];
const closed = vi.fn();
beforeEach(() => {
  drawn.length = 0; encoded.length = 0; closed.mockReset();
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ ...size, close: closed })));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: (...args: unknown[]) => { drawn.push(args.slice(1)); } }) as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback, type?: string, quality?: unknown) {
    encoded.push({ type, quality, width: this.width, height: this.height });
    cb(new Blob([new Uint8Array(100)], { type: type ?? "image/png" }));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const image = (name = "cover.png", type = "image/png") => new File([new Uint8Array(4000)], name, { type });

describe("coverFileForUpload", () => {
  it("una imagen grande y apaisada → cuadrado centrado de 900 px en JPEG (como el recorte del Drawer)", async () => {
    size = { width: 1600, height: 1200 };
    const out = await coverFileForUpload(image("foto.final.png"));
    expect(out.name).toBe("foto.final.jpg"); expect(out.type).toBe("image/jpeg"); expect(out.size).toBe(100);
    expect(drawn).toEqual([[200, 0, 1200, 1200, 0, 0, COVER_PX, COVER_PX]]);
    expect(encoded).toEqual([{ type: "image/jpeg", quality: COVER_JPEG_QUALITY, width: COVER_PX, height: COVER_PX }]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("pequeña y no cuadrada → se recorta sin ampliar", async () => {
    size = { width: 300, height: 500 };
    await coverFileForUpload(image());
    expect(drawn).toEqual([[0, 100, 300, 300, 0, 0, 300, 300]]);
    expect(encoded[0]).toMatchObject({ width: 300, height: 300 });
  });

  it("ya cuadrada y ≤ 900 px, o sin poder decodificarla → la original, sin volver a codificar", async () => {
    size = { width: 900, height: 900 };
    const square = image(); expect(await coverFileForUpload(square)).toBe(square);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("cannot decode"); }));
    const odd = image("x.avif", "image/avif"); expect(await coverFileForUpload(odd)).toBe(odd);
    vi.stubGlobal("createImageBitmap", undefined);
    expect(await coverFileForUpload(odd)).toBe(odd);
    expect(encoded).toEqual([]);
  });

  it("una GIF (puede ser animada) se sube tal cual, aunque sea grande", async () => {
    size = { width: 2000, height: 1000 };
    const gif = image("loop.gif", "image/gif");
    expect(await coverFileForUpload(gif)).toBe(gif);
    expect(drawn).toEqual([]); expect(encoded).toEqual([]);
  });
});

describe("rutas de subida de portada", () => {
  it("soltar una imagen en la tarjeta sube la portada normalizada", async () => {
    size = { width: 3000, height: 3000 };
    const detail = { id: "b-1", name: "Mi beat", bpm: "140", key: "Am", tags: [], rating: 0, color: "#111", color2: "#222", version: "9", hasWav: false, playback: { fileId: "f", revision: "1" }, artwork: null, hasProject: false };
    const replaceBeat = vi.fn(async () => ({ status: "committed", operationId: "o", beatId: "b-1", version: "10", revision: "5", operation: {} }));
    const editor = createBeatEditor({ mutations: { getBeat: vi.fn(async () => detail), replaceBeat } as never, knownDto: () => undefined, loadProject: async () => null, errorMessage: String });
    expect(await editor.replaceArtwork("b-1", [{ kind: "file", file: image("big.png") }])).toMatchObject({ reading: "success" });
    const sent = (replaceBeat.mock.calls[0] as unknown as [{ files: { artwork: File } }])[0].files.artwork;
    expect(sent).toMatchObject({ name: "big.jpg", type: "image/jpeg", size: 100 });
    expect(drawn).toEqual([[0, 0, 3000, 3000, 0, 0, COVER_PX, COVER_PX]]);
  });

  it("la portada incrustada en un MP3 se importa normalizada", async () => {
    size = { width: 1400, height: 1400 };
    vi.spyOn(browserId3Reader, "read").mockImplementation((_file, handlers) => { handlers.onSuccess({ tags: { picture: { data: [1, 2, 3, 4], format: "image/png" } } }); });
    const { image_base64 } = await readId3Metadata(new File([new Uint8Array(10)], "a.mp3", { type: "audio/mpeg" }));
    expect(image_base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(drawn).toEqual([[0, 0, 1400, 1400, 0, 0, COVER_PX, COVER_PX]]);
  });

  it("la portada incrustada que ya cabe (o no se puede decodificar) se importa tal cual, con sus bytes", async () => {
    size = { width: 600, height: 600 };
    vi.spyOn(browserId3Reader, "read").mockImplementation((_file, handlers) => { handlers.onSuccess({ tags: { picture: { data: [1, 2, 3, 4], format: "image/png" } } }); });
    const { image_base64 } = await readId3Metadata(new File([new Uint8Array(10)], "a.mp3", { type: "audio/mpeg" }));
    expect(image_base64).toBe("data:image/png;base64,AQIDBA==");
    expect(encoded).toEqual([]);
  });
});
