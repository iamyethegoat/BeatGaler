// @vitest-environment node
// E78 — Subida por partes REANUDABLE entre claves temporales. Dobles: sin Telegram ni Worker. La evidencia de que el proveedor acepta partes
// subidas con claves distintas del mismo bot es REAL (E77, sandbox); aquí se prueba la lógica: progreso conservado, repetición solo de la parte
// en curso, ningún hueco ni duplicado, sin reenvío tras un envío incierto (C7.8) y sin cargar el archivo entero en memoria.
// Ola 2 (BGE1): cada parte de 512 KiB que llega a Telegram son 8 trozos cifrados del archivo. Antes de cifrar cada parte se compara su SHA en
// claro con el de la pasada que fijó lo declarado (si el archivo cambió, no se cifra ni se sube: PART_BYTES_MISMATCH, sin efecto); el SHA de lo
// cifrado se encadena en orden (con como mucho 8 partes por delante) y se compara con el declarado antes de enviar.
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { DirectSendError, RESUMABLE_MIN_BYTES, UPLOAD_MAX_PARTS, UPLOAD_PART_BYTES, runDirectSend, uploadResumable, type DirectSendDeps, type ResumableUploadState } from "../../src/features/library/catalog/catalogDirectCore";
import { UPLOAD_PART_PLAIN_BYTES, cipherSizeOf, encryptPart, generateFileKey, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import { Sha256 } from "../../src/features/library/catalog/catalogSha256";
import { plainPartShas } from "../helpers/bge1Fixture";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const bytesOf = (n: number, salt = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + salt * 7 + (i >> 9)) & 0xff; return b; };
const rpc = (text: string, code = 400) => Object.assign(new Error(text), { text, code });

type Keyed = { key: CryptoKey; keyId: string };
let keyed: Keyed;
let otherKey: Keyed;
const newKey = async (): Promise<Keyed> => { const { keyId, raw } = generateFileKey(); return { keyId, key: await importFileKey(raw) }; };
/** Clave de subida de `plain` (sus SHA en claro por parte); `partPlainSize` distinto solo para probar rechazos de tamaño. */
const cipherFor = (plain: Uint8Array, k: Keyed = keyed, partPlainSize = plain.length) => ({ key: k.key, keyId: k.keyId, partIndex: 0, partPlainSize, plainPartSha256s: plainPartShas(plain) });
/** `plain` con un byte cambiado en la parte de subida `index`: el archivo cambió durante la subida. */
const changedAt = (plain: Uint8Array, index: number) => { const out = plain.slice(); out[index * UPLOAD_PART_PLAIN_BYTES + 5] ^= 0xff; return out; };
const sealedOf = (plain: Uint8Array, k: Keyed = keyed) => encryptPart(k.key, k.keyId, 0, plain, plain.byteLength, 0);

beforeAll(async () => { keyed = await newKey(); otherKey = await newKey(); });

/** «Telegram»: guarda la última versión de cada parte por file_id y cuenta cuántas veces se aceptó cada una. */
function provider() {
  const files = new Map<string, Map<number, Uint8Array>>(); const accepted: Array<{ fileId: string; index: number; generation: number }> = [];
  let generation = 1; const faults: Array<(index: number) => Error | null> = [];
  return {
    files, accepted, faults,
    get generation() { return generation; }, renewKey() { generation++; },
    savePart: async ({ fileId, index, bytes }: { fileId: unknown; index: number; totalParts: number; bytes: Uint8Array }) => {
      for (const f of faults) { const e = f(index); if (e) throw e; }
      const key = String(fileId); if (!files.has(key)) files.set(key, new Map()); files.get(key)!.set(index, bytes.slice()); accepted.push({ fileId: key, index, generation });
    },
    assemble(fileId: unknown, totalParts: number) { const parts = files.get(String(fileId))!; const out: Uint8Array[] = []; for (let i = 0; i < totalParts; i++) out.push(parts.get(i)!); const n = out.reduce((x, b) => x + b.length, 0); const all = new Uint8Array(n); let p = 0; for (const b of out) { all.set(b, p); p += b.length; } return all; },
  };
}
let ids = 0; const newFileId = () => `file-${++ids}`;
const deps = (p: ReturnType<typeof provider>, over: Record<string, unknown> = {}) => ({ savePart: p.savePart, waitReady: async () => {}, newFileId, sleep: async () => {}, ...over });
const freshSha = () => ({ hasher: new Sha256(), next: 0, ahead: new Map<number, Uint8Array>(), digest: null });

