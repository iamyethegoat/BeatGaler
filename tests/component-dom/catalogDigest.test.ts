// @vitest-environment node
// Ola 0 — SHA-256 compartido (catalogDigest): WebCrypto cuando está y los bytes caben; si no, el SHA-256 en JavaScript de siempre.
// Mismo resultado por los dos caminos y con cualquier forma de entrada (Blob, bytes); un byte distinto cambia el resultado. Los Blobs grandes
// se leen de uno en uno (importación de varios archivos a la vez).
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Digest } from "../../src/features/library/catalog/catalogDigest";
import { Sha256 } from "../../src/features/library/catalog/catalogSha256";
import { bytesOf } from "../helpers/testUtils";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const js = (b: Uint8Array) => new Sha256().update(b).digestHex();

describe("sha256Digest", () => {
  const data = bytesOf(300_001);

  it("WebCrypto: mismo hash que el SHA-256 en JavaScript para bytes y Blob; vacío incluido", async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest");
    expect(await sha256Digest(data)).toBe(js(data));
    expect(await sha256Digest(new Blob([data]))).toBe(js(data));
    expect(await sha256Digest(data.subarray(10, 20))).toBe(js(data.slice(10, 20))); // solo la vista, no el búfer entero
    expect(await sha256Digest(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(digest).toHaveBeenCalledTimes(4);
  });

  it("sin WebCrypto (contexto no seguro): JavaScript, mismo resultado", async () => {
    vi.stubGlobal("crypto", {});
    expect(await sha256Digest(data)).toBe(js(data));
    expect(await sha256Digest(new Blob([data]))).toBe(js(data));
  });

  it("si WebCrypto falla con estos bytes, se calcula en JavaScript", async () => {
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(new Error("not supported"));
    expect(await sha256Digest(data)).toBe(js(data));
    expect(await sha256Digest(new Blob([data]))).toBe(js(data));
  });

  it("un solo byte distinto cambia el hash", async () => {
    const bad = data.slice(); bad[200_000] ^= 1;
    expect(await sha256Digest(bad)).not.toBe(await sha256Digest(data));
  });

  it("Blobs de más de 8 MiB: se leen y resumen de uno en uno (los pequeños, a la vez); mismo resultado", async () => {
    const big = [bytesOf(9 * 1024 * 1024, 2), bytesOf(9 * 1024 * 1024, 3), bytesOf(9 * 1024 * 1024, 4)].map((b) => new Blob([b]));
    const small = [bytesOf(1024, 5), bytesOf(1024, 6)].map((b) => new Blob([b]));
    const reading = { big: 0, small: 0 }; const most = { big: 0, small: 0 };
    const real = Blob.prototype.arrayBuffer;
    vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (this: Blob) {
      const kind = this.size > 8 * 1024 * 1024 ? "big" : "small";
      reading[kind]++; most[kind] = Math.max(most[kind], reading[kind]);
      await new Promise((r) => setTimeout(r, 5));
      try { return await real.call(this); } finally { reading[kind]--; }
    });
    const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle); let digesting = 0; let maxDigest = 0;
    vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (algorithm, bytes) => {
      if ((bytes as Uint8Array).byteLength > 8 * 1024 * 1024) { digesting++; maxDigest = Math.max(maxDigest, digesting); }
      try { return await digest(algorithm, bytes); } finally { if ((bytes as Uint8Array).byteLength > 8 * 1024 * 1024) digesting--; }
    });
    const hashes = await Promise.all([...big, ...small].map((b) => sha256Digest(b)));
    expect(maxDigest).toBe(1); expect(most.big).toBe(1);
    expect(most.small).toBe(2); // los pequeños no esperan turno
    expect(hashes).toEqual(await Promise.all([...big, ...small].map(async (b) => js(new Uint8Array(await real.call(b))))));
  });
});
