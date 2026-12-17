// @vitest-environment node
// E70 — Direct B (Web): núcleo de envío/clasificación, flujo de transferencia con ticket/informe/recibo, lectura directa (objetos BGE1, hash de
// lo cifrado) y puerto de sesión. TODO con dobles (sin Telegram real, sin red): no prueba el aislamiento entre usuarios que comparten un bot ni G2.
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { P, plainBytes, sameBytes, sealedPart, sendCipher, type SealedPart } from "../helpers/bge1Fixture";
import { createBge1Telegram, type Bge1Telegram, type WireEncryption } from "../helpers/bge1Telegram";
import { CatalogApiError } from "../../src/features/library/catalog/catalogApi";
import { DirectSendError, classifyDirectError, runDirectSend } from "../../src/features/library/catalog/catalogDirectCore";
import { DirectUnavailableError, type DirectPort, type DirectReadRef, type DirectSendRequest } from "../../src/features/library/catalog/catalogDirectTypes";
import { DIRECT_DEFAULTS, createCatalogDirectPort, type DirectRuntime } from "../../src/features/library/catalog/catalogDirectPort";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createCatalogTransfer } from "../../src/features/library/catalog/catalogTransfer";

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const rpc = (text: string, code = 400) => Object.assign(new Error(text), { text, code });

describe("catalogDirectCore: clasificación fail-closed y orden subida → envío", () => {
  it("subida: nunca incierta; envío: solo un error RPC explícito prueba la ausencia de efecto; lo desconocido es UNCERTAIN", () => {
    expect(classifyDirectError(rpc("FLOOD_WAIT_7"), "send")).toMatchObject({ kind: "REJECTED", retryAfterMs: 7000 });
    expect(classifyDirectError(rpc("SLOWMODE_WAIT_3"), "send")).toMatchObject({ kind: "REJECTED", retryAfterMs: 3000 });
    expect(classifyDirectError(rpc("CHAT_WRITE_FORBIDDEN", 403), "send")).toMatchObject({ kind: "PERMANENT" });
    expect(classifyDirectError(rpc("AUTH_KEY_UNREGISTERED", 401), "send")).toMatchObject({ kind: "REVOKED" });
    expect(classifyDirectError(rpc("AUTH_KEY_UNREGISTERED", 401), "upload")).toMatchObject({ kind: "REVOKED" });
    expect(classifyDirectError(new Error("socket closed"), "send")).toMatchObject({ kind: "UNCERTAIN" });
    expect(classifyDirectError(new Error("timeout"), "send")).toMatchObject({ kind: "UNCERTAIN" });
    expect(classifyDirectError(rpc("RANDOM_ID_DUPLICATE"), "send")).toMatchObject({ kind: "UNCERTAIN" });
    expect(classifyDirectError(undefined, "send")).toMatchObject({ kind: "UNCERTAIN" });
    expect(classifyDirectError(new Error("socket closed"), "upload")).toMatchObject({ kind: "UPLOAD_FAILED" });
    expect(classifyDirectError(rpc("FLOOD_WAIT_4"), "upload")).toMatchObject({ kind: "UPLOAD_FAILED", retryAfterMs: 4000 });
  });

  const caption = "catalog:v1 op=top-1 part=m0";
  // Ola 2: lo que se sube es la parte cifrada (BGE1); el tamaño del envío es el cifrado (3 + 16 de la etiqueta).
  let abc: SealedPart;
  beforeAll(async () => { abc = await sealedPart(new TextEncoder().encode("abc")); });
  function deps(over: { upload?: () => Promise<unknown>; send?: (media: unknown, p: { randomId: unknown }) => Promise<unknown> } = {}) {
    const calls: string[] = []; let sentRandom: unknown = null; let sentMedia: Record<string, unknown> | null = null; let uploadedFile: Blob | null = null;
    return {
      calls, get sentRandom() { return sentRandom; }, get sentMedia() { return sentMedia; }, get uploadedFile() { return uploadedFile; },
      deps: {
        client: {
          uploadFile: async (p: { file: Blob }) => { calls.push("upload"); uploadedFile = p.file; if (over.upload) return over.upload(); return { uploaded: true }; },
          sendMedia: async (_chat: number, media: unknown, p: { randomId: unknown }) => { calls.push("send"); sentRandom = p.randomId; sentMedia = media as Record<string, unknown>; if (over.send) return over.send(media, p); return { id: 4242, media: { fileSize: abc.cipherSize, raw: { id: { toString: () => "777" } } } }; },
        },
        makeMedia: (uploaded: unknown, o: Record<string, unknown>) => ({ uploaded, ...o }),
        toLong: (d: string) => ({ long: d }),
        chatId: -100123,
      },
    };
  }
  const input = (over: Record<string, unknown> = {}) => ({ file: new Blob(["abc"]), filename: "a.mp3", mime: "audio/mpeg", caption, randomId: "-123456789012345", size: abc.cipherSize, cipher: sendCipher(abc), ...over });

  it("sube primero la parte cifrada, envía con el randomId y el caption del ticket y devuelve el recibo del mensaje", async () => {
    const h = deps();
    const r = await runDirectSend(h.deps as never, input());
    expect(h.calls).toEqual(["upload", "send"]);
    expect(new Uint8Array(await h.uploadedFile!.arrayBuffer())).toEqual(abc.sealed);
    expect(h.sentRandom).toEqual({ long: "-123456789012345" }); expect((h.sentMedia as Record<string, unknown>).caption).toBe(caption);
    expect((h.sentMedia as Record<string, unknown>).fileSize).toBe(19);
    expect(r).toEqual({ messageId: 4242, documentId: "777", size: 19 });
  });
  it("entradas inválidas fallan ANTES de cualquier efecto (identidad, tamaño, caption, cifrado)", async () => {
    for (const bad of [{ randomId: "abc" }, { randomId: "9".repeat(25) }, { size: 3 }, { size: 20 }, { caption: "hola" }, { cipher: undefined }, { cipher: { ...sendCipher(abc), declaredSha256: "x" } }, { cipher: abc.cipher },
      { cipher: { ...sendCipher(abc), plainPartSha256s: [] } }, { cipher: { ...sendCipher(abc), plainPartSha256s: ["x"] } }]) {
      const h = deps();
      await expect(runDirectSend(h.deps as never, input(bad))).rejects.toMatchObject({ failure: { kind: "PERMANENT" } });
      expect(h.calls).toEqual([]);
    }
  });
  it("fallo de subida = sin efecto (no se llega a enviar); fallo RPC en el envío = REJECTED; red/timeout/sin id = UNCERTAIN", async () => {
    let h = deps({ upload: async () => { throw new Error("socket closed"); } });
    await expect(runDirectSend(h.deps as never, input())).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED" } }); expect(h.calls).toEqual(["upload"]);
    h = deps({ send: async () => { throw rpc("FLOOD_WAIT_2"); } });
    await expect(runDirectSend(h.deps as never, input())).rejects.toMatchObject({ failure: { kind: "REJECTED", retryAfterMs: 2000 } });
    h = deps({ send: async () => { throw new Error("timeout"); } });
    await expect(runDirectSend(h.deps as never, input())).rejects.toBeInstanceOf(DirectSendError);
    await expect(runDirectSend(h.deps as never, input())).rejects.toMatchObject({ failure: { kind: "UNCERTAIN" } });
    h = deps({ send: async () => ({ media: {} }) });
    await expect(runDirectSend(h.deps as never, input())).rejects.toMatchObject({ failure: { kind: "UNCERTAIN", code: "NO_MESSAGE_ID" } });
  });
});

// ---------- transferencia con ticket / informe / recibo ----------
type Call = { url: string; method: string; body: unknown };
const TICKET = (attempt: number, over: Record<string, unknown> = {}) => ({ operationId: "top-1", partKey: "m0", attempt, randomId: "-777", caption: "catalog:v1 op=top-1 part=m0", chatId: "-1001", botId: "Bot20", sessionId: "ds-1", filename: "a.mp3", mime: "audio/mpeg", size: 19, plainSize: 3, declaredSha256: "d".repeat(64), level: "CLIENT", ...over });
const OP = (status = "VERIFYING") => ({ operationId: "top-1", kind: "IMPORT", status, beatId: "b-1", parts: [], progress: { total: 1, verified: 0, receipts: 1 }, reservation: null, result: null, lastError: null });

