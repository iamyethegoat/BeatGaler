// @vitest-environment node
// Subida de una carpeta entera: qué entra, qué queda fuera, qué viaja con cada beat y qué pasa cuando algo falla.
import { gzipSync } from "node:zlib";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { createBulkImport, roomFor, type BulkPorts } from "../../src/features/import/bulk/bulkImport";
import { readFilenameHints } from "../../src/features/analysis/filenameHints";
import { fillDetails } from "../../src/features/import/beatFacts";
import { readProjectDetails } from "../../src/features/import/bulk/beatDetails";
import { freeName, planFolder } from "../../src/features/import/bulk/bulkPlan";
import { droppedFolder, pickedFiles, type FolderFile } from "../../src/features/import/bulk/folderFiles";
import { packProject } from "../../src/features/import/bulk/projectPackage";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { UnconvertibleWavError } from "../../src/features/import/unconvertibleWavError";
import { reportError } from "../../src/features/analytics/analytics";

vi.mock("../../src/features/analytics/analytics", () => ({ reportError: vi.fn() }));

const DAY = 86_400_000;
/** Un archivo con tamaño aparente, sin reservar sus bytes. */
const f = (path: string, size = 5_000_000, modified = DAY * 400): FolderFile => {
  const file = new File(["x"], path.split("/").pop()!, { lastModified: modified });
  Object.defineProperty(file, "size", { value: size });
  return { path, file };
};
const real = (path: string, content: BlobPart): FolderFile => ({ path, file: new File([content], path.split("/").pop()!) });
const noOrigin = async () => ({ madeBy: null, seconds: null });
const plan = (files: FolderFile[], names: string[] = []) => planFolder(files, new Set(names), noOrigin);

function flp({ tempo, samples }: { tempo: number; samples: string[] }) {
  const events: number[] = [156, ...new Uint8Array(new Uint32Array([tempo * 1000]).buffer), 10, 1, 70, 1, 2];
  for (const sample of samples) {
    const text = [...new Uint8Array(new Uint16Array([...sample, "\0"].map((c) => c.charCodeAt(0))).buffer)];
    events.push(196); let n = text.length; while (n > 127) { events.push((n & 127) | 128); n >>= 7; } events.push(n, ...text);
  }
  return new Uint8Array([...Buffer.from("FLhd"), 6, 0, 0, 0, 0, 0, 1, 0, 96, 0, ...Buffer.from("FLdt"), 0, 0, 0, 0, ...events]);
}

describe("lo que los archivos ya dicen", () => {
  it("tempo y tonalidad del título, sin inventarlos", () => {
    const said = (name: string) => { const { bpm, key } = readFilenameHints(name); return `${bpm}/${key}`; };
    expect(["-kilo-luna-130bpm-c-minor-", "luna-107bpm-bb-mayor-", "Luna F#m 140", "202 [135 A]", "tren 808 222 [140 Am]", "montaña [140 b]", "Luna [128]", "Luna 146 C", "Luna [130 Bb minor, C major]"].map(said))
      .toEqual(["130/cm", "107/Bb", "140/f#m", "135/A", "140/am", "140/B", "128/", "146/C", "130/bbm"]);
    expect(["Luna (100% free)", "Plan A", "Beat 808", "111", "Idea (2)"].map(said)).toEqual(["/", "/", "/", "/", "/"]);
  });
  it("tempo y samples de un proyecto de FL Studio y de Ableton; uno dañado no dice nada", async () => {
    const long = `C:\\packs\\${"a".repeat(90)}\\kick.wav`;
    expect(await readProjectDetails(new File([flp({ tempo: 142, samples: [long, "%FLStudioFactoryData%\\Data\\808.wav"] })], "a.flp"))).toEqual({ bpm: "142", samples: ["kick.wav"] });
    const als = gzipSync('<Ableton><Tempo><LomId Value="0" /><Manual Value="128.5" /></Tempo><FileRef><Path Value="/Users/p/Drum &amp; Bass.wav" /></FileRef></Ableton>');
    expect(await readProjectDetails(new File([als], "a.als"))).toEqual({ bpm: "128.5", samples: ["Drum & Bass.wav"] });
    expect(await readProjectDetails(new File(["nada"], "a.als"))).toEqual({ bpm: "", samples: null });
  });
});