describe("uploadResumable (núcleo)", () => {
  const data = bytesOf(5 * UPLOAD_PART_PLAIN_BYTES + 1000, 3); const file = new Blob([data as BlobPart]);
  let sealed: Uint8Array;
  beforeAll(async () => { sealed = await sealedOf(data); });

  it("sube cada parte cifrada exactamente una vez, con concurrencia acotada y progreso; lo reconstruido es el archivo cifrado y su SHA el encadenado", async () => {
    const p = provider(); let inflight = 0; let maxInflight = 0; const progress: number[] = [];
    const save = async (a: Parameters<typeof p.savePart>[0]) => { inflight++; maxInflight = Math.max(maxInflight, inflight); await new Promise((r) => setTimeout(r, 2)); await p.savePart(a); inflight--; };
    const state = await uploadResumable(deps(p, { savePart: save, concurrency: 3 }), file, cipherFor(data), null, (u) => progress.push(u));
    expect(state.totalParts).toBe(6); expect([...state.done].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(p.accepted.map((x) => x.index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]); expect(maxInflight).toBeLessThanOrEqual(3); expect(maxInflight).toBeGreaterThan(1);
    expect(sha(p.assemble(state.fileId, 6))).toBe(sha(sealed)); expect(state.sha.digest).toBe(sha(sealed));
    expect(progress.at(-1)).toBe(cipherSizeOf(data.length)); expect(progress[0]).toBe(0);
  });

  it("renovación de clave a mitad: la parte en curso falla, se espera al cliente nuevo y se repite SOLO esa parte (mismos bytes cifrados); misma identidad de archivo", async () => {
    const p = provider(); let waits = 0; let failed = false;
    p.faults.push((index) => { if (index === 2 && !failed) { failed = true; p.renewKey(); return new Error("Client is closed"); } return null; }); // el cliente antiguo se destruye durante la parte 2
    const state = await uploadResumable(deps(p, { waitReady: async () => { waits++; }, concurrency: 1 }), file, cipherFor(data), null);
    expect(waits).toBe(1); expect(p.accepted.map((x) => `${x.index}@${x.generation}`)).toEqual(["0@1", "1@1", "2@2", "3@2", "4@2", "5@2"]); // nada se repite salvo la parte interrumpida
    expect(new Set(p.accepted.map((x) => x.fileId)).size).toBe(1); expect(sha(p.assemble(state.fileId, 6))).toBe(sha(sealed)); expect(state.sha.digest).toBe(sha(sealed));
  });

  it("fallo persistente: se rechaza SIN perder el progreso ni su SHA; el siguiente intento continúa donde iba (no empieza de cero)", async () => {
    const p = provider();
    p.faults.push((index) => (index === 3 ? new Error("network down") : null));
    const size = cipherSizeOf(data.length);
    const first: ResumableUploadState = { fileId: newFileId(), keyId: keyed.keyId, size, partBytes: UPLOAD_PART_BYTES, totalParts: 6, plainPartSha256s: plainPartShas(data), done: new Set<number>(), sha: freshSha() };
    await expect(uploadResumable(deps(p, { concurrency: 1, maxAttemptsPerPart: 2 }), file, cipherFor(data), first)).rejects.toThrow("network down");
    expect([...first.done]).toEqual([0, 1, 2]); expect(first.sha.next).toBe(3); // confirmado y conservado
    p.faults.length = 0; const before = p.accepted.length;
    const done = await uploadResumable(deps(p, { concurrency: 1 }), file, cipherFor(data), first);
    expect(done.fileId).toBe(first.fileId); expect(p.accepted.slice(before).map((x) => x.index)).toEqual([3, 4, 5]); // solo lo que faltaba
    expect(sha(p.assemble(done.fileId, 6))).toBe(sha(sealed)); expect(done.sha.digest).toBe(sha(sealed));
    // otro archivo (otro tamaño) u otra clave nunca reutilizan el progreso anterior
    const other = bytesOf(2 * UPLOAD_PART_PLAIN_BYTES, 9);
    const fresh = await uploadResumable(deps(p), new Blob([other as BlobPart]), cipherFor(other), done);
    expect(fresh.fileId).not.toBe(first.fileId); expect(fresh.totalParts).toBe(2);
    const rekeyed = await uploadResumable(deps(p), file, cipherFor(data, otherKey), done);
    expect(rekeyed.fileId).not.toBe(first.fileId); expect(rekeyed.sha.digest).toBe(sha(await sealedOf(data, otherKey)));
  });

  it("el archivo cambia durante la subida: la parte distinta no se cifra ni se sube (PART_BYTES_MISMATCH) y lo subido es solo el contenido declarado", async () => {
    const p = provider();
    await expect(uploadResumable(deps(p, { concurrency: 1 }), new Blob([changedAt(data, 3) as BlobPart]), cipherFor(data), null)).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" } });
    expect(p.accepted.map((x) => x.index)).toEqual([0, 1, 2]);
    // Con concurrencia, las partes que sí coinciden pueden subir; ninguna lleva otro contenido con los mismos nonces.
    const q = provider();
    await expect(uploadResumable(deps(q, { concurrency: 4 }), new Blob([changedAt(data, 2) as BlobPart]), cipherFor(data), null)).rejects.toMatchObject({ failure: { code: "PART_BYTES_MISMATCH" } });
    expect(q.accepted.map((x) => x.index)).not.toContain(2);
    for (const { fileId, index } of q.accepted) expect(sha(q.files.get(fileId)!.get(index)!)).toBe(sha(sealed.subarray(index * UPLOAD_PART_BYTES, (index + 1) * UPLOAD_PART_BYTES)));
  });

  it("reanudación: el progreso guarda los SHA por parte; con ellos se comprueba lo que falta y otro contenido declarado no reutiliza el progreso", async () => {
    const p = provider();
    const state: ResumableUploadState = { fileId: newFileId(), keyId: keyed.keyId, size: cipherSizeOf(data.length), partBytes: UPLOAD_PART_BYTES, totalParts: 6, plainPartSha256s: plainPartShas(data), done: new Set([0, 1, 2]), sha: freshSha() };
    // El archivo cambió en una parte que falta: se para en ella sin subirla.
    await expect(uploadResumable(deps(p, { concurrency: 1 }), new Blob([changedAt(data, 4) as BlobPart]), cipherFor(data), state)).rejects.toMatchObject({ failure: { code: "PART_BYTES_MISMATCH" } });
    expect(p.accepted.map((x) => x.index)).toEqual([3]);
    // Otra lista de SHA (otro contenido declarado) nunca continúa el progreso anterior.
    const other = changedAt(data, 0);
    const restarted = await uploadResumable(deps(p, { concurrency: 1 }), new Blob([other as BlobPart]), cipherFor(other), state);
    expect(restarted).not.toBe(state); expect(restarted.fileId).not.toBe(state.fileId); expect(restarted.plainPartSha256s).toEqual(plainPartShas(other));
  });

  it("el SHA cifrado se encadena en orden: ninguna parte empieza más de 8 por delante de la primera sin encadenar", async () => {
    const plain = bytesOf(20 * UPLOAD_PART_PLAIN_BYTES, 4); const p = provider();
    let open!: () => void; const gate = new Promise<void>((resolve) => { open = resolve; }); const started: number[] = [];
    const save = async (a: Parameters<typeof p.savePart>[0]) => { started.push(a.index); if (a.index === 0) await gate; await p.savePart(a); };
    const uploading = uploadResumable(deps(p, { savePart: save, concurrency: 12 }), new Blob([plain as BlobPart]), cipherFor(plain), null);
    await new Promise((r) => setTimeout(r, 200));
    expect([...started].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]); // la parte 0 retiene la ventana
    open();
    const state = await uploading;
    expect(state.sha.digest).toBe(sha(await sealedOf(plain))); expect(state.sha.ahead.size).toBe(0);
  });

  it("rechazo permanente → se detiene sin reintentar; si el cliente no vuelve, falla sin efecto; archivo por encima del límite de partes o de otro tamaño → PERMANENT antes de leer nada", async () => {
    let p = provider(); let calls = 0;
    await expect(uploadResumable(deps(p, { savePart: async () => { calls++; throw rpc("CHAT_WRITE_FORBIDDEN", 403); }, concurrency: 1 }), file, cipherFor(data), null)).rejects.toMatchObject({ text: "CHAT_WRITE_FORBIDDEN" });
    expect(calls).toBe(1);
    p = provider(); p.faults.push(() => new Error("Client is closed"));
    await expect(uploadResumable(deps(p, { waitReady: async () => { throw new Error("transport not ready"); }, concurrency: 1 }), file, cipherFor(data), null)).rejects.toThrow("transport not ready");
    expect(p.accepted).toHaveLength(0);
    const hugeSize = UPLOAD_MAX_PARTS * UPLOAD_PART_PLAIN_BYTES + 1;
    const huge = { size: hugeSize, slice: () => { throw new Error("no debe leerse"); } } as unknown as Blob;
    await expect(uploadResumable(deps(provider()), huge, cipherFor(new Uint8Array(0), keyed, hugeSize), null)).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "FILE_TOO_LARGE" } });
    await expect(uploadResumable(deps(provider()), file, cipherFor(data, keyed, data.length + 1), null)).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "FILE_SIZE_MISMATCH" } });
  });
});

