import { afterEach, expect, it, vi } from "vitest";
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";
import { createImportSession } from "../../src/features/library/catalog/catalogImportSession";
import { createCatalogMutations, type OperationRef } from "../../src/features/library/catalog/catalogMutations";
import { createCatalogTransfer } from "../../src/features/library/catalog/catalogTransfer";
import { createCatalogFakeCommands } from "../helpers/catalogFakeCommands";
import { createFakeImportPort, reviewBeat } from "../helpers/catalogImportHarness";
import { errorNotice, infoNotice, successNotice } from "../../src/lib/notice";

afterEach(() => { vi.useRealTimers(); });

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

function setup(result: "committed" | "uncertain" | "blocked" | "timeout" | "rejected" | "failed" = "committed", failureCode = "BOOM") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const server = createCatalogFakeCommands({ transferVerifyAfterPolls: result === "timeout" || result === "blocked" ? 99 : undefined });
  if (result === "uncertain") server.directState.faults.push("uncertain");
  if (result === "rejected") server.setFailure({ route: /\/operations$/, status: 503, code: "OFFLINE" });
  if (result === "blocked") server.setFailure({ route: /\/commit$/, status: 409, code: "VERSION_CONFLICT" });
  if (result === "failed") server.setFailure({ route: /\/commit$/, status: 500, code: failureCode });
  const sendGate = gate();
  const sendEntered = gate();
  const requests: string[] = [];
  const common = {
    fetchImpl: (async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return server.fetchImpl(input, init);
    }) as typeof fetch,
    baseUrl: () => "https://cloud.invalid/api", token: () => "fake", csrf: () => "fake",
    headers: () => ({ era: "era-fake", epoch: "1" }),
  };
  let refs: OperationRef[] = [];
  const persistedAtSend: OperationRef[][] = [];
  const mutations = createCatalogMutations({
    commands: createCatalogCommandsApi(common),
    transfer: createCatalogTransfer({
      ...common, sleep: async () => {}, pollIntervalMs: 1, maxPollMs: result === "timeout" ? 0 : undefined,
      direct: {
        ...server.directPort,
        async send(input, options) {
          persistedAtSend.push([...refs]);
          sendEntered.release();
          await sendGate.wait;
          return server.directPort.send(input, options);
        },
      },
    }),
    accountId: () => "fake",
    refStore: { load: () => refs, save: (_account, next) => { refs = next; } },
    prepareFiles: async (files) => files,
  });
  const importer = createFakeImportPort();
  const setBusy = vi.fn();
  const refreshLibrary = vi.fn();
  const importBeat = vi.fn(mutations.importBeat);
  const onImported = vi.fn();
  const onBeatLimit = vi.fn();
  const session = createImportSession({
    mutations: { ...mutations, importBeat }, importer: importer.port, landsProbe: () => true,
    clock: { setTimeout }, setBusy, refreshLibrary, onImported, onBeatLimit, alert: async () => {},
  });
  const trace: unknown[] = [];
  session.subscribe(() => {
    const { review, uploads, pendingCards, notice, batchOpen } = session.getSnapshot();
    trace.push([review?.beat.name ?? null, uploads.map((upload) => upload.percent), pendingCards.map((card) => card.realId ?? card.id), notice, batchOpen]);
  });
  const beat = reviewBeat("Beat", { image_base64: "data:image/png;base64,AA==" });
  importer.retain(beat.id, new File([new Uint8Array(16)], "beat.mp3", { type: "audio/mpeg" }));
  session.open([beat]);
  return {
    beat, importer, importBeat, session, trace, setBusy, refreshLibrary, onImported, onBeatLimit, server, persistedAtSend, requests, sendEntered,
    async settle(attempt = 0) {
      sendGate.release();
      const outcome = await importBeat.mock.results[attempt].value;
      // Deja correr la continuación que publica el resultado de la subida.
      await Promise.resolve();
      await Promise.resolve();
      return outcome;
    },
  };
}