describe("planFolder", () => {
  it("dos beats con el mismo nombre entran con nombres distintos, siempre los mismos", async () => {
    const files = [f("2023/Luna.mp3", 5_000_000), f("2025/Luna.mp3", 6_000_000)];
    expect((await plan(files)).beats.map((b) => b.name)).toEqual(["Luna", "Luna 2"]);
    expect((await plan([...files].reverse())).beats.map((b) => `${b.id}=${b.name}`)).toEqual(["2023/Luna.mp3=Luna", "2025/Luna.mp3=Luna 2"]);
  });
  it("lo que ya está en la biblioteca no se repite; FLAC y proyectos sin audio quedan fuera con su motivo", async () => {
    const { beats, leftOut } = await plan([f("Luna.mp3"), f("Sol.mp3"), f("Mar.flac"), f("Idea/Idea.flp", 9000)], ["luna"]);
    expect(beats.map((b) => b.name)).toEqual(["Sol"]);
    expect(Object.fromEntries(leftOut.map((x) => [x.name, x.why]))).toEqual({ Luna: "Already in your library", "Mar.flac": "Only MP3 and WAV for now", Idea: "Project without an MP3 or WAV" });
  });
  it("solo abre los audios que el nombre no colocó y que están junto a un proyecto", async () => {
    const origin = vi.fn(async () => ({ madeBy: "FL Studio" as const, seconds: 150 }));
    const { beats } = await planFolder([f("a/Luna.flp", 9000, DAY), f("a/Luna.mp3"), f("a/otro nombre.mp3", 5_000_000, DAY * 90), f("b/Suelto.mp3")], new Set(), origin);
    expect(origin).toHaveBeenCalledTimes(1);
    expect(beats.map((b) => b.name)).toEqual(["Luna", "otro nombre", "Suelto"]);
  });
  it("la portada es la imagen de la carpeta del beat: la que se llama como él, o la única si no hay más beats", async () => {
    const { beats } = await plan([
      f("Especial/Especial D 138 (prod. x).mp3"), f("Especial/Especial.png"), f("Especial/Especial2.png"), f("Especial/._Especial.png"),
      f("Luna/Luna.flp", 9000), f("Luna/Luna [140].mp3"), f("Luna/foto.JPG"),
      f("Pack/Uno.mp3"), f("Pack/Dos.mp3"), f("Pack/unknown.png"), f("Pack/dos.webp"),
      f("Varias/Sol.mp3"), f("Varias/a.jpg"), f("Varias/b.jpg"), f("Sin/Mar.mp3"),
    ]);
    expect(Object.fromEntries(beats.map((b) => [b.name, b.cover]))).toEqual({ "Especial D 138 (prod. x)": "Especial/Especial.png", "Luna [140]": "Luna/foto.JPG", Uno: undefined, Dos: "Pack/dos.webp", Sol: undefined, Mar: undefined });
  });
  it("los nombres largos se cortan a 50 sin chocar", () => {
    const taken = new Set<string>(), long = "x".repeat(80);
    expect(freeName(long, taken)).toHaveLength(50);
    expect(freeName(long, taken)).toBe(`${"x".repeat(48)} 2`);
  });
});

