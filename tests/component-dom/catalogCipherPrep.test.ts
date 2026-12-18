// @vitest-environment node
// Ola 2 (BGE1, W2) — prepareEncryptedPart: los tamaños y los SHA-256 que la página declara al crear la operación tienen que ser exactamente los
// de lo que cifrará y subirá el Worker de transporte (encryptPart por partes de subida de 8 trozos). Sin Worker (node): mismo cálculo en el hilo.
import { describe, expect, it } from "vitest";
import { prepareEncryptedPart } from "../../src/features/library/catalog/catalogCipherPrep";
import { CatalogCipherError, UPLOAD_PART_PLAIN_BYTES, cipherSizeOf, encryptPart, generateFileKey, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import { plainBytes, plainPartShas, sha256Hex } from "../helpers/bge1Fixture";

describe("prepareEncryptedPart", () => {
  it("declara los tamaños y los SHA-256 en claro y cifrado de la parte, igual que cifrarla entera de una vez (varias partes de subida y una corta)", async () => {
    const { keyId, raw } = generateFileKey(); const key = await importFileKey(raw);
    const plain = plainBytes(2 * UPLOAD_PART_PLAIN_BYTES + 1000, 4);
    const prep = await prepareEncryptedPart(new Blob([plain as BlobPart]), key, keyId, 2);
    const sealed = await encryptPart(key, keyId, 2, plain, plain.byteLength, 0);
    expect(prep).toEqual({ plainSize: plain.byteLength, plainSha256: sha256Hex(plain), cipherSize: cipherSizeOf(plain.byteLength), cipherSha256: sha256Hex(sealed), plainPartSha256s: plainPartShas(plain) });
    expect(prep.plainPartSha256s).toHaveLength(3); // dos partes de subida enteras y una corta
    expect(sealed.byteLength).toBe(prep.cipherSize);
    // Otra parte (otros nonces) da otro cifrado: el índice de la parte entra en el resumen.
    expect((await prepareEncryptedPart(new Blob([plain as BlobPart]), key, keyId, 0)).cipherSha256).not.toBe(prep.cipherSha256);
  });

  it("una parte vacía no se puede cifrar (BAD_INPUT)", async () => {
    const { keyId, raw } = generateFileKey(); const key = await importFileKey(raw);
    await expect(prepareEncryptedPart(new Blob([]), key, keyId)).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(prepareEncryptedPart(new Blob([]), key, keyId)).rejects.toBeInstanceOf(CatalogCipherError);
  });
});