it("publica revisión, tarjeta provisional y real, y confirma el traspaso una sola vez", async () => {
  const h = setup();
  const progress = vi.fn();
  const saving = h.session.save(h.beat, progress);
  await h.sendEntered.wait;
  await saving;
  expect(progress.mock.calls.slice(0, 2).map(([p]) => [p.stage, p.uploadedBytes])).toEqual([["preparing", 0], ["master", 0]]);
  const outcome = await h.settle();
  expect(outcome.status).toBe("committed");
  const realId = outcome.beatId;
  expect(h.persistedAtSend).toEqual([
    [expect.objectContaining({ operationId: outcome.operationId, beatId: realId, kind: "IMPORT", nameKey: "beat" })],
    [expect.objectContaining({ operationId: outcome.operationId, beatId: realId, kind: "IMPORT", nameKey: "beat" })],
  ]);
  expect(h.requests).toContain(`POST /api/catalog/v1/operations/${outcome.operationId}/commit`);
  expect(h.server.beats.get(realId)?.name).toBe("Beat");
  expect(h.session.getSeededArtwork(realId)).toBe(h.beat.image_base64);
  h.session.noteResident(new Set([realId]));
  h.session.noteResident(new Set([realId]));
  expect(h.trace).toEqual([
    ["Beat", [], [], null, true],
    [null, [0], [h.beat.id], null, true],
    ...[23, 47, 70, 94, 100].map((percent) => [null, [percent], [h.beat.id], null, true]),
    [null, [], [realId], successNotice("\"Beat\" imported."), false],
    [null, [], [], successNotice("\"Beat\" imported."), false],
  ]);
  expect(h.setBusy.mock.calls).toEqual([[h.beat.id, true], [realId, true], [realId, false, true], [h.beat.id, false]]);
  vi.advanceTimersByTime(3999);
  expect(h.session.getSeededArtwork(realId)).toBe(h.beat.image_base64);
  vi.advanceTimersByTime(1001);
  expect(h.session.getSeededArtwork(realId)).toBeUndefined();
  expect(h.setBusy.mock.calls.filter(([, , completed]) => completed)).toEqual([[realId, false, true]]);
  expect(h.refreshLibrary).toHaveBeenCalledTimes(1);
  expect(h.onImported).toHaveBeenCalledTimes(1);
  expect(h.importer.released).toEqual([h.beat.id]);
});

it.each(["uncertain", "blocked", "timeout"] as const)("publica el resultado %s, libera el archivo y no reenvía", async (status) => {
  const h = setup(status);
  await h.session.save(h.beat);
  expect(h.session.getSnapshot().pendingCards.map((card) => card.id)).toEqual([h.beat.id]);
  const outcome = await h.settle();
  expect(outcome.status).toBe(status);
  const notice = status === "uncertain"
    ? { tone: "error", text: expect.stringMatching(/could not be confirmed.*Nothing is resent/) }
    : { tone: "info", text: expect.stringMatching(/still being confirmed.*Nothing is resent/) };
  expect(h.trace[0]).toEqual(["Beat", [], [], null, true]);
  expect(h.trace[1]).toEqual([null, [0], [h.beat.id], null, true]);
  expect(h.trace.at(-1)).toEqual([null, [], [], notice, false]);
  expect(h.importer.released).toEqual([h.beat.id]);
  expect(h.refreshLibrary).toHaveBeenCalledTimes(1);
  // Una subida sin confirmar no cuenta como beat guardado.
  expect(h.onImported).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(6000);
  expect(h.importBeat).toHaveBeenCalledTimes(1);
  expect(h.requests.filter((request) => request === "POST /api/catalog/v1/operations")).toHaveLength(1);
});

it("mantiene la revisión abierta si el rechazo llega tras preparar y antes del primer progreso de subida", async () => {
  const h = setup("rejected");
  const progress = vi.fn();
  await expect(h.session.save(h.beat, progress)).rejects.toThrow("fake OFFLINE");
  expect(progress.mock.calls.map(([p]) => p.stage)).toEqual(["preparing"]);
  expect(h.trace).toEqual([["Beat", [], [], null, true]]);
  expect(h.importer.released).toEqual([]);
  expect(h.persistedAtSend).toEqual([]);
  expect(h.refreshLibrary).not.toHaveBeenCalled();
});

it("con el plan lleno avisa, conserva la revisión con su archivo y guarda el beat cuando vuelve a haber sitio", async () => {
  const h = setup();
  h.server.setFailure({ route: /\/operations$/, status: 409, code: "QUOTA_EXCEEDED" });
  const edited = { ...h.beat, name: "Editado" };
  await expect(h.session.save(edited)).rejects.toThrow("You've reached your plan's beat limit");
  expect(h.onBeatLimit).toHaveBeenCalledTimes(1);
  expect(h.session.getSnapshot().review?.beat.id).toBe(h.beat.id);
  expect(h.importer.released).toEqual([]);
  expect(h.onImported).not.toHaveBeenCalled();

  h.server.setFailure(null);
  h.session.retryBlocked();
  await h.sendEntered.wait;
  const outcome = await h.settle(1);
  expect(outcome.status).toBe("committed");
  expect(h.server.beats.get(outcome.beatId)?.name).toBe("Editado");
  expect(h.session.getSnapshot().review).toBeNull();
  expect(h.importer.released).toEqual([h.beat.id]);
  expect(h.onImported).toHaveBeenCalledTimes(1);
  expect(h.onBeatLimit).toHaveBeenCalledTimes(1);
});

it("no reintenta nada si la revisión rechazada por el límite ya se cerró, ni si el plan no estaba lleno", async () => {
  const h = setup();
  h.session.retryBlocked();
  expect(h.importBeat).not.toHaveBeenCalled();
  h.server.setFailure({ route: /\/operations$/, status: 409, code: "QUOTA_EXCEEDED" });
  await expect(h.session.save(h.beat)).rejects.toThrow("beat limit");
  h.session.cancelReview();
  h.server.setFailure(null);
  h.session.retryBlocked();
  expect(h.importBeat).toHaveBeenCalledTimes(1);
  expect(h.importer.released).toEqual([h.beat.id]);
});

