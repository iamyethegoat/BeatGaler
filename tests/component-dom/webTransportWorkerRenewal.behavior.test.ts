import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { P, plainBytes, sameBytes, sealedPart, type SealedPart } from "../helpers/bge1Fixture";
import { awaitResponse, boundSession, dispatch, DRAWER_CHAT, fake, loadWorker, long, request, responseOf, transferOf, unloadWorker, vaultMessages } from "../helpers/fakeMtcute";

// Worker real con un cliente MTProto simulado POR INSTANCIA: comprueba la renovación sin cortes de la clave temporal (una lectura en curso
// sobrevive al relevo), el relevo a otro bot (handover), el handshake de la clave dentro del Worker, los carriles reservados al audio y el
// SHA-256 (de los bytes cifrados) calculado en el Worker. Cada mensaje guarda la misma parte cifrada: 16 trozos BGE1, 1 MiB cifrado.
vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);
const tempAuth = vi.hoisted(() => ({ prepareWebTempAuth: vi.fn() }));
vi.mock("../../src/features/cloud/webTempAuth", () => ({ prepareWebTempAuth: tempAuth.prepareWebTempAuth }));

const PLAIN_BYTES = 16 * P;
const FILE_BYTES = 1_048_576; // cifrado
const HALF = 8 * P; // media parte en claro = 512 KiB cifrados
let part: SealedPart;

// Descargas de cada cliente. Con `hold`, cada una espera a que la prueba la suelte (release) o la haga fallar (fail).
type Call = { client: any; messageId: number; offset: number; end: number; settled: boolean; release(): void; fail(error: Error): void };
const calls: Call[] = [];
const state = { hold: false };
const open = () => calls.filter(call => !call.settled);
fake.setup = client => {
  client.getMessages = vi.fn(async (_chat: unknown, ids: number[]) => vaultMessages(ids, FILE_BYTES));
  client.downloadAsIterable = (media: any, options: any) => (async function* () {
    let release!: () => void;
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    gate.catch(() => {});
    const call: Call = {
      client,
      messageId: Number(media?.messageId),
      offset: Number(options.offset),
      end: Number(options.fileSize),
      settled: false,
      release() { if (!call.settled) { call.settled = true; release(); } },
      fail(error) { if (!call.settled) { call.settled = true; fail(error); } },
    };
    calls.push(call);
    options.abortSignal?.addEventListener("abort", () => call.fail(new DOMException("aborted", "AbortError")), { once: true });
    if (!state.hold) call.release();
    await gate;
    yield part.sealed.slice(call.offset, call.end);
  })();
};

let serial = 0;
const session = (sessionLow: number, overrides: Record<string, unknown> = {}) => boundSession({ temp_session_id: long(sessionLow, 789), ...overrides });
/** Arriendo nuevo con otro bot (el que la renovación devuelve con `handover`). */
const handoverLease = { session_id: "ds-00000000-0000-4000-8000-000000000002", transport_id: "tb-5151", expected_bot_id: "5151", transport_user_id: "5151" };

/** verify_identity + verify del cliente que se abre (o del nuevo, en una renovación). */
async function verify(tag: string): Promise<void> {
  expect(await request({ requestId: `me-${tag}`, op: "verify_identity" })).toMatchObject({ ok: true });
  expect(await request({ requestId: `peer-${tag}`, op: "verify" })).toMatchObject({ ok: true });
}

async function openFresh(): Promise<any> {
  const id = ++serial;
  expect(await request({ requestId: `init-${id}`, op: "initialize", session: session(1000 + id) })).toMatchObject({ ok: true });
  await verify(`${id}`);
  return fake.lastClient();
}

/** initialize de una renovación: el cliente nuevo queda preparado al lado del vigente, sin verificar. Devuelve la etiqueta para `verify`. */
async function renew(sessionBase: number, handover = false): Promise<string> {
  const id = ++serial;
  const next = handover ? session(sessionBase + id, handoverLease) : session(sessionBase + id);
  expect(await request({ requestId: `renew-${id}`, op: "initialize", renewal: true, ...(handover ? { handover: true } : {}), session: next }))
    .toMatchObject({ ok: true });
  // El cliente del bot nuevo se identifica como ese bot.
  if (handover) fake.lastClient().getMe.mockResolvedValue({ id: 5151, isBot: true });
  return `renew-${id}`;
}

