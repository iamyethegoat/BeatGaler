// P-4: la cola que publica varios beats (generar y subir cada uno) y de dónde salen el audio y la portada, con dobles
// (sin Google ni Telegram).
import { describe, expect, it, vi } from "vitest";
import { createPublishQueue, type PublishItem, type PublishQueuePorts } from "../../src/features/publishing/publishQueue";
import { loadPublisherSources } from "../../src/features/publishing/publisherSources";
import { YouTubeAccessExpired } from "../../src/features/publishing/youtubeUpload";
import type { CatalogBeatFile } from "../../src/features/library/catalog/catalogCommandsApi";

const audio = new Blob(["audio"]);
const cover = new Blob(["cover"]);
const channel = { id: "UC1", name: "Canal", avatarUrl: null };
const details = (title: string) => ({ title, description: "", tags: [], visibility: "private" as const, publishAt: null });
const item = (beatId: string, over: Partial<PublishItem> = {}): PublishItem => ({ beatId, image: null, details: details(beatId), ...over });
const linkOf = (title: string) => `https://www.youtube.com/watch?v=${title}`;
type Send = (token: string, signal: AbortSignal, progress: (percent: number) => void) => Promise<string>;

/** Dobles: cada vídeo generado recuerda de qué audio e imagen salió, y cada subida devuelve un enlace con su título. */
function setup(over: Partial<PublishQueuePorts> & { send?: (title: string) => Send } = {}) {
  const { send: sending, ...ports } = over;
  let clock = 1_000;
  const sends: Array<{ title: string; token: string }> = [];
  const all = {
    loadSources: vi.fn(async (_beatId: string) => ({ audio, artwork: cover as Blob | null })),
    render: vi.fn(async (_audio: Blob, _image: Blob, _signal: AbortSignal, progress: (percent: number) => void) => { progress(40); return new Blob(["video"], { type: "video/mp4" }); }),
    connect: vi.fn(async () => ({ channel, token: "tok", expiresAt: clock + 3_600_000 })),
    startUpload: vi.fn((sent: { title: string }, _video: Blob) => ({
      send: (async (token, signal, progress) => {
        sends.push({ title: sent.title, token });
        if (sending) return sending(sent.title)(token, signal, progress);
        progress(50);
        return linkOf(sent.title);
      }) as Send,
    })),
    revoke: vi.fn(async () => {}),
    now: () => clock,
    ...ports,
  };
  const queue = createPublishQueue(all);
  const stages = () => queue.getSnapshot().items.map((entry) => `${entry.beatId}:${entry.stage}`);
  return { ports: all, queue, sends, stages, advance: (ms: number) => { clock += ms; } };
}