describe("runDirectSend con subida reanudable", () => {
  const big = bytesOf(RESUMABLE_MIN_BYTES + 700_000, 5); const bigFile = new Blob([big as BlobPart]);
  let bigSealed: Uint8Array;
  beforeAll(async () => { bigSealed = await sealedOf(big); });
  const input = (file: Blob, plain: Uint8Array, sealed: Uint8Array, declaredSha256 = sha(sealed)) => ({
    file, filename: "proyecto.zip", mime: "application/zip", caption: "catalog:v1 op=top-1 part=PROJECT:0", randomId: "-4242",
    size: cipherSizeOf(plain.length), cipher: { ...cipherFor(plain), declaredSha256 },
  });
  function harness(p: ReturnType<typeof provider>, over: { sendMedia?: DirectSendDeps["client"]["sendMedia"] } = {}) {
    const store = new Map<string, ResumableUploadState>(); const log = { uploadFile: [] as Blob[], sent: [] as unknown[], waits: 0, saves: [] as Array<string | null> };
    const d: DirectSendDeps = {
      client: { uploadFile: async ({ file }) => { log.uploadFile.push(file); return { simple: true }; }, sendMedia: over.sendMedia ?? (async (_chat, media) => { log.sent.push(media); return { id: 9001, media: { fileSize: (media as { size: number }).size } }; }) },
      makeMedia: (uploaded, o) => ({ uploaded, size: o.fileSize, caption: o.caption }), toLong: (x) => x, chatId: -1001,
      resumable: { savePart: p.savePart, waitReady: async () => { log.waits++; }, newFileId, sleep: async () => {}, concurrency: 4,
        load: (id) => store.get(id) ?? null, save: (id, s) => { log.saves.push(s ? "state" : null); if (s) store.set(id, s); else store.delete(id); }, makeInputFile: (s, name) => ({ big: true, id: s.fileId, parts: s.totalParts, name }) },
    };
    return { d, store, log };
  }

  it("archivo grande: partes reanudables cifradas (nunca uploadFile), envío con el InputFile de las partes y el random_id del ticket; el progreso se guarda antes de subir y se limpia al enviar", async () => {
    const p = provider(); const h = harness(p);
    const r = await runDirectSend(h.d, input(bigFile, big, bigSealed));
    expect(r).toMatchObject({ messageId: 9001, size: bigSealed.length }); expect(h.log.uploadFile).toHaveLength(0);
    const media = h.log.sent[0] as { uploaded: { big: boolean; id: string; parts: number; name: string }; caption: string; size: number };
    expect(media.uploaded).toMatchObject({ big: true, parts: Math.ceil(bigSealed.length / UPLOAD_PART_BYTES), name: "proyecto.zip" }); expect(media.caption).toBe("catalog:v1 op=top-1 part=PROJECT:0");
    expect(media.size).toBe(bigSealed.length);
    expect(sha(p.assemble(media.uploaded.id, media.uploaded.parts))).toBe(sha(bigSealed)); expect(h.log.saves[0]).toBe("state"); expect(h.log.saves.at(-1)).toBeNull(); expect(h.store.size).toBe(0);
    // archivo pequeño: se cifra entero y va por la subida simple de siempre
    const smallPlain = bytesOf(3000); const smallSealed = await sealedOf(smallPlain);
    const small = harness(provider()); await runDirectSend(small.d, input(new Blob([smallPlain as BlobPart]), smallPlain, smallSealed));
    expect(small.log.uploadFile).toHaveLength(1);
    expect(sha(new Uint8Array(await small.log.uploadFile[0].arrayBuffer()))).toBe(sha(smallSealed));
  });

  it("si lo cifrado no es lo declarado (otro archivo u otra clave), no envía: PART_BYTES_MISMATCH sin efecto y el progreso se descarta", async () => {
    const p = provider(); const h = harness(p);
    await expect(runDirectSend(h.d, input(bigFile, big, bigSealed, "0".repeat(64)))).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" } });
    expect(h.log.sent).toHaveLength(0); expect(h.store.size).toBe(0);
    // El archivo grande cambia tras declararlo: la parte distinta no se sube y no hay envío.
    const changed = harness(provider());
    await expect(runDirectSend(changed.d, { ...input(bigFile, big, bigSealed), file: new Blob([changedAt(big, 7) as BlobPart]) })).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" } });
    expect(changed.log.sent).toHaveLength(0);
    const smallPlain = bytesOf(3000); const small = harness(provider());
    await expect(runDirectSend(small.d, input(new Blob([smallPlain as BlobPart]), smallPlain, await sealedOf(smallPlain, otherKey)))).rejects.toMatchObject({ failure: { code: "PART_BYTES_MISMATCH" } });
    expect(small.log.uploadFile).toHaveLength(0); expect(small.log.sent).toHaveLength(0);
  });

  it("subida interrumpida → fallo SIN efecto con el progreso guardado; el reintento con la MISMA identidad sube solo lo que falta y envía una sola vez", async () => {
    const p = provider(); const h = harness(p); let block = true;
    p.faults.push((index) => (block && index >= 12 ? new Error("network down") : null));
    await expect(runDirectSend({ ...h.d, resumable: { ...h.d.resumable!, maxAttemptsPerPart: 1 } }, input(bigFile, big, bigSealed))).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED" } });
    expect(h.log.sent).toHaveLength(0); const kept = h.store.get("-4242")!; expect(kept.done.size).toBeGreaterThanOrEqual(12);
    block = false; const before = p.accepted.length; const doneBefore = new Set(kept.done);
    const r = await runDirectSend(h.d, input(bigFile, big, bigSealed)); expect(r.messageId).toBe(9001); expect(h.log.sent).toHaveLength(1);
    expect(p.accepted.slice(before).every((x) => !doneBefore.has(x.index))).toBe(true); // ninguna parte ya confirmada se volvió a subir
    expect(sha(p.assemble(kept.fileId, kept.totalParts))).toBe(sha(bigSealed));
  });

  it("envío final incierto (respuesta perdida) → UNCERTAIN y NO se reenvía (C7.8); un rechazo explícito del envío es sin efecto", async () => {
    const p = provider(); let sends = 0;
    const lost = harness(p, { sendMedia: async () => { sends++; throw new Error("TIMEOUT"); } });
    await expect(runDirectSend(lost.d, input(bigFile, big, bigSealed))).rejects.toMatchObject({ failure: { kind: "UNCERTAIN" } }); expect(sends).toBe(1);
    const flood = harness(provider(), { sendMedia: async () => { throw rpc("FLOOD_WAIT_7", 420); } });
    const e = await runDirectSend(flood.d, input(bigFile, big, bigSealed)).catch((x) => x); expect(e).toBeInstanceOf(DirectSendError); expect(e.failure).toMatchObject({ kind: "REJECTED" });
  });

  it("una clave mal formada o un tamaño que no es el cifrado del archivo se rechazan antes de leer nada", async () => {
    const h = harness(provider()); const base = input(bigFile, big, bigSealed);
    await expect(runDirectSend(h.d, { ...base, cipher: { ...base.cipher, keyId: "x" } })).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "CIPHER_INVALID" } });
    await expect(runDirectSend(h.d, { ...base, size: big.length })).rejects.toMatchObject({ failure: { kind: "PERMANENT", code: "FILE_SIZE_MISMATCH" } });
    expect(h.log.saves).toHaveLength(0);
  });
});