/** Clave temporal preparada (lo que devolvería el handshake real). */
function prepared() {
  return {
    dcId: 2,
    metadata: { msgId: long(1), nonce: long(2), tempAuthKeyId: long(3), tempSessionId: long(4), expiresAt: 5000 },
    bind: vi.fn(async () => ({ authKey: new Uint8Array(256).fill(5), primaryDcs: { main: { id: 2 } }, sessionState: boundSession().temp_session_state })),
    destroy: vi.fn(async () => undefined),
  };
}

/** Lectura de la parte guardada en `messageId` (documento N = mensaje N). */
function readInput(input: Record<string, unknown>): Record<string, unknown> {
  const messageId = Number(input.messageId ?? 50);
  return { chatId: DRAWER_CHAT, messageId, documentId: String(messageId), cipherSize: FILE_BYTES, offset: 0, length: HALF, cipher: part.cipher, ...input };
}

function read(requestId: string, input: Record<string, unknown>): void {
  dispatch({ requestId, op: "catalog_read", input: readInput(input) });
}

beforeAll(async () => {
  part = await sealedPart(plainBytes(PLAIN_BYTES));
  await loadWorker();
});

beforeEach(() => {
  calls.length = 0;
  state.hold = false;
  tempAuth.prepareWebTempAuth.mockReset();
});

afterAll(unloadWorker);