describe("cola de publicación", () => {
  it("publica cada beat en orden: genera su vídeo, lo sube con el permiso del canal y deja su enlace", async () => {
    const { ports, queue, sends, stages } = setup();
    await queue.connect();
    expect(queue.getSnapshot().channel).toEqual(channel);
    expect(ports.loadSources).not.toHaveBeenCalled();
    const seen: string[] = [];
    queue.subscribe(() => { const now = stages().join(" "); if (seen.at(-1) !== now) seen.push(now); });
    await queue.publish([item("a"), item("b")]);
    expect(seen).toEqual([
      "a:waiting b:waiting", "a:generating b:waiting", "a:uploading b:waiting",
      "a:published b:waiting", "a:published b:generating", "a:published b:uploading", "a:published b:published",
    ]);
    expect(queue.getSnapshot()).toMatchObject({ running: false, error: null });
    expect(queue.getSnapshot().items.map((entry) => entry.url)).toEqual([linkOf("a"), linkOf("b")]);
    expect(ports.loadSources.mock.calls.map(([beatId]) => beatId)).toEqual(["a", "b"]);
    expect(ports.render).toHaveBeenNthCalledWith(1, audio, cover, expect.any(AbortSignal), expect.any(Function));
    expect(sends).toEqual([{ title: "a", token: "tok" }, { title: "b", token: "tok" }]);
  });
  it("usa la imagen elegida en vez de la portada, y sin ninguna de las dos ese beat falla con el motivo", async () => {
    const chosen = new Blob(["otra"]);
    const { ports, queue } = setup({ loadSources: vi.fn(async () => ({ audio, artwork: null })) });
    await queue.connect();
    await queue.publish([item("a", { image: chosen }), item("b")]);
    expect(ports.render).toHaveBeenCalledExactlyOnceWith(audio, chosen, expect.any(AbortSignal), expect.any(Function));
    expect(queue.getSnapshot().items).toMatchObject([{ stage: "published" }, { stage: "failed", error: "This beat has no cover. Choose an image for it." }]);
  });
  it("si un beat falla los demás se publican, y al publicar de nuevo solo se repite el fallido", async () => {
    let broken = true;
    const { ports, queue, sends, stages } = setup({
      loadSources: vi.fn(async (beatId: string) => { if (beatId === "b" && broken) throw new Error("This beat has no available audio."); return { audio, artwork: cover }; }),
    });
    await queue.connect();
    await queue.publish([item("a"), item("b"), item("c")]);
    expect(stages()).toEqual(["a:published", "b:failed", "c:published"]);
    expect(queue.getSnapshot().items[1].error).toBe("This beat has no available audio.");
    broken = false;
    await queue.publish([item("a"), item("b"), item("c")]);
    expect(stages()).toEqual(["a:published", "b:published", "c:published"]);
    expect(ports.render).toHaveBeenCalledTimes(3);
    expect(sends.map((sent) => sent.title)).toEqual(["a", "c", "b"]);
  });
  it("si la subida falla conserva el vídeo y la subida: publicar de nuevo la continúa sin generar otra vez", async () => {
    let fail = true;
    const { ports, queue, sends } = setup({ send: (title) => async () => { if (fail) throw new Error("YouTube API HTTP 500"); return linkOf(title); } });
    await queue.connect();
    await queue.publish([item("a")]);
    expect(queue.getSnapshot().items).toMatchObject([{ stage: "failed", error: "YouTube API HTTP 500", url: null }]);
    fail = false;
    await queue.publish([item("a")]);
    expect(queue.getSnapshot().items).toMatchObject([{ stage: "published", url: linkOf("a") }]);
    expect(ports.render).toHaveBeenCalledTimes(1);
    expect(ports.startUpload).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(2);
  });
  it("con otros datos abre otra subida del mismo vídeo; con otra imagen lo genera de nuevo", async () => {
    const { ports, queue } = setup({ send: () => async () => { throw new Error("sin red"); } });
    await queue.connect();
    await queue.publish([item("a")]);
    await queue.publish([item("a", { details: details("Otro título") })]);
    expect(ports.render).toHaveBeenCalledTimes(1);
    expect(ports.startUpload).toHaveBeenCalledTimes(2);
    await queue.publish([item("a", { image: new Blob(["otra"]), details: details("Otro título") })]);
    expect(ports.render).toHaveBeenCalledTimes(2);
    expect(ports.startUpload).toHaveBeenCalledTimes(3);
  });
  it("un beat ya publicado con los mismos datos no se envía dos veces (ni se avisa dos veces de que está publicado)", async () => {
    const onPublished = vi.fn();
    const { ports, queue, sends } = setup({ onPublished });
    await queue.connect();
    await queue.publish([item("a")]);
    await queue.publish([item("a")]);
    expect(sends).toHaveLength(1);
    expect(onPublished.mock.calls).toEqual([["a", linkOf("a")]]);
    expect(ports.render).toHaveBeenCalledTimes(1);
    expect(queue.getSnapshot().items).toMatchObject([{ stage: "published", url: linkOf("a") }]);
  });
  it("sin canal, o con el permiso caducado, no genera ni sube nada y lo dice", async () => {
    const { ports, queue, advance } = setup();
    await queue.publish([item("a")]);
    expect(queue.getSnapshot()).toMatchObject({ running: false, error: "Connect your YouTube channel first." });
    await queue.connect();
    advance(3_600_001);
    await queue.publish([item("a")]);
    expect(queue.getSnapshot()).toMatchObject({ channel: null, error: "Your Google session expired. Connect again." });
    expect(ports.loadSources).not.toHaveBeenCalled();
  });
  it("si Google rechaza el permiso a mitad, se detiene, pide conectar y al volver continúa esa subida", async () => {
    let expired = true;
    const { ports, queue, stages } = setup({ send: (title) => async () => { if (expired) throw new YouTubeAccessExpired(); return linkOf(title); } });
    await queue.connect();
    await queue.publish([item("a"), item("b")]);
    expect(stages()).toEqual(["a:waiting", "b:waiting"]);
    expect(queue.getSnapshot()).toMatchObject({ channel: null, running: false, error: "Your Google session expired. Connect again." });
    expect(ports.render).toHaveBeenCalledTimes(1);
    expired = false;
    await queue.connect();
    await queue.publish([item("a"), item("b")]);
    expect(stages()).toEqual(["a:published", "b:published"]);
    expect(ports.render).toHaveBeenCalledTimes(2);
    expect(ports.startUpload).toHaveBeenCalledTimes(2);
  });
  it("cancelar detiene el beat en curso sin error y deja el resto en espera", async () => {
    const render = vi.fn((_a: Blob, _i: Blob, signal: AbortSignal) => new Promise<Blob>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Video generation cancelled."))); }));
    const { queue, stages } = setup({ render });
    await queue.connect();
    const running = queue.publish([item("a"), item("b")]);
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    expect(queue.getSnapshot().running).toBe(true);
    queue.cancel();
    await running;
    expect(stages()).toEqual(["a:waiting", "b:waiting"]);
    expect(queue.getSnapshot()).toMatchObject({ running: false, error: null });
    expect(render).toHaveBeenCalledTimes(1);
  });
  it("mientras publica no acepta otra publicación", async () => {
    let release: (link: string) => void = () => {};
    const { queue, sends } = setup({ send: () => () => new Promise<string>((resolve) => { release = resolve; }) });
    await queue.connect();
    const running = queue.publish([item("a")]);
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    await queue.publish([item("b")]);
    expect(queue.getSnapshot().items.map((entry) => entry.beatId)).toEqual(["a"]);
    release(linkOf("a"));
    await running;
    expect(queue.getSnapshot().items).toMatchObject([{ stage: "published" }]);
  });
  it("recuerda el canal entre visitas: lo ofrece al abrir, lo reconecta sin elegir cuenta y desconectar lo olvida", async () => {
    let kept: typeof channel | null = null;
    const remembered = { load: () => kept, save: (next: typeof channel | null) => { kept = next; } };
    const first = setup({ remembered });
    expect(first.queue.getSnapshot().remembered).toBeNull();
    await first.queue.connect();
    expect(first.ports.connect).toHaveBeenLastCalledWith(expect.anything(), false);
    expect(kept).toEqual(channel);
    // Otra visita: el canal se ofrece, pero sin permiso de Google no hay canal conectado.
    const second = setup({ remembered });
    expect(second.queue.getSnapshot()).toMatchObject({ channel: null, remembered: channel });
    await second.queue.connect();
    expect(second.ports.connect).toHaveBeenLastCalledWith(expect.anything(), true);
    await second.queue.disconnect();
    expect(kept).toBeNull();
    expect(second.queue.getSnapshot()).toMatchObject({ channel: null, remembered: null });
  });
  it("desconectar olvida el canal y pide a Google retirar el permiso", async () => {
    const { ports, queue } = setup({ revoke: vi.fn(async () => { throw new Error("sin red"); }) });
    await queue.connect();
    await queue.disconnect();
    expect(ports.revoke).toHaveBeenCalledExactlyOnceWith("tok");
    expect(queue.getSnapshot()).toMatchObject({ channel: null, error: null });
  });
  it("si conectar falla lo dice, y cerrar detiene el trabajo y olvida vídeos y permiso", async () => {
    const refused = setup({ connect: vi.fn(async () => { throw new Error("YouTube publishing is not available in this environment."); }) });
    await refused.queue.connect();
    expect(refused.queue.getSnapshot()).toMatchObject({ channel: null, connecting: false, error: "YouTube publishing is not available in this environment." });
    const { ports, queue } = setup();
    await queue.connect();
    await queue.publish([item("a")]);
    queue.close();
    expect(queue.getSnapshot()).toMatchObject({ channel: null, items: [], running: false });
    await queue.publish([item("b")]);
    expect(ports.loadSources).toHaveBeenCalledTimes(1);
  });
});

describe("audio y portada del beat para el Publisher", () => {
  const file = (over: Partial<CatalogBeatFile>) => ({ fileId: "f", role: "MASTER", current: true, status: "ACTIVE", ...over }) as CatalogBeatFile;
  const blobs: Record<string, Blob> = { audio: new Blob(["a"]), portada: new Blob(["p"]) };
  const media = { downloadFile: vi.fn(async (fileId: string) => ({ blob: blobs[fileId] })) };

  it("descarga el audio vigente y la portada vigente, no versiones antiguas ni borradas", async () => {
    media.downloadFile.mockClear();
    const mutations = { listBeatFiles: async () => [
      file({ fileId: "viejo", current: false }), file({ fileId: "audio" }),
      file({ fileId: "portada-borrada", role: "ARTWORK", status: "DELETED" }), file({ fileId: "portada", role: "ARTWORK" }),
      file({ fileId: "proyecto", role: "PROJECT" }),
    ] };
    const sources = await loadPublisherSources("beat-1", { mutations, media });
    expect(sources).toEqual({ audio: blobs.audio, artwork: blobs.portada });
    expect(sources.audio).toBe(blobs.audio);
    expect(sources.artwork).toBe(blobs.portada);
    expect(media.downloadFile.mock.calls.map(([id]) => id).sort()).toEqual(["audio", "portada"]);
  });
  it("sin portada devuelve solo el audio; sin audio no descarga nada", async () => {
    media.downloadFile.mockClear();
    const only = await loadPublisherSources("beat-1", { mutations: { listBeatFiles: async () => [file({ fileId: "audio" })] }, media });
    expect(only.artwork).toBeNull();
    media.downloadFile.mockClear();
    await expect(loadPublisherSources("beat-1", { mutations: { listBeatFiles: async () => [file({ fileId: "portada", role: "ARTWORK" })] }, media })).rejects.toThrow("This beat has no available audio.");
    expect(media.downloadFile).not.toHaveBeenCalled();
  });
});
