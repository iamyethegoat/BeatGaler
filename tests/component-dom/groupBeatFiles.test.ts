import { describe, expect, it } from "vitest";
import { beatKey, groupBeatFiles, type GroupResult, type SourceFile } from "../../src/features/import/groupBeatFiles";

const MB = 1_000_000;
const f = (path: string, mb = 4): SourceFile => ({ path, size: Math.round(mb * MB) });
const everyPath = (r: GroupResult) => [
  ...r.beats.flatMap((b) => [b.mp3, b.wav, ...b.stems]), ...r.doubts.map((d) => d.path), ...r.discarded.map((d) => d.path),
  ...new Set([...r.beats.map((b) => b.project), ...r.projectsWithoutAudio.map((p) => p.project)].flatMap((p) => (p ? [...p.files, ...p.content] : []))),
].filter((p): p is string => p !== null);

describe("beatKey", () => {
  it("ignora BPM, tonalidad, etiquetas y copias", () => {
    for (const name of ["Luna", "luna [134]", "Luna 140bpm C minor", "Luna (prod. x)", "Luna_2", "Luna (1)", "LUNA final master", "Luna untagged", "Luna [C 129]", "Luna Db 94 (Prod. Siesta)"]) expect(beatKey(name).key).toBe("luna");
    expect(beatKey("Luna_3").version).toBe(3);
  });
  it("conserva números que son parte del nombre", () => { expect(beatKey("drum kid 12 3").key).toBe("drum kid 12 3"); });
});