describe("packProject", () => {
  const files = [real("a/Luna.flp", "p"), real("a/Sol.flp", "q"), real("a/kick.wav", "k"), real("a/snare.wav", "s"), real("Packs/hat.wav", "h"), real("a/Stems/drums.wav", "d"), real("a/Stems 2/drums.wav", "e")];
  const byName = new Map<string, string[]>();
  for (const { path } of files) byName.set(path.split("/").pop()!, [...(byName.get(path.split("/").pop()!) ?? []), path]);
  const source = { files: new Map(files.map((x) => [x.path, x.file])), byName };
  const input = { name: "Luna", project: { files: ["a/Luna.flp"], content: ["a/kick.wav", "a/snare.wav"], sharedContent: true }, details: { bpm: "", samples: ["kick.wav", "hat.wav", "gone.wav"] }, stems: ["a/Stems/drums.wav", "a/Stems 2/drums.wav"], source, maxBytes: null };
  const inside = async (file: File) => Object.keys((await JSZip.loadAsync(await file.arrayBuffer())).files).sort();
  it("lleva el proyecto, los samples que usa (también de otra carpeta) y los stems; cuenta los que faltan", async () => {
    const packed = (await packProject(input))!;
    expect(await inside(packed.file)).toEqual(["Luna.flp", "Stems/drums 2.wav", "Stems/drums.wav", "hat.wav", "kick.wav"]);
    expect(packed).toMatchObject({ missing: 1, withoutStems: false, flags: { hasFlp: true, hasAls: false, hasSamples: true } });
  });
  it("si no se sabe qué usa, lleva todo lo de su carpeta", async () => {
    expect(await inside((await packProject({ ...input, details: null, stems: [] }))!.file)).toEqual(["Luna.flp", "kick.wav", "snare.wav"]);
  });
  it("si no cabe en el plan, primero deja los stems y después el proyecto", async () => {
    const big = new Map(source.files).set("a/Stems/drums.wav", f("d.wav", 900_000).file);
    expect(await packProject({ ...input, source: { files: big, byName }, maxBytes: 100_000 })).toMatchObject({ withoutStems: true });
    expect(await packProject({ ...input, maxBytes: 10 })).toBeNull();
  });
});