describe("Worker: renovación de la clave temporal sin cortes", () => {
  it("una lectura en curso en el cliente vigente termina bien tras la renovación: el relevo no la corta", async () => {
    const previous = await openFresh();
    state.hold = true;
    read("read-survives", { messageId: 51 });
    await vi.waitFor(() => expect(open().filter(call => call.client === previous)).toHaveLength(1));

    await verify(await renew(2000));
    const next = fake.lastClient();
    expect(next).not.toBe(previous);
    expect(next.storage).toBe(previous.storage); // mismo bot: conserva los peers aprendidos
    expect(previous.destroy).not.toHaveBeenCalled(); // se retira con un margen, no en el relevo

    open()[0].release();
    const done = await awaitResponse("read-survives");
    expect(done).toMatchObject({ ok: true, result: { totalBytes: PLAIN_BYTES } });
    expect(sameBytes(new Uint8Array(done.result.buffer), part.plain.subarray(0, HALF))).toBe(true);

    // Las lecturas nuevas ya van por el cliente nuevo.
    state.hold = false;
    expect(await request({ requestId: "read-after", op: "catalog_read", input: readInput({ messageId: 51, offset: HALF, length: HALF }) }))
      .toMatchObject({ ok: true });
    expect(calls.at(-1)!.client).toBe(next);
  });

  it("si el cliente vigente muere al vincular la clave nueva, la lectura sigue en el cliente nuevo desde donde iba y el hash es el del objeto cifrado entero", async () => {
    const previous = await openFresh();
    expect(await request({ requestId: "hash-1", op: "catalog_read", input: readInput({ messageId: 52, hash: { session: "h-renew", final: false } }) }))
      .toMatchObject({ ok: true });

    // Orden real de una renovación: handshake en el Worker → vínculo → initialize(renewal) → verificación del cliente nuevo.
    tempAuth.prepareWebTempAuth.mockResolvedValue(prepared());
    expect(await request({ requestId: "prep-renew", op: "temp_auth_prepare", dcId: 2 })).toMatchObject({ ok: true });

    state.hold = true;
    read("hash-2", { messageId: 52, offset: HALF, hash: { session: "h-renew", final: true } });
    await vi.waitFor(() => expect(open().filter(call => call.client === previous)).toHaveLength(1));
    expect(await request({ requestId: "bind-renew", op: "temp_auth_bind", handle: "prep-renew", binding: { perm_auth_key_id: long(9), encrypted_message: "AA==" } }))
      .toMatchObject({ ok: true });

    // El vínculo nuevo invalida la clave anterior: la descarga en curso falla en el cliente vigente.
    open()[0].fail(new Error("AUTH_KEY_UNREGISTERED"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(responseOf("hash-2")).toBeUndefined(); // espera al relevo en vez de fallar

    const tag = await renew(3000);
    state.hold = false;
    await verify(tag);
    const next = fake.lastClient();

    const done = await awaitResponse("hash-2");
    expect(done).toMatchObject({ ok: true, result: { sha256: part.sha256 } });
    expect(sameBytes(new Uint8Array(done.result.buffer), part.plain.subarray(HALF))).toBe(true);
    const retried = calls.filter(call => call.client === next && call.messageId === 52);
    expect(retried.map(call => call.offset)).toEqual([524_288]);
  });

  it("una renovación cuyo cliente nuevo no se verifica deja servir al vigente y no deja esperas colgadas", async () => {
    const previous = await openFresh();
    const tag = await renew(4000);
    fake.lastClient().getMe.mockResolvedValueOnce({ id: 999, isBot: true });
    expect(await request({ requestId: `me-${tag}`, op: "verify_identity" })).toMatchObject({ ok: false, code: "SESSION_INVALID" });

    const started = Date.now();
    expect(await request({ requestId: "read-on-previous", op: "catalog_read", input: readInput({ messageId: 53, length: P }) }))
      .toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls.at(-1)!.client).toBe(previous);
  });
});

describe("Worker: relevo a otro bot (handover)", () => {
  it("el bot nuevo se conecta con memoria propia y releva al vigente; la lectura en curso termina en el viejo y las nuevas van por el nuevo", async () => {
    const previous = await openFresh();
    state.hold = true;
    read("handover-survives", { messageId: 70 });
    await vi.waitFor(() => expect(open().filter(call => call.client === previous)).toHaveLength(1));

    await verify(await renew(5000, true));
    const next = fake.lastClient();
    expect(next.storage).not.toBe(previous.storage); // memoria de peers nueva para el bot nuevo
    expect(next.importSession.mock.calls[0][0]).toMatchObject({ self: expect.objectContaining({ userId: 5151 }) });
    expect(previous.destroy).not.toHaveBeenCalled(); // el viejo sigue sirviendo durante el margen

    open()[0].release();
    const done = await awaitResponse("handover-survives");
    expect(done).toMatchObject({ ok: true });
    expect(sameBytes(new Uint8Array(done.result.buffer), part.plain.subarray(0, HALF))).toBe(true);

    // Las lecturas nuevas resuelven el medio en el bot nuevo (las referencias de archivo son por bot).
    state.hold = false;
    expect(await request({ requestId: "handover-after", op: "catalog_read", input: readInput({ messageId: 70, offset: HALF, length: HALF }) }))
      .toMatchObject({ ok: true });
    expect(calls.at(-1)!.client).toBe(next);
    expect(next.getMessages).toHaveBeenCalledWith(-1001234567890, [70]);
  });

  it("una lectura que falla en el bot viejo espera al relevo y sigue en el nuevo desde donde iba, con el medio resuelto otra vez", async () => {
    const previous = await openFresh();
    state.hold = true;
    read("handover-fails", { messageId: 71, offset: 0, length: PLAIN_BYTES });
    await vi.waitFor(() => expect(open().filter(call => call.client === previous)).toHaveLength(2)); // dos sub-lecturas en paralelo
    open()[0].release();
    // El relevo está en marcha (cliente del bot nuevo preparado) cuando la sub-lectura que queda falla en el viejo: espera al relevo.
    const tag = await renew(6000, true);
    open()[0].fail(new Error("CONNECTION_LOST"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(responseOf("handover-fails")).toBeUndefined();
    state.hold = false;
    await verify(tag);
    const next = fake.lastClient();
    const done = await awaitResponse("handover-fails");
    expect(done).toMatchObject({ ok: true });
    expect(sameBytes(new Uint8Array(done.result.buffer), part.plain)).toBe(true);
    expect(next.getMessages).toHaveBeenCalledWith(-1001234567890, [71]);
    expect(calls.filter(call => call.client === next).map(call => call.offset)).toEqual([524_288]);
  });

  it("tras el relevo, un ticket del bot viejo falla sin efecto (SESSION_BOT_MISMATCH)", async () => {
    await openFresh();
    await verify(await renew(7000, true));
    const blob = new Blob(["beat"]);
    const sealed = await sealedPart(new Uint8Array([98, 101, 97, 116]));
    const input = {
      chatId: DRAWER_CHAT, transportId: "tb-4242", file: blob, filename: "b.mp3", mime: "audio/mpeg", caption: "catalog:v1 op=op1 part=master",
      randomId: "1", size: sealed.cipherSize, cipher: { ...sealed.cipher, declaredSha256: sealed.sha256 },
    };
    expect(await request({ requestId: "old-ticket", op: "catalog_send", input }))
      .toMatchObject({ ok: false, failure: { kind: "UPLOAD_FAILED", code: "SESSION_BOT_MISMATCH" } });
  });

  it("sin sesión verificada, un initialize con handover abre una sesión nueva (no hay relevo que hacer)", async () => {
    await request({ requestId: "handover-shutdown", op: "shutdown" });
    const before = fake.clients.length;
    expect(await request({ requestId: "handover-cold", op: "initialize", renewal: true, handover: true, session: session(8000, handoverLease) }))
      .toMatchObject({ ok: true });
    expect(fake.clients).toHaveLength(before + 1);
    fake.lastClient().getMe.mockResolvedValue({ id: 5151, isBot: true });
    await verify("handover-cold");
    expect(await request({ requestId: "handover-cold-read", op: "catalog_read", input: readInput({ messageId: 72, length: P }) })).toMatchObject({ ok: true });
  });
});

describe("Worker: handshake de la clave temporal fuera del hilo de la página", () => {
  it("prepara, vincula y libera la clave en el Worker; la clave vinculada vuelve transferida, sin copia", async () => {
    const auth = prepared();
    tempAuth.prepareWebTempAuth.mockResolvedValue(auth);

    const prep = await request({ requestId: "prep-1", op: "temp_auth_prepare", dcId: 2 });
    expect(tempAuth.prepareWebTempAuth).toHaveBeenCalledExactlyOnceWith(2);
    expect(prep).toMatchObject({ ok: true, result: { handle: "prep-1", dcId: 2, metadata: auth.metadata } });

    const binding = { perm_auth_key_id: long(9), encrypted_message: "AA==" };
    const bound = await request({ requestId: "bind-1", op: "temp_auth_bind", handle: "prep-1", binding });
    expect(auth.bind).toHaveBeenCalledExactlyOnceWith(binding);
    expect(bound.result.authKey).toEqual(new Uint8Array(256).fill(5));
    expect(transferOf(bound)).toEqual([bound.result.authKey.buffer]);

    await request({ requestId: "release-1", op: "temp_auth_release", handle: "prep-1" });
    expect(auth.destroy).toHaveBeenCalledOnce();
    expect(await request({ requestId: "bind-again", op: "temp_auth_bind", handle: "prep-1", binding }))
      .toMatchObject({ ok: false, code: "SESSION_INVALID" });
  });

  it("rechaza un DC fuera de rango sin abrir nada y destruye la clave liberada a mitad del handshake", async () => {
    expect(await request({ requestId: "prep-bad", op: "temp_auth_prepare", dcId: 9 })).toMatchObject({ ok: false, code: "SESSION_INVALID" });
    expect(tempAuth.prepareWebTempAuth).not.toHaveBeenCalled();

    const auth = prepared();
    let finish!: () => void;
    tempAuth.prepareWebTempAuth.mockReturnValue(new Promise(resolve => { finish = () => resolve(auth); }));
    dispatch({ requestId: "prep-slow", op: "temp_auth_prepare", dcId: 2 });
    await request({ requestId: "release-slow", op: "temp_auth_release", handle: "prep-slow" });
    finish();
    await vi.waitFor(() => expect(responseOf("prep-slow")).toMatchObject({ ok: false, code: "CANCELLED" }));
    expect(auth.destroy).toHaveBeenCalledOnce();
  });
});

describe("Worker: carriles de datos y prioridad del audio", () => {
  it("las lecturas de fondo nunca ocupan los carriles reservados: el audio empieza aunque haya fondo en cola", async () => {
    await openFresh();
    state.hold = true;
    for (let index = 0; index < 8; index += 1) read(`bg-${index}`, { messageId: 100 + index, length: P });
    await vi.waitFor(() => expect(open()).toHaveLength(5)); // 7 carriles − 2 reservados al audio
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(open()).toHaveLength(5);

    read("audio-1", { messageId: 200, length: P, priority: "audio" });
    read("audio-2", { messageId: 201, length: P, priority: "audio" });
    await vi.waitFor(() => expect(open().map(call => call.messageId)).toEqual(expect.arrayContaining([200, 201])));
    expect(open()).toHaveLength(7);

    // Al liberarse un carril, el audio que espera pasa antes que el fondo que llegó antes.
    read("audio-3", { messageId: 202, length: P, priority: "audio" });
    await new Promise(resolve => setTimeout(resolve, 20));
    open().find(call => call.messageId === 100)!.release();
    await vi.waitFor(() => expect(open().map(call => call.messageId)).toContain(202));
    expect(open().map(call => call.messageId)).not.toContain(105);

    state.hold = false;
    for (;;) {
      const pending = open();
      if (pending.length === 0 && ["bg-5", "bg-6", "bg-7"].every(id => responseOf(id))) break;
      for (const call of pending) call.release();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    for (const id of ["bg-0", "bg-1", "bg-2", "bg-3", "bg-4", "bg-5", "bg-6", "bg-7", "audio-1", "audio-2", "audio-3"]) {
      expect(responseOf(id)).toMatchObject({ ok: true });
    }
  });
});

describe("Worker: SHA-256 de las lecturas del catálogo (bytes cifrados)", () => {
  it("encadena el hash entre rangos, transfiere el búfer y no da hash si un rango no continúa donde acabó el anterior", async () => {
    await openFresh();
    const first = await request({ requestId: "h-1", op: "catalog_read", input: readInput({ messageId: 60, hash: { session: "s1", final: false } }) });
    expect(first.result.sha256).toBeUndefined();
    expect(transferOf(first)).toEqual([first.result.buffer]);
    const last = await request({ requestId: "h-2", op: "catalog_read", input: readInput({ messageId: 60, offset: HALF, hash: { session: "s1", final: true } }) });
    expect(last.result.sha256).toBe(part.sha256);

    // Hueco (no empieza donde terminó el anterior): sin digest; quien llama no da el objeto por íntegro.
    await request({ requestId: "g-1", op: "catalog_read", input: readInput({ messageId: 61, length: P, hash: { session: "s2", final: false } }) });
    const gap = await request({ requestId: "g-2", op: "catalog_read", input: readInput({ messageId: 61, offset: 2 * P, length: P, hash: { session: "s2", final: true } }) });
    expect(gap).toMatchObject({ ok: true });
    expect(gap.result.sha256).toBeUndefined();
  });

  it("una lectura de la parte entera (offset 0 y final) da el SHA-256 de todo el objeto sin dejar sesión encadenada", async () => {
    await openFresh();
    const whole = await request({ requestId: "one-1", op: "catalog_read", input: readInput({ messageId: 62, length: PLAIN_BYTES, hash: { session: "s3", final: true } }) });
    expect(whole.result.sha256).toBe(part.sha256);
    // Nada queda encadenado a esa sesión: un trozo posterior no tiene de dónde continuar y no da resumen.
    const after = await request({ requestId: "one-2", op: "catalog_read", input: readInput({ messageId: 62, offset: HALF, hash: { session: "s3", final: true } }) });
    expect(after).toMatchObject({ ok: true });
    expect(after.result.sha256).toBeUndefined();
  });

  it("una llamada final que no llega al final de la parte no da resumen", async () => {
    await openFresh();
    const partial = await request({ requestId: "p-1", op: "catalog_read", input: readInput({ messageId: 63, hash: { session: "s4", final: true } }) });
    expect(partial).toMatchObject({ ok: true });
    expect(partial.result.sha256).toBeUndefined();
  });
});