describe("groupBeatFiles", () => {
  it("una carpeta por beat: junta MP3, WAV, proyecto con samples y stems", () => {
    const r = groupBeatFiles([f("L/Luna/Luna.flp"), f("L/Luna/Luna.mp3"), f("L/Luna/Luna.wav", 30), f("L/Luna/Samples/kick.wav", 0.1), f("L/Luna/Backup/Luna (overwritten).flp"), f("L/Luna/Stems/Bass.wav", 30)]);
    expect(r.beats).toEqual([{ title: "Luna", dir: "L/Luna", match: "name", mp3: "L/Luna/Luna.mp3", wav: "L/Luna/Luna.wav", stems: ["L/Luna/Stems/Bass.wav"], tags: [], project: { files: ["L/Luna/Luna.flp"], content: ["L/Luna/Samples/kick.wav"], sharedContent: false } }]);
    expect(r.discarded).toEqual([{ path: "L/Luna/Backup/Luna (overwritten).flp", reason: "BACKUP" }]);
  });
  it("proyectos en un sitio y MP3 en otro: une nombres únicos, nunca genéricos ni repetidos", () => {
    const r = groupBeatFiles([f("P/Luna/Luna.flp"), f("P/a/untitled.flp"), f("P/b/Doble.flp"), f("P/c/Doble.flp"), f("E/Luna 140bpm.mp3"), f("E/untitled.mp3"), f("E/Doble.mp3")]);
    expect(r.beats.map((b) => [b.title, b.match])).toEqual([["Luna 140bpm", "across"], ["untitled", "audio"], ["Doble", "audio"]]);
    expect(r.projectsWithoutAudio).toHaveLength(3);
  });
  it("un proyecto dentro de la carpeta de otro es otro beat", () => {
    const r = groupBeatFiles([f("R/R.flp"), f("R/R.mp3"), f("R/Sol/Sol.flp"), f("R/Sol/Sol.mp3")]);
    expect(r.beats.map((b) => b.title)).toEqual(["R", "Sol"]);
  });
  it("lo que no se sabe va a dudas, no a un beat", () => {
    const r = groupBeatFiles([f("L/Luna.flp"), f("L/Luna.mp3"), f("L/Luna_2.mp3"), f("L/Luna voz.mp3"), f("L/qweqwe.mp3"), f("L/y2mate.com - otro.mp3")]);
    expect(r.beats).toHaveLength(1);
    expect(r.beats[0].mp3).toBe("L/Luna_2.mp3");
    expect(r.doubts.map((d) => d.reason).sort()).toEqual(["DOWNLOAD", "OTHER_VERSION", "UNRELATED_AUDIO", "VARIANT"]);
  });
  it("WAV del mismo tamaño junto a la mezcla son stems", () => {
    const r = groupBeatFiles([f("L/Hard.flp"), f("L/Hard.mp3"), ...[1, 2, 3].map((n) => f(`L/${n} Hard.wav`, 26.7))]);
    expect(r.beats[0].stems).toHaveLength(3);
  });
  it("una carpeta de Logic es un solo proyecto; un pack de samples no crea beats", () => {
    const r = groupBeatFiles([f("L/Luna.logicx/Alternatives/000/ProjectData"), f("L/Luna.logicx/Media/a.wav", 30), f("L/Luna.wav", 30), f("Drum Kit X/Loops/melody.wav", 9)]);
    expect(r.beats).toHaveLength(1);
    expect(r.beats[0].project?.files).toEqual(["L/Luna.logicx"]);
    expect(r.discarded.map((d) => d.reason)).toEqual(["SAMPLE"]);
  });
  it("sin proyecto ni mezcla: pistas de igual tamaño y álbumes numerados no son beats", () => {
    const tracks = [1, 2, 3, 4].map((n) => f(`T/chain-${n}.wav`, 30)), album = [1, 2, 3].map((n) => f(`M/${n}. Cancion ${n}x.mp3`));
    const r = groupBeatFiles([...tracks, ...album]);
    expect(r.beats).toEqual([]);
    expect(r.doubts.map((d) => d.reason)).toEqual([...tracks.map(() => "STEMS_WITHOUT_BEAT"), ...album.map(() => "ALBUM_TRACK")]);
  });
  // Fallos encontrados en la revisión independiente con bibliotecas de otros productores.
  const shape = (...paths: Array<string | [string, number]>) => {
    const r = groupBeatFiles(paths.map((p) => (typeof p === "string" ? f(p, /\.wav$/.test(p) ? 30 : 4) : f(...p))));
    return { r, beats: r.beats.map((b) => [b.mp3, b.wav, b.project?.files ?? null, b.stems.length]), doubts: r.doubts.map((d) => d.reason) };
  };
  it("no une un export con uno de dos proyectos homónimos aunque el otro ya tenga audio", () => {
    expect(shape("2024/Luna.flp", ["2024/Luna.mp3", 5], "2025/Luna.flp", "Exports/Luna.mp3").beats[1]).toEqual(["Exports/Luna.mp3", null, null, 0]);
  });
  it("beats distintos de igual tamaño no son stems de otro", () => {
    expect(shape("L/Moon.mp3", "L/Night.wav", "L/Sun.wav", "L/Star.wav").beats).toHaveLength(4);
  });
  it("Beat_01 y Beat_02, (1) y (2), Plan A 100 y Plan B 100 son beats distintos", () => {
    expect(shape("L/Beat_01.flp", "L/Beat_02.flp", "L/Beat_01.mp3", "L/Beat_02.mp3").beats).toEqual([["L/Beat_01.mp3", null, ["L/Beat_01.flp"], 0], ["L/Beat_02.mp3", null, ["L/Beat_02.flp"], 0]]);
    expect(shape("L/beat (1).mp3", "L/beat (2).mp3").beats).toHaveLength(2);
    expect(shape("L/Plan A 100.mp3", "L/Plan B 100.mp3").beats).toHaveLength(2);
  });
  it("un solo audio junto a un solo proyecto es su exportación aunque se llame distinto", () => {
    for (const [project, ...audio] of [
      ["plastic trees/plastic trees.flp", "plastic trees/pplastic trees [146 A].wav"], ["red boner [160 E]/red boner [160 E].flp", "red boner [160 E]/red boner [155].mp3"],
      ["L/Night.flp", "L/Marvin Gaye - Sexual Healing.mp3"], ["L/Night.flp", "L/Nigth [140 Am].mp3", "L/Nigth [140 Am].wav"],
    ]) {
      const r = groupBeatFiles([f(project), ...audio.map((path) => f(path, 30))]);
      expect(r.beats.map((b) => [b.match, b.project?.files, [b.mp3, b.wav].filter(Boolean)])).toEqual([["alone", [project], audio]]);
      expect([r.doubts, r.projectsWithoutAudio]).toEqual([[], []]);
    }
  });
  it("con varios proyectos, varios audios distintos, o una pista suelta, un audio ajeno sigue siendo duda", () => {
    const two = shape("L/Night.flp", "L/Day.flp", "L/Marvin Gaye - Sexual Healing.mp3");
    expect([two.r.beats.length, two.doubts, two.r.projectsWithoutAudio.length]).toEqual([0, ["UNRELATED_AUDIO"], 2]);
    const several = shape("L/Night.flp", "L/Marvin Gaye - Sexual Healing.mp3", "L/Otra cosa.mp3");
    expect([several.r.beats.length, several.doubts, several.r.projectsWithoutAudio.length]).toEqual([0, ["UNRELATED_AUDIO", "UNRELATED_AUDIO"], 1]);
    const track = shape("L/Night.flp", "L/808 bass.mp3");
    expect([track.r.beats.length, track.doubts, track.r.projectsWithoutAudio.length]).toEqual([0, ["STEMS_WITHOUT_BEAT"], 1]);
  });
  it("los stems con el nombre de otro beat no se adjuntan", () => {
    expect(shape("L/Night.mp3", "L/Moon Stems/Kick.wav").doubts).toEqual(["STEMS_WITHOUT_BEAT"]);
    expect(shape("L/Night.mp3", "L/Moon.mp3", "L/Moon Stems/Kick.wav", "L/Night Stems.zip").beats.map((b) => b[3])).toEqual([1, 1]);
  });
  it("no mezcla MP3 y WAV de versiones distintas", () => {
    const { beats, doubts } = shape("L/Night v2.mp3", "L/Night v1.wav");
    expect([beats, doubts]).toEqual([[["L/Night v2.mp3", null, null, 0]], ["OTHER_VERSION"]]);
  });
  it("Audio, Backup o History solo son del programa junto a un proyecto", () => {
    expect(shape("Audio/Night.mp3", "Backup/Beats 2024/Moon/Moon.flp", "Backup/Beats 2024/Moon/Moon.mp3").beats).toHaveLength(2);
  });
  it("reconoce proyectos de otros programas y no pierde en silencio zips, FLAC ni cortos homónimos", () => {
    expect(shape("L/Night.song", "L/Night.mp3").beats[0][2]).toEqual(["L/Night.song"]);
    expect(shape("L/Night.flp", ["L/Night.mp3", 0.6], "L/Night.zip", "L/Otro.flac").doubts.sort()).toEqual(["ARCHIVE", "UNSUPPORTED_AUDIO"]);
  });
  it("une MP3/, WAV/ y Projects/ con tempo y tonalidad en cualquier orden", () => {
    for (const name of ["Night 140 Cm", "Night_150BPM_F#m", "Night 140bpm Cm", "Night 8A 140"])
      expect(shape("Projects/Night/Night.flp", `MP3/${name}.mp3`, "WAV/Night.wav").beats).toEqual([[`MP3/${name}.mp3`, "WAV/Night.wav", ["Projects/Night/Night.flp"], 0]]);
  });
  it("stems junto a la carpeta de exportación; «Stem Cells» es un nombre", () => {
    expect(shape("Night/Stems/Kick.wav", "Night/Export/Night.mp3").beats[0][3]).toBe(1);
    expect(shape("Stem Cells/Stem Cells.mp3").beats).toHaveLength(1);
  });
  it("entre carpetas no une si ya hay otro beat con ese nombre, ni versiones, tempos o años distintos", () => {
    expect(shape("A/Luna.flp", ["A/Luna.mp3", 5], "Exports/Luna.mp3", "B/Luna.wav").beats).toHaveLength(3);
    for (const [a, b] of [["X/Luna v2.mp3", "Y/Luna v1.wav"], ["X/Luna 140 Cm.mp3", "Y/Luna 120 Fm.wav"], ["2023/Luna/Luna.mp3", "2025/Luna/Luna.wav"]]) expect(shape(a, b).beats).toHaveLength(2);
    expect(shape("X/Dark_1.flp", "Y/Dark_2.wav").beats[0][2]).toBeNull();
  });
  it("títulos que contienen otro título no son stems; una voz suelta no es el beat", () => {
    expect(shape("L/Night.mp3", "L/Night Rain.wav", "L/Night Drive.wav", "L/Night Owl.wav").beats).toHaveLength(4);
    expect(shape("L/Night.mp3", "L/Night Kick.wav", "L/Night 808.wav", "L/Night Snare.wav").beats).toEqual([["L/Night.mp3", null, null, 3]]);
    expect(shape("L/Night.flp", "L/Night Vocals.wav").doubts).toEqual(["VARIANT"]);
  });
  it("«STEMS 140bpm» va al beat de su carpeta y [140] es compatible con [140 Cm]", () => {
    expect(shape("L/Night.mp3", "L/STEMS 140bpm/Kick.wav").beats[0][3]).toBe(1);
    expect(shape("L/Night.flp", "L/Night [140].mp3", "L/Night [140 Cm].wav").beats).toEqual([["L/Night [140].mp3", "L/Night [140 Cm].wav", ["L/Night.flp"], 0]]);
  });
  // Lista de costumbres de otros productores (propietario, 2026-12-22).
  it("título solo en la carpeta y tempo delante del nombre", () => {
    expect(groupBeatFiles([f("Night/export.mp3"), f("Moon/Master.wav", 30), f("Exports/final.mp3")]).beats.map((b) => b.title)).toEqual(["Night", "Moon", "final"]);
    expect(shape("Night/Night.flp", "Night/export.mp3").beats).toEqual([["Night/export.mp3", null, ["Night/Night.flp"], 0]]);
    expect(shape("MP3/140_Am_Night.mp3", "FLP/Night.flp").beats[0][2]).toEqual(["FLP/Night.flp"]);
  });
  it("StemDump y carpetas por instrumento son stems del beat; pistas y recortes sueltos son dudas", () => {
    expect(shape("N/Night.mp3", "N/StemDump/a.wav", "N/Drums/b.wav", "N/Bass/c.wav").beats).toEqual([["N/Night.mp3", null, null, 3]]);
    expect(shape("X/Night.mp3", "Drums/b.wav").doubts).toEqual(["STEMS_WITHOUT_BEAT"]);
    expect(shape("Night.mp3", "Night_Kick.wav", "Night_short.mp3", "Bass.wav").doubts).toEqual(["VARIANT", "VARIANT", "STEMS_WITHOUT_BEAT"]);
  });
  it("prefiere la versión sin tag", () => {
    expect(shape("Night_tagged.mp3", "Night_untagged.mp3", "Night_untagged.wav").beats).toEqual([["Night_untagged.mp3", "Night_untagged.wav", null, 0]]);
  });
  it("mismo nombre y mismos bytes es una copia; con otros bytes son beats distintos", () => {
    expect(shape("Carti/Night.mp3", "Uzi/Night.mp3").doubts).toEqual(["COPY"]);
    expect(shape("2024/Love.mp3", ["2025/Love.mp3", 5]).beats).toHaveLength(2);
  });
  it("las carpetas se ponen como tags, salvo la del propio beat y las que no dicen nada", () => {
    const tags = (...p: string[]) => groupBeatFiles(p.map((x) => f(x))).beats[0].tags;
    expect(tags("2k24/!!Collabs/Night/Night.flp", "2k24/!!Collabs/Night/Night.mp3")).toEqual(["2k24", "collabs"]);
    expect(tags("2k23/2k23/Album X/Night.mp3")).toEqual(["2k23", "album x"]);
    expect(tags("2024/MP3/Night.mp3")).toEqual(["2024"]);
    expect(tags("Night.mp3")).toEqual([]);
  });
  // Reglas del 2026-12-23 (propietario): la fecha y durar poco.
  const at = (path: string, minute: number, extra: Partial<SourceFile> = {}): SourceFile => ({ ...f(path), modified: minute * 60_000, ...extra });
  it("Ableton exporta al lado de «X Project», aunque sea corto y se llame «Sin título»", () => {
    expect(shape("Sin título Project/Sin título.als", ["Sin título.wav", 1.4], "Sin título.wav.asd").beats).toEqual([[null, "Sin título.wav", ["Sin título Project/Sin título.als"], 0]]);
  });
  it("corto: entra si se llama como su proyecto y no hay uno entero", () => {
    expect(shape("L/Night.flp", ["L/Night.mp3", 0.6]).beats).toHaveLength(1);
    expect(shape("L/Night.flp", ["L/Night.mp3", 0.6], ["L/Night.wav", 30])).toMatchObject({ beats: [[null, "L/Night.wav", ["L/Night.flp"], 0]], doubts: ["SHORT"] });
    expect(shape("L/Night.flp", ["L/ruido.wav", 0.6]).beats).toEqual([]);
  });
  it("con otro nombre, la fecha dice de qué proyecto es: el más cercano, exportado antes o después", () => {
    const r = groupBeatFiles([at("L/a.flp", 10_000), at("L/b.flp", 20_000), at("L/prueba.mp3", 10_005), at("L/zuzux.mp3", 19_990)]);
    expect(r.beats.map((b) => [b.mp3, b.project?.files, b.match])).toEqual([["L/zuzux.mp3", ["L/b.flp"], "date"], ["L/prueba.mp3", ["L/a.flp"], "date"]]);
  });
  it("varios audios del mismo proyecto: se queda el más nuevo", () => {
    const r = groupBeatFiles([at("L/a.flp", 10_000), at("L/prueba.mp3", 10_005), at("L/otra.mp3", 10_050)]);
    expect([r.beats.map((b) => b.mp3), r.doubts]).toEqual([["L/otra.mp3"], [{ path: "L/prueba.mp3", reason: "OTHER_VERSION", suggestion: "a" }]]);
  });
  it("no se fía de la fecha de una carpeta copiada de golpe; entonces decide la marca del programa", () => {
    const copied = ["a", "b", "c", "d", "e", "g"].map((n) => at(`L/${n}.flp`, 10_000));
    expect(groupBeatFiles([...copied, at("L/prueba.mp3", 10_000)]).beats).toEqual([]);
    expect(groupBeatFiles([...copied, at("L/prueba.mp3", 10_000, { madeBy: "FL Studio", seconds: 120 })]).beats).toMatchObject([{ mp3: "L/prueba.mp3", match: "made", project: null }]);
    expect(groupBeatFiles([...copied, at("L/prueba.mp3", 10_000, { madeBy: "FL Studio", seconds: 20 })]).beats).toEqual([]);
  });
  it("ningún archivo se pierde ni se repite", () => {
    const input = [f("a/x.flp"), f("a/y.flp"), f("a/x.mp3"), f("a/z.txt"), f("a/Samples/k.wav", 0.1), f("b/s.mp3", 0.1), f("b/q.wav", 30), f("b/stems/m.wav", 30), f("b/stems/n.txt"), f("__MACOSX/a.mp3"), f("Stems/w.wav", 30)];
    expect(everyPath(groupBeatFiles(input)).sort()).toEqual(input.map((i) => i.path).sort());
  });
});

describe("pistas de voz", () => {
  it("junto a un proyecto, una voz grabada no entra como beat; un título que habla de voces sí", () => {
    const day = 86_400_000;
    const files = ["voz demo coro.wav", "luna vocals.wav", "Sol with vocals.wav"].map((n, i) => ({ path: `a/${n}`, size: 30_000_000 + i * 1_000_000, modified: day * 50, madeBy: "FL Studio", seconds: 170 }));
    const result = groupBeatFiles([{ path: "a/Mar.flp", size: 9000, modified: day }, ...files]);
    expect(result.beats.map((b) => b.title)).toEqual(["Sol with vocals"]);
    expect(result.doubts.map((d) => d.reason)).toEqual(["STEMS_WITHOUT_BEAT", "STEMS_WITHOUT_BEAT"]);
  });
});