describe("la subida", () => {
  const committed = { status: "committed", beatId: "b" } as never;
  const apiError = (code: string) => new CatalogApiError(409, code, code, {});
  function setup(over: Partial<BulkPorts> = {}, files = ["A", "B", "C", "D"].map((n) => f(`${n}${n}${n}.mp3`))) {
    const ports: BulkPorts = {
      importBeat: vi.fn(async () => committed), library: async () => ({ names: new Set<string>(), used: 0 }), limits: () => ({ maxBeats: 20, projects: true, maxProjectBytes: null }),
      onImported: vi.fn(), refreshLibrary: vi.fn(), fillDetails: vi.fn(async () => {}), listen: vi.fn(async () => ({ bpm: null, key: null })), online: async () => {}, convertWav: async (wav) => new File(["m"], `${wav.name}.mp3`), wait: async () => {},
      readTags: async () => ({ bpm: "", key: "", tags: [], image_base64: null, rating: 0 }), plan: (a, b) => planFolder(a, b, noOrigin), ...over,
    };
    return { ports, bulk: createBulkImport(ports), files, sent: () => (ports.importBeat as ReturnType<typeof vi.fn>).mock.calls.map(([x]) => x.beat.name as string) };
  }
  it("sube todos y lo cuenta", async () => {
    const { bulk, files, ports, sent } = setup();
    await bulk.read(files); await bulk.start();
    expect(sent().sort()).toEqual(["AAA", "BBB", "CCC", "DDD"]);
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", added: 4, settled: 4, remaining: [], notes: [] });
    expect(ports.onImported).toHaveBeenCalledTimes(4);
  });
  it("si no caben todos, no sube ninguno; quitando beats de la lista ya caben", async () => {
    const limits = { maxBeats: 20, projects: true, maxProjectBytes: null };
    const { bulk, files, sent } = setup({ library: async () => ({ names: new Set(), used: 17 }) });
    await bulk.read(files);
    expect(roomFor(bulk.getSnapshot(), limits)).toEqual({ fits: false, free: 3 });
    await bulk.start();
    expect(sent()).toEqual([]);
    bulk.remove("AAA.mp3");
    await bulk.start();
    expect(sent()).toHaveLength(3);
  });
  it("lo que quedó fuera se puede meter, con un nombre libre", async () => {
    const { bulk } = setup({ library: async () => ({ names: new Set(["aaa"]), used: 1 }) });
    await bulk.read([f("AAA.mp3")]);
    bulk.include("AAA.mp3");
    expect(bulk.getSnapshot()).toMatchObject({ beats: [{ name: "AAA 2" }], leftOut: [] });
  });
  it("un fallo no detiene a los demás y «Try again» sube solo lo que falta", async () => {
    let broken = true;
    const importBeat = vi.fn(async ({ beat }: { beat: { name: string } }) => { if (broken && beat.name === "BBB") throw new Error("network"); return committed; });
    const { bulk, files } = setup({ importBeat: importBeat as never });
    await bulk.read(files); await bulk.start();
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", added: 3, remaining: [{ name: "BBB" }], notes: [{ name: "BBB" }] });
    broken = false; importBeat.mockClear();
    await bulk.start();
    expect(importBeat).toHaveBeenCalledTimes(1);
    expect(bulk.getSnapshot()).toMatchObject({ added: 4, remaining: [], notes: [] });
  });
  it("una subida sin confirmar nunca se envía otra vez", async () => {
    const importBeat = vi.fn(async () => ({ status: "uncertain" }) as never);
    const { bulk } = setup({ importBeat });
    await bulk.read([f("AAA.mp3")]); await bulk.start(); await bulk.start();
    expect(importBeat).toHaveBeenCalledTimes(1);
    expect(bulk.getSnapshot()).toMatchObject({ added: 0, remaining: [], notes: [{ name: "AAA" }] });
  });
  it("Stop deja llegar lo que va en camino y no empieza nada más", async () => {
    const arrive: Array<() => void> = [];
    const { bulk, files, sent } = setup({ importBeat: vi.fn(() => new Promise((r) => arrive.push(() => r(committed)))) as never });
    await bulk.read(files);
    const run = bulk.start();
    await vi.waitFor(() => expect(arrive).toHaveLength(2));
    bulk.stop(); arrive.forEach((go) => go()); await run;
    expect(sent()).toHaveLength(2);
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", added: 2, remaining: [{}, {}] });
  });
  it("si el servidor dice que el plan está lleno, para", async () => {
    const { bulk, files } = setup({ importBeat: vi.fn(async () => { throw apiError("QUOTA_EXCEEDED"); }) });
    await bulk.read(files); await bulk.start();
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", full: true, added: 0 });
    expect(bulk.getSnapshot().remaining).toHaveLength(4);
  });
  it("un plan sin proyectos sube solo el audio; un WAV lleva su MP3; uno que no se abre no se reintenta", async () => {
    const convertWav = vi.fn(async (wav: File) => { if (wav.name === "Mal.wav") throw new UnconvertibleWavError("x"); return new File(["m"], "m.mp3"); });
    const { bulk, ports } = setup({ convertWav, limits: () => ({ maxBeats: null, projects: false, maxProjectBytes: 0 }) });
    await bulk.read([f("a/Luna.flp", 9000), f("a/Luna.wav", 30_000_000), f("b/Mal.wav", 30_000_000)]); await bulk.start();
    const [[{ files }]] = (ports.importBeat as ReturnType<typeof vi.fn>).mock.calls;
    expect([files.master.name, files.wav.name, files.project]).toEqual(["m.mp3", "Luna.wav", undefined]);
    expect(convertWav).toHaveBeenCalledTimes(2);
    expect(bulk.getSnapshot().notes).toMatchObject([{ name: "Mal", why: "This WAV can’t be opened" }]);
  });
  it("sin portada dentro del audio, sube la imagen de su carpeta; la de dentro manda", async () => {
    const inside = "data:image/png;base64,AAAA";
    const { bulk, ports } = setup({ readTags: async (file) => ({ bpm: "", key: "", tags: [], image_base64: file.name === "Sol.mp3" ? inside : null, rating: 0 }) });
    await bulk.read([f("Luna/Luna.mp3"), f("Luna/cover.jpg"), f("Sol/Sol.mp3"), f("Sol/cover.jpg"), f("Mar/Mar.mp3")]); await bulk.start();
    const sent = Object.fromEntries((ports.importBeat as ReturnType<typeof vi.fn>).mock.calls.map(([x]) => [x.beat.name, [x.files.artwork?.name, x.beat.image_base64]]));
    expect(sent).toEqual({ Luna: ["cover.jpg", null], Sol: [undefined, inside], Mar: [undefined, null] });
  });
  it("cerrar la ventana mientras sube no la detiene; cerrarla al leer sí la olvida", async () => {
    const { bulk, files } = setup();
    await bulk.read(files);
    const run = bulk.start(); bulk.hide();
    expect(bulk.getSnapshot()).toMatchObject({ phase: "uploading", open: false });
    await run;
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", open: false, added: 4 });
    bulk.show(); bulk.hide();
    const late = bulk.read(files); bulk.hide(); await late;
    expect(bulk.getSnapshot().phase).toBe("idle");
  });
});