function server(handler: (c: Call, n: number) => { status: number; body?: unknown } | Error) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { url: String(input).replace("https://cloud.invalid/api", ""), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body };
    calls.push(c); const r = handler(c, calls.length);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
function fakePort(over: Partial<DirectPort> & { sent?: DirectSendRequest[] } = {}): DirectPort & { sent: DirectSendRequest[] } {
  const sent: DirectSendRequest[] = over.sent ?? [];
  return {
    sent,
    ready: over.ready ?? (async () => true),
    send: over.send ?? (async (i) => { sent.push(i); return { messageId: 5001, documentId: "88", size: i.size, senderId: "20", chatId: i.chatId }; }),
    read: over.read ?? (async () => { throw new DirectUnavailableError("SESSION"); }),
    lease: over.lease ?? (() => ({ sessionId: "ds-1", transportId: "Bot20" })),
    ...(over.reopen ? { reopen: over.reopen } : {}),
    close: async () => {},
  };
}
const waits: number[] = [];
const mk = (fetchImpl: typeof fetch, direct: DirectPort | null) => createCatalogTransfer({ fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "e1", epoch: "1" }), sleep: async (ms) => { waits.push(ms); }, direct });
const blob = () => new Blob([new TextEncoder().encode("abc")], { type: "audio/mpeg" });
// Clave de la parte (BGE1): el puerto la recibe en cada envío; aquí el puerto es un doble y no cifra.
let partCipher: { key: CryptoKey; keyId: string; partIndex: number; cipherSha256: string; plainPartSha256s: string[] };
beforeAll(async () => { const sealed = await sealedPart(new TextEncoder().encode("abc")); partCipher = { key: sealed.cipher.key, keyId: sealed.cipher.keyId, partIndex: 0, cipherSha256: "d".repeat(64), plainPartSha256s: sendCipher(sealed).plainPartSha256s }; });
const paths = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url.replace("/catalog/v1/operations/top-1/parts/m0", "")}`);

describe("catalogTransfer Direct B", () => {
  it("camino feliz: ticket → envío con la identidad del servidor → recibo; ni capacidad ni bytes por el gateway", async () => {
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/direct-receipt") ? { status: 200, body: { ...OP(), upload: { state: "RECEIPT", level: "CLIENT" } } } : { status: 404 }));
    const port = fakePort(); const t = mk(s.fetchImpl, port);
    const r = await t.uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher });
    expect(r.state).toBe("RECEIPT");
    expect(paths(s.calls)).toEqual(["POST /send-ticket", "PUT /direct-receipt"]);
    // El ticket nombra el arriendo; el envío va con el bot del ticket, el tamaño cifrado y la clave con el SHA cifrado que fijó el servidor.
    expect(s.calls[0].body).toEqual({ sessionId: "ds-1" });
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toMatchObject({ randomId: "-777", caption: "catalog:v1 op=top-1 part=m0", chatId: "-1001", transportId: "Bot20", size: 19, filename: "a.mp3", cipher: { key: partCipher.key, keyId: partCipher.keyId, partIndex: 0, partPlainSize: 3, declaredSha256: "d".repeat(64), plainPartSha256s: partCipher.plainPartSha256s } });
    expect(s.calls[1].body).toEqual({ attempt: 1, receipt: { messageId: 5001, documentId: "88", size: 19, senderId: "20", chatId: "-1001" } });
  });

  it("rechazo sin efecto (flood): informa, espera y pide OTRO ticket con la MISMA identidad; un único envío efectivo", async () => {
    waits.length = 0; let tickets = 0; let sends = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(++tickets) } : c.url.endsWith("/send-report") ? { status: 200, body: { state: "REJECTED", retry: "SAME_IDENTITY" } } : c.url.endsWith("/direct-receipt") ? { status: 200, body: OP() } : { status: 404 }));
    const port = fakePort({ send: async (i) => { if (++sends === 1) throw new DirectSendError({ kind: "REJECTED", code: "FLOOD_WAIT_3", retryAfterMs: 3000 }); return { messageId: 5002, documentId: null, size: i.size, senderId: "20", chatId: i.chatId }; } });
    const r = await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher });
    expect(r.state).toBe("RECEIPT"); expect(waits).toEqual([3000]);
    expect(paths(s.calls)).toEqual(["POST /send-ticket", "POST /send-report", "POST /send-ticket", "PUT /direct-receipt"]);
    expect(s.calls[1].body).toMatchObject({ attempt: 1, outcome: "REJECTED", code: "FLOOD_WAIT_3", retryAfterMs: 3000 });
    expect(s.calls[3].body).toMatchObject({ attempt: 2 });
  });

  it("incierto (respuesta perdida / error desconocido): informa UNCERTAIN y NO reenvía; se observa la operación", async () => {
    for (const failure of [new DirectSendError({ kind: "UNCERTAIN", code: "ETIMEDOUT", retryAfterMs: 60_000 }), new Error("worker crashed")]) {
      let sends = 0;
      const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/send-report") ? { status: 200, body: { state: "UNCERTAIN", reconcile: true, resend: "BLOCKED" } } : c.url.endsWith("/operations/top-1") ? { status: 200, body: OP("RECONCILE") } : { status: 404 }));
      const port = fakePort({ send: async () => { sends++; throw failure; } });
      const r = await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher });
      expect(r.state).toBe("UNCERTAIN"); expect(sends).toBe(1);
      expect(s.calls.filter((c) => c.url.endsWith("/send-ticket"))).toHaveLength(1);
      expect(s.calls.find((c) => c.url.endsWith("/send-report"))!.body).toMatchObject({ outcome: "UNCERTAIN" });
    }
  });

  it("si el informe no llega al servidor, el resultado se trata como incierto (nunca reintenta)", async () => {
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/send-report") ? new Error("offline") : { status: 200, body: OP("RECONCILE") }));
    const port = fakePort({ send: async () => { throw new DirectSendError({ kind: "REJECTED", code: "FLOOD_WAIT_9", retryAfterMs: 9000 }); } });
    const r = await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher });
    expect(r.state).toBe("UNCERTAIN"); expect(s.calls.filter((c) => c.url.endsWith("/send-ticket"))).toHaveLength(1);
  });

  it("PERMANENT → 403 visible; REVOKED → CREDENTIAL_REVOKED; sin sesión en el envío → sin efecto, mismo mecanismo de reintento", async () => {
    for (const [kind, code, status] of [["PERMANENT", "SEND_REJECTED_PERMANENT", 403], ["REVOKED", "CREDENTIAL_REVOKED", 503]] as const) {
      const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : { status: 200, body: { state: kind } }));
      const port = fakePort({ send: async () => { throw new DirectSendError({ kind, code: "X", retryAfterMs: 0 }); } });
      await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ code, status });
    }
    waits.length = 0; let n = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(++n) } : c.url.endsWith("/send-report") ? { status: 200, body: { state: "UPLOAD_FAILED", retry: "SAME_IDENTITY" } } : { status: 200, body: OP() }));
    let sends = 0; const port = fakePort({ send: async (i) => { if (++sends === 1) throw new DirectUnavailableError("SESSION"); return { messageId: 9, documentId: null, size: i.size, senderId: "20", chatId: i.chatId }; } });
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT");
    expect(s.calls.find((c) => c.url.endsWith("/send-report"))!.body).toMatchObject({ outcome: "UPLOAD_FAILED", code: "DIRECT_UNAVAILABLE" });
  });

  it("PART_UNCERTAIN al pedir el ticket → incierto sin enviar; tamaño distinto → informa sin efecto y pide reseleccionar; sesión no lista o sin puerto → DIRECT_UNAVAILABLE sin tocar el Cloud", async () => {
    let s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 409, body: { code: "PART_UNCERTAIN", error: "uncertain" } } : { status: 200, body: OP("RECONCILE") }));
    let port = fakePort();
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("UNCERTAIN"); expect(port.sent).toHaveLength(0);
    s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1, { size: 3 }) } : { status: 200, body: {} }));
    port = fakePort();
    await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ code: "PART_BYTES_MISMATCH" });
    expect(port.sent).toHaveLength(0); expect(s.calls.find((c) => c.url.endsWith("/send-report"))!.body).toMatchObject({ outcome: "UPLOAD_FAILED", code: "BYTES_MISMATCH" });
    // E77: sin sesión directa (o sin puerto) la subida falla ANTES de cualquier efecto y nunca se usa el Cloud para los bytes
    for (const direct of [fakePort({ ready: async () => false }), null]) {
      s = server(() => ({ status: 500, body: {} }));
      await expect(mk(s.fetchImpl, direct).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ status: 503, code: "DIRECT_UNAVAILABLE" });
      expect(s.calls).toHaveLength(0);
    }
  });

  it("recibo: fallos de red reintentados (idempotente) y, si no se logra, incierto; RECEIPT_CONFLICT es visible y no se reenvía", async () => {
    waits.length = 0; let receipts = 0;
    let s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/direct-receipt") ? (++receipts < 3 ? new Error("offline") : { status: 200, body: OP() }) : { status: 404 }));
    let port = fakePort();
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT"); expect(receipts).toBe(3); expect(port.sent).toHaveLength(1);
    s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/direct-receipt") ? new Error("offline") : { status: 200, body: OP("RECONCILE") }));
    port = fakePort();
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("UNCERTAIN"); expect(port.sent).toHaveLength(1);
    s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : c.url.endsWith("/direct-receipt") ? { status: 409, body: { code: "RECEIPT_CONFLICT", error: "x" } } : { status: 404 }));
    port = fakePort();
    await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toBeInstanceOf(CatalogApiError); expect(port.sent).toHaveLength(1);
  });
});

describe("catalogTransfer Direct B: arriendo y bytes cifrados (Ola 2)", () => {
  it("cada ticket nombra el arriendo vigente: tras un rechazo y un relevo de bot, el siguiente ticket lleva la sesión nueva y el envío su bot", async () => {
    let lease = { sessionId: "ds-1", transportId: "Bot20" }; let tickets = 0; let sends = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(++tickets, { botId: (c.body as { sessionId: string }).sessionId === "ds-2" ? "Bot31" : "Bot20" }) } : c.url.endsWith("/send-report") ? { status: 200, body: { state: "UPLOAD_FAILED" } } : { status: 200, body: OP() }));
    const port = fakePort({ lease: () => lease, send: async (i) => { if (++sends === 1) { lease = { sessionId: "ds-2", transportId: "Bot31" }; throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "SESSION_CHANGED", retryAfterMs: 1 }); } port.sent.push(i); return { messageId: 7, documentId: null, size: i.size, senderId: "31", chatId: i.chatId }; } });
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT");
    expect(s.calls.filter((c) => c.url.endsWith("/send-ticket")).map((c) => c.body)).toEqual([{ sessionId: "ds-1" }, { sessionId: "ds-2" }]);
    expect(port.sent.map((i) => i.transportId)).toEqual(["Bot31"]);
  });

  it("arriendo sustituido entre la lectura y el ticket (SESSION_LEASE_INVALID): sin ticket no hubo efecto y se repite con el vigente; sin arriendo, nada", async () => {
    let tickets = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? (++tickets === 1 ? { status: 409, body: { code: "SESSION_LEASE_INVALID", error: "lease" } } : { status: 201, body: TICKET(1) }) : { status: 200, body: OP() }));
    const port = fakePort();
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT");
    expect([tickets, port.sent.length]).toEqual([2, 1]);
    const none = server(() => ({ status: 500, body: {} }));
    await expect(mk(none.fetchImpl, fakePort({ lease: () => null })).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ status: 503, code: "DIRECT_UNAVAILABLE" });
    expect(none.calls).toHaveLength(0);
  });

  it("arriendo que ya no vale (soltado por otra pestaña o caducado): se reabre la sesión UNA vez, sin esperar, y se repite con el arriendo nuevo", async () => {
    let tickets = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? (++tickets === 1 ? { status: 409, body: { code: "SESSION_LEASE_INVALID", error: "lease" } } : { status: 201, body: TICKET(1) }) : { status: 200, body: OP() }));
    let lease = { sessionId: "ds-1", transportId: "Bot20" };
    const reopened: string[] = [];
    const port = fakePort({ lease: () => lease, reopen: async (sessionId) => { reopened.push(sessionId); lease = { sessionId: "ds-2", transportId: "Bot21" }; return true; } });
    waits.length = 0;
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT");
    expect(reopened).toEqual(["ds-1"]);
    expect(s.calls.filter((c) => c.url.endsWith("/send-ticket")).map((c) => c.body)).toEqual([{ sessionId: "ds-1" }, { sessionId: "ds-2" }]);
    expect(waits).toEqual([]);
    // si la sesión nueva tampoco vale, no se reabre otra vez: se reintenta con espera y al final se informa
    const always = server((c) => (c.url.endsWith("/send-ticket") ? { status: 409, body: { code: "SESSION_LEASE_INVALID", error: "lease" } } : { status: 200, body: OP() }));
    const again: string[] = [];
    const stuck = fakePort({ reopen: async (sessionId) => { again.push(sessionId); return true; } });
    await expect(mk(always.fetchImpl, stuck).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ code: "SESSION_LEASE_INVALID" });
    expect(again).toEqual(["ds-1"]);
    expect(stuck.sent).toHaveLength(0);
  });

  it("PART_BYTES_MISMATCH del Worker (lo cifrado no es lo declarado): se informa sin efecto, no se envía y no se reintenta", async () => {
    let tickets = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(++tickets) } : { status: 200, body: { state: "UPLOAD_FAILED" } }));
    const port = fakePort({ send: async () => { throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 }); } });
    await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ status: 409, code: "PART_BYTES_MISMATCH" });
    expect(tickets).toBe(1); expect(port.sent).toHaveLength(0);
    expect(s.calls.find((c) => c.url.endsWith("/send-report"))!.body).toMatchObject({ outcome: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" });
  });

  it("un ticket que declara otro contenido que el preparado (reanudación con otro archivo): sin efecto, nada se cifra ni se envía", async () => {
    let tickets = 0;
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(++tickets, { declaredSha256: "e".repeat(64) }) } : { status: 200, body: { state: "UPLOAD_FAILED" } }));
    const port = fakePort();
    await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ status: 409, code: "PART_BYTES_MISMATCH" });
    expect(tickets).toBe(1); expect(port.sent).toHaveLength(0);
    expect(s.calls.find((c) => c.url.endsWith("/send-report"))!.body).toMatchObject({ outcome: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" });
  });

  it("el núcleo real del Worker: otro archivo con la misma clave y el SHA declarado no se sube ni se envía (no reutiliza nonces con otros datos)", async () => {
    const declared = await sealedPart(new TextEncoder().encode("abc"));
    const calls: string[] = [];
    const deps = { client: { uploadFile: async () => { calls.push("upload"); return {}; }, sendMedia: async () => { calls.push("send"); return { id: 1 }; } }, makeMedia: (u: unknown) => u, toLong: (d: string) => d, chatId: -1 };
    await expect(runDirectSend(deps as never, { file: new Blob(["abd"]), filename: "a.mp3", mime: "audio/mpeg", caption: "catalog:v1 op=top-1 part=m0", randomId: "-1", size: declared.cipherSize, cipher: sendCipher(declared) })).rejects.toMatchObject({ failure: { kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH" } });
    expect(calls).toEqual([]);
  });
});

// ---------- lectura directa ----------
// Ola 2: el archivo está en el «Telegram» doble como objeto BGE1 (tests/helpers/bge1Telegram.ts); el acceso trae la clave y los tamaños en
// claro y cifrado; el puerto doble descifra como el Worker y, con `hash`, da el SHA-256 de lo CIFRADO de la parte entera.
const bytes = (() => { const b = new Uint8Array(5000); for (let i = 0; i < b.length; i++) b[i] = (i * 13 + 5) & 0xff; return b; })();
let media: Bge1Telegram; let mediaEnc: WireEncryption;
beforeAll(async () => { media = createBge1Telegram(); mediaEnc = await media.storeFile(bytes); });
type AccessOver = { bytesVerified?: boolean; cipherSha256?: string | null; encryption?: unknown };
const accessBody = (over: AccessOver = {}) => ({ fileId: "f-1", beatId: "b-1", role: "MASTER", slotKey: "MASTER", revision: "1", filename: "a.mp3", mime: "audio/mpeg", plainSize: bytes.length, plainSha256: sha(bytes), cacheKey: "u:1:b-1:f-1:1", epoch: "1", revisionLibrary: "1", ttlMs: 600000,
  encryption: over.encryption !== undefined ? over.encryption : { ...mediaEnc, parts: mediaEnc.parts.map((p) => ({ ...p, bytesVerified: over.bytesVerified === true, ...(over.cipherSha256 !== undefined ? { cipherSha256: over.cipherSha256 } : {}) })) } });
function mediaServer(over: AccessOver = {}) {
  return server((c) => {
    if (c.url.includes("/files/f-1/access")) return { status: 201, body: accessBody(over) };
    if (c.url.includes("/files/f-1/parts/0/bytes")) return { status: 200, body: { level: "BYTES" } };
    return { status: 404, body: {} };
  });
}
const client = (s: ReturnType<typeof server>, direct: DirectPort | null) => createCatalogMediaClient({ fetchImpl: s.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "e", epoch: "1" }), accountId: () => "acc", direct });
const readerFor = (log: Array<{ ref: DirectReadRef; offset?: number; length?: number; hash?: boolean }>): DirectPort["read"] => async (ref, o = {}) => {
  log.push({ ref, offset: o.offset, length: o.length, hash: o.hash });
  return media.port.read(ref, o);
};

describe("catalogMediaClient Direct B", () => {
  it("descarga directa: lee la parte con su clave, descifra, compara el SHA-256 de lo CIFRADO con PostgreSQL, atestigua BYTES y el Cloud solo recibe metadatos", async () => {
    const s = mediaServer(); const log: Array<{ ref: DirectReadRef; offset?: number; length?: number; hash?: boolean }> = [];
    const c = client(s, fakePort({ read: readerFor(log) }));
    const r = await c.downloadFile("f-1");
    expect(new Uint8Array(await r.blob.arrayBuffer())).toEqual(bytes); expect(r.blob.size).toBe(bytes.length); // el reproductor ve el tamaño en claro
    const p0 = mediaEnc.parts[0];
    expect(log).toEqual([{ ref: { chatId: "-1001", messageId: p0.messageId, documentId: p0.documentId, size: p0.cipherSize, mime: "audio/mpeg", cipher: { key: expect.any(CryptoKey), keyId: mediaEnc.keyId, partIndex: 0, partPlainSize: bytes.length } }, offset: 0, length: bytes.length, hash: true }]);
    expect(p0.cipherSize).toBe(bytes.length + 16); expect(r.access.plainSize).toBe(bytes.length);
    expect(s.calls.some((x) => x.url.includes("/catalog/v1/media/"))).toBe(false);
    expect(s.calls[0].url.endsWith("/files/f-1/access")).toBe(true); expect(s.calls.every((x) => typeof x.body !== "object" || !(x.body instanceof Blob))).toBe(true);
    await new Promise((r2) => setTimeout(r2, 0));
    expect(s.calls.find((x) => x.url.includes("/parts/0/bytes"))!.body).toEqual({ sha256: p0.cipherSha256, size: p0.cipherSize });
    expect(c.metrics).toMatchObject({ directReads: 1, directBytes: bytes.length, directFailures: 0, bytesConfirmed: 1 });
  });
  it("SHA-256 cifrado distinto del de PostgreSQL → MEDIA_HASH_MISMATCH sin atestiguar; objeto alterado → DECRYPT_FAILED sin reintento; ya atestiguado → no repite el informe", async () => {
    let s = mediaServer({ cipherSha256: "0".repeat(64) });
    await expect(client(s, fakePort({ read: readerFor([]) })).downloadFile("f-1")).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
    expect(s.calls.some((x) => x.url.includes("/catalog/v1/media/") || x.url.includes("/parts/0/bytes"))).toBe(false);
    const evil = createBge1Telegram(); const enc = await evil.storeFile(bytes); evil.tamper(enc.parts[0].messageId, 100);
    s = mediaServer({ encryption: enc }); const log: Array<{ ref: DirectReadRef }> = [];
    const c = client(s, fakePort({ read: async (ref, o) => { log.push({ ref }); return evil.port.read(ref, o); } }));
    await expect(c.downloadFile("f-1")).rejects.toMatchObject({ status: 502, code: "DECRYPT_FAILED" });
    expect(log).toHaveLength(1); expect(c.metrics.integrityFailures).toBe(1); expect(s.calls.some((x) => x.url.includes("/parts/0/bytes"))).toBe(false);
    s = mediaServer({ bytesVerified: true });
    await client(s, fakePort({ read: readerFor([]) })).downloadFile("f-1"); await new Promise((r) => setTimeout(r, 0));
    expect(s.calls.some((x) => x.url.includes("/parts/0/bytes"))).toBe(false);
  });
  it("sin sesión Direct → DIRECT_UNAVAILABLE; lectura fallida → MEDIA_UNAVAILABLE; sin puerto → DIRECT_UNAVAILABLE; sin clave → FILE_KEY_MISSING sin leer. Nunca se piden bytes al Cloud ni se lee en claro", async () => {
    const reads: string[] = [];
    const cases: Array<[DirectPort | null, string, number, AccessOver?]> = [
      [fakePort({ ready: async () => false }), "DIRECT_UNAVAILABLE", 503], [fakePort({ read: async () => { reads.push("lost"); throw new Error("lost"); } }), "MEDIA_UNAVAILABLE", 502], [null, "DIRECT_UNAVAILABLE", 503],
      [fakePort({ read: async () => { reads.push("nokey"); throw new Error("no"); } }), "FILE_KEY_MISSING", 502, { encryption: null }],
    ];
    for (const [port, code, status, over] of cases) {
      const s = server((c) => (c.url.includes("/access") ? { status: 201, body: accessBody(over) } : { status: 500 }));
      const c = createCatalogMediaClient({ fetchImpl: s.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "e", epoch: "1" }), accountId: () => "acc", direct: port });
      await expect(c.downloadFile("f-1")).rejects.toMatchObject({ code, status });
      expect(s.calls.map((x) => x.url.replace("/catalog/v1/files/f-1", ""))).toEqual(["/access"]); // solo la autorización; ninguna ruta de bytes
    }
    expect(reads).toEqual(["lost"]);
  });
});

// ---------- puerto de sesión ----------
// Parte de 3 trozos BGE1 y 100 bytes. El Worker doble sirve EN CLARO los trozos pedidos (el descifrado y sus fallos se prueban en
// webTransportWorker.test.ts) y, con `hash`, el bloque final devuelve el SHA-256 de lo CIFRADO, como el Worker.
const PART = plainBytes(3 * P + 100, 5);
let part: SealedPart;
beforeAll(async () => { part = await sealedPart(PART); });
const partRef = () => ({ chatId: "-1001", messageId: 5001, documentId: "88", size: part.cipherSize, cipher: part.cipher });
const served = (data: Uint8Array, i: { offset: number; length: number }) => data.slice(i.offset, Math.min(data.length, i.offset + i.length)).buffer as ArrayBuffer;
const sendRequest = () => ({ blob: new Blob(["abc"]), filename: "a", mime: "x", caption: "catalog:v1 op=a part=b", randomId: "1", chatId: "-1001", transportId: "Bot20", size: 19, cipher: { ...part.cipher, partPlainSize: 3, declaredSha256: "a".repeat(64) } });

function fakeRuntime(over: Partial<DirectRuntime> = {}) {
  const log: string[] = []; const reads: Array<{ offset: number; length: number }> = []; const chats: string[] = []; const inputs: Array<Record<string, unknown>> = [];
  const rt = {
    log, reads, chats, inputs,
    initialize: async () => { log.push("init"); },
    replaceCredentials: async () => {}, verifyIdentity: async () => {}, verifyReady: async () => {},
    shutdown: async () => { log.push("shutdown"); },
    catalogSend: over.catalogSend ?? (async (i) => { chats.push(i.chatId); inputs.push(i as never); return { messageId: 1, documentId: null, size: i.size, senderId: "20", chatId: "-1001" }; }),
    catalogRead: over.catalogRead ?? (async (i) => { reads.push({ offset: i.offset, length: i.length }); chats.push(i.chatId); inputs.push(i as never); return { buffer: served(PART, i), totalBytes: i.cipher.partPlainSize, ...(i.hash?.final ? { sha256: part.sha256 } : {}) }; }),
    cancelCatalogRead: () => {},
  };
  return rt as unknown as DirectRuntime & { log: string[]; reads: Array<{ offset: number; length: number }>; chats: string[]; inputs: Array<Record<string, unknown>> };
}
const fakeSession = { session_id: "ds-1", generation: 1, credential_version: 1, transport_id: "Bot20", drawers: [{ chatId: "-1001", writable: true }], heartbeat_interval_ms: 600000, temp_auth: { expires_at: Math.floor(Date.now() / 1000) + 600, expected_bot_id: "20", api_id: 1, dc_id: 2, binding: {} }, temp_auth_key: new Uint8Array(256) } as never;
const fakeApi = (over: Record<string, unknown> = {}) => ({ reserve: async () => ({ session_id: "ds-1" }), bind: async () => fakeSession, renew: async () => null, stop: async () => {}, ...over }) as never;

describe("catalogDirectPort", () => {
  it("ready abre la sesión una vez y la reutiliza; lease nombra el arriendo abierto; read y send llevan al Worker el chat, la referencia, el bot y la clave de quien llama", async () => {
    const rt = fakeRuntime(); const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi(), readyTimeoutMs: 2000 });
    expect(port.lease()).toBeNull();
    expect(await port.ready()).toBe(true); expect(await port.ready()).toBe(true); expect(rt.log.filter((x) => x === "init")).toHaveLength(1);
    expect(port.lease()).toEqual({ sessionId: "ds-1", transportId: "Bot20" });
    const full = await port.read(partRef(), { hash: true });
    expect(full.sha256).toBe(part.sha256); expect(sameBytes(new Uint8Array(await full.blob.arrayBuffer()), PART)).toBe(true);
    expect(rt.inputs.at(-1)).toMatchObject({ chatId: "-1001", messageId: 5001, documentId: "88", cipherSize: part.cipherSize, offset: 0, length: PART.length, cipher: part.cipher });
    const request = sendRequest();
    expect((await port.send(request)).messageId).toBe(1);
    expect(rt.inputs.at(-1)).toEqual({ chatId: "-1001", transportId: "Bot20", file: request.blob, filename: "a", mime: "x", caption: "catalog:v1 op=a part=b", randomId: "1", size: 19, cipher: request.cipher });
    // El chat de almacenamiento llega tal cual al Worker, que rechaza uno ajeno a su sesión sin tocar Telegram (webTransportWorker.test.ts).
    expect(rt.chats).toEqual(["-1001", "-1001"]);
    await port.close(); expect(rt.log).toContain("shutdown"); expect(await port.ready()).toBe(false); expect(port.lease()).toBeNull();
  });
  it("read pide trozos BGE1 ENTEROS (del límite anterior al siguiente o al final de la parte) y recorta; el prefijo de 2 trozos es una sola llamada; hash solo de la parte completa", async () => {
    const rt = fakeRuntime(); const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    const cases: Array<[number, number, { offset: number; length: number }]> = [
      [0, 2 * P, { offset: 0, length: 131_040 }], // prefijo de arranque: 2 trozos exactos
      [70_000, 500, { offset: P, length: P }], // dentro de un trozo: el trozo entero
      [131_000, 100, { offset: P, length: 2 * P }], // cruza un límite: los dos trozos
      [3 * P + 40, 60, { offset: 3 * P, length: 100 }], // el último trozo es corto: hasta el final de la parte
      [2 * P, 5_000_000, { offset: 2 * P, length: P + 100 }], // pedir de más se recorta al final de la parte
    ];
    for (const [offset, length, worker] of cases) {
      const out = await port.read(partRef(), { offset, length, hash: true });
      expect(rt.reads.at(-1)).toEqual(worker);
      expect(new Uint8Array(await out.blob.arrayBuffer())).toEqual(PART.subarray(offset, offset + length));
      expect(out.sha256).toBeNull(); expect(rt.inputs.at(-1)!.hash).toBeUndefined();
    }
    expect(rt.reads).toHaveLength(cases.length); // una llamada por rango
    await port.close();
  });
  it("una parte de más de 256 trozos se lee en bloques de 256 trozos (16 MiB cifrados) con la misma sesión de hash; solo el último da el resumen", async () => {
    const big = plainBytes(256 * P + 1000, 9); const sealed = await sealedPart(big, 3);
    const rt = fakeRuntime({ catalogRead: async (i) => { rt.reads.push({ offset: i.offset, length: i.length }); rt.inputs.push(i as never); return { buffer: served(big, i), totalBytes: i.cipher.partPlainSize, ...(i.hash?.final ? { sha256: sealed.sha256 } : {}) }; } });
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    const out = await port.read({ chatId: "-1001", messageId: 7, documentId: "9", size: sealed.cipherSize, cipher: sealed.cipher }, { hash: true });
    expect(rt.reads).toEqual([{ offset: 0, length: 256 * P }, { offset: 256 * P, length: 1000 }]);
    const hashes = rt.inputs.map((i) => i.hash as { session: string; final: boolean });
    expect(hashes[0].session).toBe(hashes[1].session); expect(hashes.map((h) => h.final)).toEqual([false, true]);
    expect(out.sha256).toBe(sealed.sha256); expect(sameBytes(new Uint8Array(await out.blob.arrayBuffer()), big)).toBe(true);
    await port.close();
  });
  it("errores del Worker: con clasificación se propaga; sin ella (Worker perdido) es UNCERTAIN; lectura corta es error", async () => {
    const failure = { kind: "REJECTED", code: "FLOOD_WAIT_5", retryAfterMs: 5000 };
    let rt = fakeRuntime({ catalogSend: async () => { throw Object.assign(new Error("send: FLOOD_WAIT_5"), { failure }); } });
    let port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    await expect(port.send(sendRequest())).rejects.toMatchObject({ failure });
    rt = fakeRuntime({ catalogSend: async () => { throw new Error("Worker stopped"); } }); port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    await expect(port.send(sendRequest())).rejects.toMatchObject({ failure: { kind: "UNCERTAIN", code: "WORKER_LOST" } });
    rt = fakeRuntime({ catalogRead: async () => ({ buffer: new ArrayBuffer(10), totalBytes: PART.length }) }); port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    await expect(port.read(partRef())).rejects.toBeInstanceOf(DirectUnavailableError);
  });
  it("MEDIA_MISMATCH y DECRYPT_FAILED son permanentes: no se repiten", async () => {
    for (const code of ["MEDIA_MISMATCH", "DECRYPT_FAILED"]) {
      let calls = 0;
      const rt = fakeRuntime({ catalogRead: async () => { calls++; throw Object.assign(new Error(code), { code }); } });
      const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
      const t0 = Date.now();
      await expect(port.read(partRef())).rejects.toMatchObject({ code });
      expect(calls).toBe(1); expect(Date.now() - t0).toBeLessThan(250);
      await port.close();
    }
  });
  it("sesión que falla: ready=false (el llamador usa el gateway) y no se reintenta hasta pasada la espera; deshabilitado → false sin abrir nada", async () => {
    let t = 1000; let binds = 0; const rt = fakeRuntime();
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; throw new Error("bind failed"); } }), retryAfterFailureMs: 60_000, now: () => t });
    expect(await port.ready()).toBe(false); expect(await port.ready()).toBe(false); expect(binds).toBe(1);
    t += 61_000; expect(await port.ready()).toBe(false); expect(binds).toBe(2);
    let built = 0; const off = createCatalogDirectPort({ enabled: () => false, runtime: () => { built++; return fakeRuntime(); }, api: fakeApi() });
    expect(await off.ready()).toBe(false); expect(built).toBe(0);
  });
});

// ---------- E73/E77: espera acotada, apertura compartida y preconexión (sin respaldo por el Cloud) ----------
import { vi } from "vitest";
import { DIRECT_WAIT, createLazyDirectPort } from "../../src/features/library/catalog/catalogDirectTypes";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";

const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("E73/E77 Direct B: espera acotada, preconexión y error claro sin respaldo por Cloud", () => {
  it("puerto: la espera acotada devuelve false sin marcar fallo ni cancelar la apertura; al terminar, la MISMA sesión queda lista (un solo bind)", async () => {
    const gate = deferred<void>(); let binds = 0; const rt = fakeRuntime();
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; await gate.promise; return fakeSession; } }), readyTimeoutMs: 5000 });
    const t0 = Date.now();
    expect(await port.ready(undefined, { maxWaitMs: 30 })).toBe(false); expect(Date.now() - t0).toBeLessThan(1000);
    expect(await port.ready(undefined, { maxWaitMs: 10 })).toBe(false); expect(binds).toBe(1); // sigue la misma apertura, sin enfriamiento
    gate.resolve();
    expect(await port.ready()).toBe(true); expect(await port.ready(undefined, { maxWaitMs: 10 })).toBe(true);
    expect(binds).toBe(1); expect(rt.log.filter((x) => x === "init")).toHaveLength(1);
    await port.close();
  });

  it("fachada diferida: una sola carga y una sola apertura para todos; una espera vencida no condena a las siguientes, que esperan lo que quede de la apertura", async () => {
    vi.stubGlobal("Worker", function FakeWorker() {}); vi.stubGlobal("WebSocket", function FakeWebSocket() {});
    try {
      // Puerto real (apertura compartida y plazo propios) cargado de forma diferida; la apertura termina a los ~150 ms.
      const gate = deferred<void>(); let loads = 0; let binds = 0; const rt = fakeRuntime();
      const lazy = createLazyDirectPort({ enabled: () => true, load: async () => { loads++; return createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; await gate.promise; return fakeSession; } }), readyTimeoutMs: 5000 }); } });
      const background = lazy.ready(); // preconexión (sin plazo)
      expect(await lazy.ready(undefined, { maxWaitMs: 30 })).toBe(false); // vence esta espera, no la apertura
      setTimeout(() => gate.resolve(), 150);
      // Antes (E73) esta segunda espera devolvía false en el acto mientras la misma apertura siguiera pendiente; ahora espera lo que
      // queda de la apertura (dentro de su propio plazo) y la lectura sale bien.
      const t0 = Date.now(); expect(await lazy.ready(undefined, { maxWaitMs: 5000 })).toBe(true); expect(Date.now() - t0).toBeLessThan(2000);
      expect(await background).toBe(true);
      expect(loads).toBe(1); expect(binds).toBe(1); expect(rt.log.filter((x) => x === "init")).toHaveLength(1);
      expect(await lazy.ready(undefined, { maxWaitMs: 30 })).toBe(true); expect(loads).toBe(1);
      const ac = new AbortController(); ac.abort();
      await expect(lazy.ready(ac.signal, { maxWaitMs: 30 })).rejects.toMatchObject({ name: "AbortError" });
      await lazy.close();
    } finally { vi.unstubAllGlobals(); }
  });

  it("fachada diferida: ninguna espera acotada dura más que la apertura en curso (cada rango de un streaming no paga el plazo entero)", async () => {
    vi.stubGlobal("Worker", function FakeWorker() {}); vi.stubGlobal("WebSocket", function FakeWebSocket() {});
    try {
      // Apertura que nunca termina: su propio plazo (300 ms) la da por fallida; las esperas más largas terminan con ella.
      let binds = 0; const rt = fakeRuntime();
      const lazy = createLazyDirectPort({ enabled: () => true, load: async () => createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; return new Promise(() => {}); } }), readyTimeoutMs: 300 }) });
      const t0 = Date.now();
      const waits = [lazy.ready(undefined, { maxWaitMs: 10_000 }), lazy.ready(undefined, { maxWaitMs: 10_000 }), tick(100).then(() => lazy.ready(undefined, { maxWaitMs: 10_000 }))];
      expect(await Promise.all(waits)).toEqual([false, false, false]);
      expect(Date.now() - t0).toBeLessThan(2000); expect(binds).toBe(1);
      await lazy.close();
    } finally { vi.unstubAllGlobals(); }
  });

  it("subida: sesión no lista en el plazo → DIRECT_UNAVAILABLE antes de cualquier efecto (sin ticket, sin envío, sin bytes al Cloud); con la sesión lista, el mismo archivo sube por Direct B", async () => {
    const gate = deferred<boolean>(); const seen: Array<number | undefined> = [];
    const port = fakePort({ ready: async (_s, o) => { seen.push(o?.maxWaitMs); return o?.maxWaitMs == null ? gate.promise : Promise.race([gate.promise, tick(20).then(() => false)]); } });
    const s = server((c) => (c.url.endsWith("/send-ticket") ? { status: 201, body: TICKET(1) } : { status: 200, body: OP() }));
    await expect(mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).rejects.toMatchObject({ status: 503, code: "DIRECT_UNAVAILABLE" });
    expect(seen).toEqual([DIRECT_WAIT.sendMs]); expect(s.calls).toHaveLength(0); expect(port.sent).toHaveLength(0);
    gate.resolve(true); await tick(5);
    expect((await mk(s.fetchImpl, port).uploadPart({ operationId: "top-1", partKey: "m0", blob: blob(), cipher: partCipher })).state).toBe("RECEIPT");
    expect(paths(s.calls)).toEqual(["POST /send-ticket", "PUT /direct-receipt"]); expect(port.sent).toHaveLength(1);
  });

  it("lectura: usa el plazo de lectura; sin sesión lista falla con DIRECT_UNAVAILABLE y no pide bytes al Cloud", async () => {
    const seen: Array<number | undefined> = [];
    const port = fakePort({ ready: async (_s, o) => { seen.push(o?.maxWaitMs); return false; } });
    const s = server((c) => (c.url.includes("/access") ? { status: 201, body: accessBody() } : { status: 500 }));
    const c = createCatalogMediaClient({ fetchImpl: s.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "e", epoch: "1" }), accountId: () => "acc", direct: port });
    await expect(c.downloadFile("f-1")).rejects.toMatchObject({ code: "DIRECT_UNAVAILABLE" });
    expect(seen).toEqual([DIRECT_WAIT.readMs]); expect(s.calls).toHaveLength(1); expect(c.metrics.directReads).toBe(0);
  });

  it("preconexión: al crear los servicios se abre Direct B una vez en segundo plano; teardown antes del plazo la cancela y siempre cierra el puerto", async () => {
    const mkServices = (port: DirectPort, delay: number | null | undefined) => createCatalogServices({ api: {} as never, accountId: "acc", context: { authority_era: "e", authority_epoch: "1" }, fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch, baseUrl: () => "https://cloud.invalid/api", token: () => "t", csrf: () => "c", direct: port, prefixCache: null, prefixSyncDelayMs: null, ...(delay === undefined ? {} : { directPreconnectDelayMs: delay }) });
    let readies = 0; let closed = 0; const args: unknown[] = [];
    const port = (): DirectPort => ({ ...fakePort({ ready: async (_s, o) => { readies++; args.push(o); return true; } }), close: async () => { closed++; } });
    const a = mkServices(port(), 0); await tick(30);
    expect(readies).toBe(1); expect(args[0]).toBeUndefined(); // sin plazo: es la apertura de fondo
    await a.teardown(); expect(closed).toBe(1);
    const b = mkServices(port(), 200); await b.teardown(); await tick(260);
    expect(readies).toBe(1); expect(closed).toBe(2); // cancelada antes de dispararse
    const c = mkServices(port(), undefined); await tick(320); await c.teardown();
    expect(readies).toBe(1); // un doble inyectado no se preconecta salvo que se pida (solo el puerto real lo hace por defecto)
  });
});

// ---------- E77: la renovación de la clave temporal nunca corta una transferencia ----------
import { createCatalogControlApi } from "../../src/features/library/catalog/catalogDirectPort";

describe("E77/E78 Direct B: renovación de clave y transferencias", () => {
  const soon = (seconds: number) => ({ ...(fakeSession as Record<string, unknown>), temp_auth: { ...(fakeSession as { temp_auth: Record<string, unknown> }).temp_auth, expires_at: Math.floor(Date.now() / 1000) + seconds } }) as never;

  it("latido: con un envío pequeño (no reanudable) en curso la renovación se aplaza; sin él y cerca de caducar, se renueva (las transferencias largas la soportan)", async () => {
    let busy = true; const bodies: unknown[] = []; let handshakes = 0;
    vi.stubGlobal("localStorage", { getItem: () => "1", setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal("fetch", (async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); throw new Error("offline"); }) as typeof fetch);
    try {
      // Ola 2: el primer paso de una renovación es comprobar el arriendo (`{sessionId}`; el servidor puede dar un relevo); después, el handshake
      // de la clave nueva. Aquí la comprobación falla en el acto, sin cargar el transporte real.
      const api = createCatalogControlApi({ busy: () => busy, prepareTempAuth: async () => { handshakes++; throw new Error("offline"); } });
      expect(await api.renew(soon(30))).toBeNull(); expect(handshakes + bodies.length).toBe(0); // aplazada: ni un intento
      expect(await api.renew(soon(500))).toBeNull(); // lejos de caducar: nada que renovar
      busy = false;
      await expect(api.renew(soon(30))).rejects.toThrow("offline"); // sin transferencias: intenta renovar (aquí falla)
      expect(bodies).toHaveLength(1); expect(bodies[0]).toMatchObject({ sessionId: "ds-1" }); expect(handshakes).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("E78 lectura reanudable: un bloque que falla (corte o sustitución del cliente por renovación de clave) se repite y la lectura continúa donde iba", async () => {
    let calls = 0; const offsets: number[] = [];
    const rt = fakeRuntime({ catalogRead: async (i) => { calls++; offsets.push(i.offset); if (calls === 1) throw new Error("Client is closed"); return { buffer: served(PART, i), totalBytes: PART.length, ...(i.hash?.final ? { sha256: part.sha256 } : {}) }; } });
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    const out = await port.read(partRef(), { hash: true });
    expect(sameBytes(new Uint8Array(await out.blob.arrayBuffer()), PART)).toBe(true); expect(out.sha256).toBe(part.sha256); expect(offsets).toEqual([0, 0]); // mismo bloque repetido, nada perdido
    // fallo que no se recupera: tras los intentos acotados se informa el error (nunca un resultado parcial)
    const dead = fakeRuntime({ catalogRead: async () => { throw new Error("network down"); } });
    const port2 = createCatalogDirectPort({ enabled: () => true, runtime: () => dead, api: fakeApi() });
    await expect(port2.read(partRef())).rejects.toThrow("network down");
    await port.close(); await port2.close();
  });
});

describe("Direct B al salir de la página", () => {
  const leave = (target: EventTarget, persisted: boolean) => target.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
  // Arriendos del servidor: como mucho ocho vivos por usuario (drawers.USER_LEASES_MAX); el noveno es el 429 del fallo F6.
  function leaseServer() {
    const live = new Set<string>(); let n = 0;
    const api = () => fakeApi({
      reserve: async () => {
        if (live.size >= 8) throw Object.assign(new Error("too many live transfer sessions for this account"), { status: 429, code: "SESSION_LEASE_LIMIT" });
        const id = `ds-${++n}`; live.add(id); return { session_id: id };
      },
      bind: async (bootstrap: { session_id: string }) => ({ ...(fakeSession as object), session_id: bootstrap.session_id }),
      stop: async (sessionId: string) => { live.delete(sessionId); },
    });
    return { live, api };
  }

  it("F6: nueve recargas seguidas de la Gallery abren sesión las nueve veces; cada salida suelta su arriendo y no queda ninguno vivo", async () => {
    const target = new EventTarget(); vi.stubGlobal("window", target);
    try {
      const server = leaseServer();
      for (let reload = 1; reload <= 9; reload++) {
        const port = createCatalogDirectPort({ enabled: () => true, runtime: () => fakeRuntime(), api: server.api() }); // una carga de la página
        expect(await port.ready(), `carga ${reload}`).toBe(true);
        expect(server.live.size).toBe(1);
        leave(target, false); // recarga: la página se va sin close()
        expect(server.live.size).toBe(0);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it("salir con la apertura a medias suelta el arriendo ya reservado, que el servidor pudo vincular; la apertura cortada no lo suelta otra vez", async () => {
    const target = new EventTarget(); vi.stubGlobal("window", target);
    try {
      const stops: string[] = []; let binding!: () => void; const bindStarted = new Promise<void>((resolve) => { binding = resolve; });
      let cut!: (error: Error) => void; const bound = new Promise<never>((_, reject) => { cut = reject; });
      const port = createCatalogDirectPort({ enabled: () => true, runtime: () => fakeRuntime(), api: fakeApi({ bind: () => { binding(); return bound; }, stop: async (id: string) => { stops.push(id); } }) });
      const opening = port.ready(); await bindStarted;
      leave(target, false);
      expect(stops).toEqual(["ds-1"]);
      cut(new Error("page gone")); expect(await opening).toBe(false); expect(stops).toEqual(["ds-1"]);
      // sin sesión ni apertura no hay nada que soltar
      const idle = createCatalogDirectPort({ enabled: () => true, runtime: () => fakeRuntime(), api: fakeApi({ stop: async (id: string) => { stops.push(id); } }) });
      leave(target, false); expect(stops).toEqual(["ds-1"]);
      await idle.close();
    } finally { vi.unstubAllGlobals(); }
  });

  it("al guardarse para «atrás» corta el Worker y suelta el arriendo; al volver abre una sesión nueva", async () => {
    const target = new EventTarget(); vi.stubGlobal("window", target);
    try {
      let aborted = 0; let built = 0; const stops: string[] = [];
      const port = createCatalogDirectPort({ enabled: () => true, runtime: () => { built++; return Object.assign(fakeRuntime(), { abortImmediately: () => { aborted++; } }); }, api: fakeApi({ stop: async (id: string) => { stops.push(id); } }) });
      await port.ready();
      leave(target, true); expect(aborted).toBe(1); expect(stops).toEqual(["ds-1"]);
      leave(target, true); expect(aborted).toBe(1); expect(stops).toEqual(["ds-1"]); // ya sin sesión: nada más
      expect(await port.ready()).toBe(true); expect(built).toBe(2);
      await port.close(); expect(stops).toEqual(["ds-1", "ds-1"]); // el cierre ordenado suelta la sesión nueva
      leave(target, true); expect(aborted).toBe(1); expect(stops).toHaveLength(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("guardada para «atrás» con una subida en curso no corta nada ni suelta el arriendo", async () => {
    const target = new EventTarget(); vi.stubGlobal("window", target);
    try {
      let aborted = 0; let stopped = 0; let finish!: () => void;
      const sent = new Promise<void>((resolve) => { finish = resolve; });
      let started!: () => void; const sending = new Promise<void>((resolve) => { started = resolve; });
      const rt = Object.assign(fakeRuntime({ catalogSend: async (i) => { started(); await sent; return { messageId: 1, documentId: null, size: i.size, senderId: "20", chatId: "-1001" }; } }), { abortImmediately: () => { aborted++; } });
      const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ stop: async () => { stopped++; } }) });
      const upload = port.send(sendRequest()); await sending;
      leave(target, true); expect(aborted).toBe(0); expect(stopped).toBe(0); expect(port.lease()).toEqual({ sessionId: "ds-1", transportId: "Bot20" });
      finish(); expect((await upload).messageId).toBe(1);
      leave(target, true); expect(aborted).toBe(1); expect(stopped).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });
});

// ---------- Recuperación acotada, prioridad y hash en el Worker ----------
describe("Direct B: recuperación acotada, prioridad del audio y hash en el Worker", () => {
  it("lectura: pide como audio solo si se indica; usa el hash del Worker y los bytes sin pasar por Blob; cada intento es una petición nueva; un error permanente no se repite", async () => {
    const inputs: Array<Record<string, unknown>> = []; const ids: string[] = []; let fail = 1;
    const workerDigest = "f".repeat(64);
    const rt = fakeRuntime({ catalogRead: async (i, requestId) => {
      inputs.push(i as never); ids.push(String(requestId));
      if (fail-- > 0) throw new Error("Client is closed");
      return { buffer: served(PART, i), totalBytes: PART.length, ...(i.hash?.final ? { sha256: workerDigest } : {}) };
    } });
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    const out = await port.read(partRef(), { hash: true, priority: "audio" });
    expect(out.sha256).toBe(workerDigest); // el resumen viene del Worker; la página no recorre los bytes
    expect(sameBytes(out.bytes!, PART)).toBe(true);
    expect(inputs.map((i) => i.priority)).toEqual(["audio", "audio"]);
    expect(inputs[1].hash).toEqual(inputs[0].hash); // el reintento continúa la misma sesión de hash
    expect(new Set(ids).size).toBe(2);
    const background = await port.read(partRef(), { offset: 4096, length: 100 });
    expect(inputs.at(-1)!.priority).toBeUndefined(); expect(inputs.at(-1)!.hash).toBeUndefined(); expect(background.sha256).toBeNull();

    let calls = 0;
    const gone = fakeRuntime({ catalogRead: async () => { calls++; throw Object.assign(new Error("gone"), { code: "ROUTE_MISSING" }); } });
    const port2 = createCatalogDirectPort({ enabled: () => true, runtime: () => gone, api: fakeApi() });
    const t0 = Date.now();
    await expect(port2.read(partRef())).rejects.toThrow("gone");
    expect(calls).toBe(1); expect(Date.now() - t0).toBeLessThan(250);
    await port.close(); await port2.close();
  });

  it("un cajón cuyo peer no se resuelve (PEER_NOT_RESOLVED) se repite una sola vez, y entonces el error del Worker llega tal cual", async () => {
    let calls = 0;
    const lost = fakeRuntime({ catalogRead: async () => { calls++; throw Object.assign(new Error("Galer Cloud storage for this file is not reachable right now."), { code: "PEER_NOT_RESOLVED" }); } });
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => lost, api: fakeApi() });
    await expect(port.read(partRef())).rejects.toMatchObject({ code: "PEER_NOT_RESOLVED", message: "Galer Cloud storage for this file is not reachable right now." });
    expect(calls).toBe(2);
    // Cualquier otro fallo pasajero conserva sus intentos.
    let other = 0;
    const flaky = fakeRuntime({ catalogRead: async () => { other++; throw new Error("Client is closed"); } });
    const port2 = createCatalogDirectPort({ enabled: () => true, runtime: () => flaky, api: fakeApi() });
    await expect(port2.read(partRef())).rejects.toThrow("Client is closed");
    expect(other).toBe(DIRECT_DEFAULTS.readChunkAttempts);
    await port.close(); await port2.close();
  });

  it("si el Worker no da resumen (se reinició o el rango no encaja), no hay hash: el llamador lo calcula sobre los bytes", async () => {
    const rt = fakeRuntime({ catalogRead: async (i) => ({ buffer: served(PART, i), totalBytes: PART.length }) });
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi() });
    const out = await port.read(partRef(), { hash: true });
    expect(out.sha256).toBeNull(); expect(sameBytes(out.bytes!, PART)).toBe(true);
    await port.close();
  });

  it("apertura fallida: espera creciente sin tormenta de reintentos; una espera acotada que cubre la pausa la aguarda y abre", async () => {
    let binds = 0; let failing = true; const rt = fakeRuntime();
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; if (failing) throw new Error("bind failed"); return fakeSession; } }), retryAfterFailureMs: 200 });
    expect(await port.ready()).toBe(false); expect(binds).toBe(1);
    expect(await port.ready()).toBe(false); // en pausa: ni espera ni otra apertura
    const t0 = Date.now();
    expect(await port.ready(undefined, { maxWaitMs: 50 })).toBe(false); expect(Date.now() - t0).toBeLessThan(150); expect(binds).toBe(1);
    failing = false;
    const t1 = Date.now();
    expect(await port.ready(undefined, { maxWaitMs: 2000 })).toBe(true);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(100); expect(Date.now() - t1).toBeLessThan(1500); expect(binds).toBe(2);
    await port.close();
  });

  it("reopen: la sesión de un arriendo que ya no vale se deja sin avisar al servidor y se abre otra; otro arriendo o un envío en curso no la tocan", async () => {
    let n = 0; const stops: string[] = []; let release!: () => void; let entered = false;
    const gate = new Promise<void>((r) => { release = r; });
    const rt = fakeRuntime({ catalogSend: async (i) => { entered = true; await gate; return { messageId: 1, documentId: null, size: i.size, senderId: "20", chatId: "-1001" }; } });
    const sessions = ["ds-1", "ds-2", "ds-3"].map((id) => ({ ...(fakeSession as Record<string, unknown>), session_id: id }) as never);
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => sessions[n++], stop: async (id: string) => { stops.push(id); } }), readyTimeoutMs: 2000 });
    expect(await port.ready()).toBe(true);
    expect(await port.reopen!("ds-other")).toBe(true);
    expect(port.lease()?.sessionId).toBe("ds-1");
    expect(await port.reopen!("ds-1")).toBe(true);
    expect([port.lease()?.sessionId, n, stops]).toEqual(["ds-2", 2, []]);
    const sending = port.send(sendRequest());
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(await port.reopen!("ds-2")).toBe(true);
    expect([port.lease()?.sessionId, n]).toEqual(["ds-2", 2]);
    release();
    expect((await sending).messageId).toBe(1);
    await port.close();
  });

  it("si el controlador suelta la sesión (renovación de clave fallida), el puerto no sigue con la copia vieja: la siguiente espera abre otra", async () => {
    let binds = 0; let renewals = 0;
    const rt = Object.assign(fakeRuntime(), { replaceCredentials: async () => { throw new Error("AUTH_KEY_UNREGISTERED"); } });
    const short = { ...(fakeSession as Record<string, unknown>), heartbeat_interval_ms: 1000 } as never;
    const port = createCatalogDirectPort({ enabled: () => true, runtime: () => rt, api: fakeApi({ bind: async () => { binds++; return short; }, renew: async () => { renewals++; return renewals === 1 ? short : null; } }) });
    expect(await port.ready()).toBe(true); expect(binds).toBe(1);
    await vi.waitFor(() => expect(rt.log).toContain("shutdown"), { timeout: 3000 });
    expect(await port.ready(undefined, { maxWaitMs: 2000 })).toBe(true);
    expect(binds).toBe(2);
    await port.close();
  });
});