it("reabre la revisión con lo editado al fallar en segundo plano", async () => {
  const h = setup("failed");
  const updated = { ...h.beat, name: "Editado", bpm: "125", tags: ["drums"] };
  await h.session.save(updated);
  expect(h.trace[1]).toEqual([null, [0], [h.beat.id], null, true]);
  await expect(h.settle()).rejects.toThrow("fake BOOM");
  expect(h.session.getSnapshot().review?.beat).toEqual(updated);
  expect(h.trace.at(-1)).toEqual(["Editado", [], [], errorNotice("Couldn't import \"Editado\": fake BOOM. Your changes are still in the review."), true]);
  expect(h.importer.released).toEqual([]);
  expect(h.refreshLibrary).not.toHaveBeenCalled();
});

it.each(["varios intentos", "varios intentos.", "varios intentos. \t"])("conserva el final del mensaje de fallo %j y deja un solo punto", async (reason) => {
  const h = setup("failed", reason);
  await h.session.save(h.beat);
  await expect(h.settle()).rejects.toThrow("fake varios intentos");
  expect(h.session.getSnapshot().notice).toEqual(errorNotice("Couldn't import \"Beat\": fake varios intentos. Your changes are still in the review."));
});

it("al arrancar, una subida que no llegó a enviar nada se ofrece para descartar; el servidor lo vuelve a comprobar al pulsar", async () => {
  const server = createCatalogFakeCommands();
  const common = { fetchImpl: server.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "fake", csrf: () => "fake", headers: () => ({ era: "era-fake", epoch: "1" }) };
  const transfer = createCatalogTransfer({ ...common, direct: server.directPort, sleep: async () => {}, pollIntervalMs: 1 });
  let refs: OperationRef[] = [];
  const mutations = createCatalogMutations({ commands: createCatalogCommandsApi(common), transfer, accountId: () => "fake", refStore: { load: () => refs, save: (_account, next) => { refs = next; } } });
  const left = async (name: string) => {
    const op = await transfer.createOperation({ kind: "IMPORT", parts: [{ partKey: "MASTER:0", slotKey: "MASTER", role: "MASTER", partIndex: 0, size: 10, sha256: null }], metadata: { name } }, { idempotencyKey: name });
    mutations.rememberOperation({ operationId: op.operationId, kind: "IMPORT", beatId: op.beatId, label: name, nameKey: name.toLowerCase() });
    return op.operationId;
  };
  const a = await left("A"); const b = await left("B"); const c = await left("C");
  // C ya tiene un envío sin informe: pudo llegar, así que no se ofrece descartarla.
  const ticket = (id: string) => server.fetchImpl(`https://cloud.invalid/api/catalog/v1/operations/${id}/parts/MASTER:0/send-ticket`, { method: "POST", headers: { "X-Catalog-Era": "era-fake", "X-Catalog-Epoch": "1" }, body: "{}" });
  await ticket(c);
  const session = createImportSession({
    mutations, importer: createFakeImportPort().port, landsProbe: () => true, clock: { setTimeout },
    setBusy: () => {}, refreshLibrary: () => {}, onImported: () => {}, onBeatLimit: () => {}, alert: async () => {},
  });
  await session.resumePending();
  const shown = session.getSnapshot().notice!;
  expect([shown.tone, shown.text, shown.action?.label]).toEqual(["info", "Upload interrupted before anything was sent: \"A\", \"B\". Discard it to add it again. Upload still being confirmed (don't repeat it): \"C\".", "Discard"]);
  // Entre el aviso y el clic, B llega a pedir un envío: el servidor ya no la da por descartable y se conserva.
  await ticket(b);
  shown.action!.run();
  expect(session.getSnapshot().notice?.tone).toBe("progress");
  await vi.waitFor(() => expect(session.getSnapshot().notice?.tone).not.toBe("progress"));
  expect(session.getSnapshot().notice).toEqual(infoNotice("Discarded: \"A\". You can add it again. Upload still being confirmed (don't repeat it): \"B\"."));
  expect([a, b, c].map((id) => server.transfer(id)?.status)).toEqual(["CANCELED", "PREPARED", "PREPARED"]);
  expect(refs.map((ref) => ref.label)).toEqual(["B", "C"]);
});

it("retira la provisional a los 5000 ms si la real todavía no reside", async () => {
  const h = setup();
  await h.session.save(h.beat);
  const { beatId } = await h.settle();
  vi.advanceTimersByTime(4999);
  expect(h.session.getSnapshot().pendingCards.map((card) => card.id)).toEqual([h.beat.id]);
  expect(h.setBusy.mock.calls.filter(([, , completed]) => completed)).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(h.session.getSnapshot().pendingCards).toEqual([]);
  h.session.noteResident(new Set([beatId]));
  expect(h.setBusy.mock.calls.filter(([, , completed]) => completed)).toEqual([[beatId, false, true]]);
});
