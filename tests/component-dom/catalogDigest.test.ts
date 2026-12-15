// @vitest-environment node
// Ola 0 — SHA-256 compartido (catalogDigest): WebCrypto cuando está y los bytes caben; si no, el SHA-256 en JavaScript de siempre.
// Mismo resultado por los dos caminos y con cualquier forma de entrada (Blob, bytes, trozos); un byte distinto cambia el resultado.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Digest } from "../../src/features/library/catalog/catalogDigest";
import { Sha256 } from "../../src/features/library/catalog/catalogTransfer";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const bytesOf = (n: number, salt = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + salt * 7) & 0xff; return b; };
const js = (b: Uint8Array) => new Sha256().update(b).digestHex();

describe("sha256Digest", () => {
  const data = bytesOf(300_001);
  const chunks = [data.subarray(0, 1), data.subarray(1, 131_072), data.subarray(131_072)];

  it("WebCrypto: mismo hash que el SHA-256 en JavaScript para bytes, trozos y Blob; vacío incluido", async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest");
    expect(await sha256Digest(data)).toBe(js(data));
    expect(await sha256Digest(chunks)).toBe(js(data));
    expect(await sha256Digest(new Blob([data]))).toBe(js(data));
    expect(await sha256Digest(data.subarray(10, 20))).toBe(js(data.slice(10, 20))); // solo la vista, no el búfer entero
    expect(await sha256Digest(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(digest).toHaveBeenCalledTimes(5);
  });

  it("sin WebCrypto (contexto no seguro): JavaScript, mismo resultado", async () => {
    vi.stubGlobal("crypto", {});
    expect(await sha256Digest(data)).toBe(js(data));
    expect(await sha256Digest(chunks)).toBe(js(data));
    expect(await sha256Digest(new Blob([data]))).toBe(js(data));
  });

  it("si WebCrypto falla con estos bytes, se calcula en JavaScript", async () => {
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(new Error("not supported"));
    expect(await sha256Digest(chunks)).toBe(js(data));
  });

  it("un solo byte distinto cambia el hash", async () => {
    const bad = data.slice(); bad[200_000] ^= 1;
    expect(await sha256Digest(bad)).not.toBe(await sha256Digest(data));
  });
});