describe("BPM y tonalidad por el audio", () => {
  const heard = (value: string, review = false) => ({ value, source: "audio" as const, review, alternatives: [] });
  const committed = async ({ beat }: { beat: { name: string } }) => ({ status: "committed", beatId: `id-${beat.name}` }) as never;
  function setup(over: Partial<BulkPorts>) {
    const ports: BulkPorts = { importBeat: vi.fn(committed) as never, library: async () => ({ names: new Set<string>(), used: 0 }), limits: () => null, onImported: vi.fn(), refreshLibrary: vi.fn(), online: async () => {}, wait: async () => {},
      readTags: async () => ({ bpm: "", key: "", tags: [], image_base64: null, rating: 0 }), plan: (a, b) => planFolder(a, b, noOrigin), fillDetails: vi.fn(async () => {}), listen: vi.fn(async () => ({ bpm: heard("140"), key: heard("cm") })), ...over };
    return { ports, bulk: createBulkImport(ports) };
  }
  it("los beats entran sin esperar al análisis, y el dato llega después", async () => {
    let answer = () => {};
    const { bulk, ports } = setup({ listen: vi.fn(() => new Promise((r) => { answer = () => r({ bpm: heard("140"), key: heard("cm") }); })) as never });
    await bulk.read([f("AAA.mp3"), f("BBB.mp3"), f("CCC.mp3")]); await bulk.start();
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", added: 3, listening: 3 });
    expect(ports.listen).toHaveBeenCalledTimes(1); // de uno en uno
    bulk.hide();
    for (let left = 2; left >= 0; left--) { answer(); await vi.waitFor(() => expect(bulk.getSnapshot().listening).toBe(left)); await Promise.resolve(); }
    expect(ports.fillDetails).toHaveBeenCalledTimes(3);
    expect(ports.fillDetails).toHaveBeenCalledWith("id-AAA", { bpm: "140", key: "cm" });
  });
  it("no se analiza lo que ya dicen el nombre o el archivo, ni nada con el interruptor apagado", async () => {
    const named = setup({});
    await named.bulk.read([f("Luna 140bpm.mp3"), f("Sol Cm.mp3"), f("Mar 140bpm cm.mp3")]); await named.bulk.start();
    await vi.waitFor(() => expect(named.bulk.getSnapshot().listening).toBe(0));
    expect((named.ports.listen as ReturnType<typeof vi.fn>).mock.calls.map(([asked]) => asked.tags)).toEqual([{ bpm: "140", key: "" }, { bpm: "", key: "cm" }]);
    const off = setup({});
    await off.bulk.read([f("AAA.mp3")]); off.bulk.setDetect(false); await off.bulk.start();
    expect(off.ports.listen).not.toHaveBeenCalled();
  });
  it("lo dudoso se queda vacío, y un análisis que falla no estropea nada", async () => {
    vi.mocked(reportError).mockClear();
    const listen = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue({ bpm: heard("140", true), key: heard("cm") }).mockResolvedValueOnce({ bpm: heard("140", true), key: heard("cm", true) });
    const { bulk, ports } = setup({ listen });
    await bulk.read([f("AAA.mp3"), f("BBB.mp3"), f("CCC.mp3")]); await bulk.start();
    await vi.waitFor(() => expect(bulk.getSnapshot().listening).toBe(0));
    expect(bulk.getSnapshot()).toMatchObject({ added: 3, remaining: [], notes: [] });
    expect((ports.fillDetails as ReturnType<typeof vi.fn>).mock.calls).toEqual([["id-CCC", { bpm: "", key: "cm" }]]);
    expect(vi.mocked(reportError).mock.calls.map(([error]) => (error as Error).message)).toEqual(["x"]); // the failure is recorded, not shown
  });
  it("los archivos elegidos uno a uno entran todos con su nombre, un MP3 y su WAV juntos, y sin escuchar su audio", async () => {
    const { bulk, ports } = setup({ library: async () => ({ names: new Set(["sol"]), used: 1 }) });
    const files = pickedFiles([f("Luna 140bpm.mp3").file, f("Corto.mp3", 20_000).file, f("Sol.mp3").file, f("Luna 140bpm.wav").file, f("corto.mp3").file]);
    await bulk.read(files, true);
    expect(bulk.getSnapshot().beats.map((b) => b.name)).toEqual(["Luna 140bpm", "Corto", "corto 2"]);
    expect(bulk.getSnapshot().leftOut.map((x) => x.why)).toEqual(["Already in your library"]);
    await bulk.start();
    expect(bulk.getSnapshot()).toMatchObject({ phase: "done", added: 3 });
    expect((ports.importBeat as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ beat: { bpm: "140" }, files: { master: { name: "Luna 140bpm.mp3" }, wav: { name: "Luna 140bpm.wav" } } });
    expect(ports.listen).not.toHaveBeenCalled();
  });
  it("nunca pisa lo que el dueño escribió mientras tanto", async () => {
    const patchBeat = vi.fn(async () => ({ status: "ok" }) as never), with_ = (beat: object) => ({ patchBeat, getBeat: async () => ({ state: "ACTIVE", version: "7", bpm: "", key: "", ...beat }) as never });
    await fillDetails(with_({ bpm: "90" }), "b", { bpm: "140", key: "cm" });
    expect(patchBeat).toHaveBeenCalledWith({ beatId: "b", expectedVersion: "7", patch: { key: "cm" } });
    patchBeat.mockClear();
    await fillDetails(with_({ bpm: "90", key: "am" }), "b", { bpm: "140", key: "cm" });
    await fillDetails(with_({ state: "TRASH" }), "b", { bpm: "140", key: "cm" });
    expect(patchBeat).not.toHaveBeenCalled();
  });
});

