// Leer los datos de un audio: un fallo de lectura no es lo mismo que un archivo sin portada.
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/id3BrowserParser", () => ({ browserId3Reader: { read } }));
vi.mock("../../src/features/analytics/analytics", () => ({ reportError: vi.fn() }));
import { reportError } from "../../src/features/analytics/analytics";
import { parseId3FromFile } from "../../src/features/import/webAudioMetadata";

const file = new File(["x"], "Luna.mp3");
beforeEach(() => vi.mocked(reportError).mockClear());

describe("parseId3FromFile", () => {
  it("un archivo sin portada no es un error", async () => {
    read.mockImplementation((_file, { onSuccess }) => onSuccess({ tags: { TBPM: "140" } }));
    expect(await parseId3FromFile(file)).toMatchObject({ bpm: "140", image_base64: null });
    expect(reportError).not.toHaveBeenCalled();
  });
  it("si la lectura falla, el beat sigue sin esos datos y el fallo queda registrado", async () => {
    const failure = new Error("could not read");
    read.mockImplementation((_file, { onError }) => onError(failure));
    expect(await parseId3FromFile(file)).toEqual({ bpm: "", key: "", tags: [], image_base64: null, rating: 0 });
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure);
  });
});