describe("droppedFolder", () => {
  const entry = (name: string, children?: unknown[]) => ({ name, isFile: !children, isDirectory: !!children, file: (ok: (x: File) => void) => ok(new File(["x"], name)),
    createReader: () => { const blocks = [children!.slice(0, 1), children!.slice(1)].filter((b) => b.length); return { readEntries: (ok: (x: unknown[]) => void) => ok(blocks.shift() ?? []) }; } });
  const transfer = (entries: ReturnType<typeof entry>[]) => ({ items: entries.map((e) => ({ webkitGetAsEntry: () => e })), files: entries.map((e) => new File(["x"], e.name)) }) as never;
  it("lee la carpeta entera, por bloques y con subcarpetas, sin el nombre de la raíz", async () => {
    expect((await droppedFolder(transfer([entry("Beats", [entry("a.mp3"), entry("2k24", [entry("b.mp3")]), entry("c.mp3")])])))!.map((x) => x.path).sort()).toEqual(["2k24/b.mp3", "a.mp3", "c.mp3"]);
  });
  it("varios archivos cuentan como carpeta; uno solo sigue su camino de siempre", async () => {
    expect((await droppedFolder(transfer([entry("a.mp3"), entry("b.mp3")])))!.map((x) => x.path)).toEqual(["a.mp3", "b.mp3"]);
    expect(droppedFolder(transfer([entry("a.mp3")]))).toBeNull();
  });
});
