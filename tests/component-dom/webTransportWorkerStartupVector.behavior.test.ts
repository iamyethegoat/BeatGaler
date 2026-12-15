import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boundSession, fake, loadWorker, posted, request, unloadWorker } from "../helpers/fakeMtcute";

vi.mock("@mtcute/web", async () => (await import("../helpers/fakeMtcute")).mtcuteModule);

beforeAll(() => loadWorker());
afterAll(unloadWorker);

describe("Worker startup metadata vector", () => {
  it("waits for the vault peer before resolving startup messages, then reuses the vector during warm", async () => {
    const ids = Array.from({ length: 14 }, (_, index) => 501 + index);
    const missingId = ids.at(-1)!;
    fake.missingIds.add(missingId);

    const initialized = await request({ requestId: "vector-init", op: "initialize", startupMessageIds: ids, session: boundSession() });
    expect(initialized.ok).toBe(true);
    const { getMessages, downloadChunk } = fake.lastClient();
    expect(getMessages).not.toHaveBeenCalled();

    const tooEarly = await request({ requestId: "vector-early", op: "prefetch", input: { messageId: ids[0], mimeType: "audio/mpeg" } });
    expect(tooEarly).toMatchObject({ ok: false, code: "PEER_NOT_RESOLVED" });
    expect(getMessages).not.toHaveBeenCalled();

    const verified = await request({ requestId: "vector-verify", op: "verify" });
    expect(verified.ok).toBe(true);
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1));
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(getMessages).toHaveBeenCalledWith(-1001234567890, ids);

    const start = posted.length;
    const warmed = await request({
      requestId: "vector-warm",
      op: "prefetch_batch",
      input: {
        inputs: ids.map(messageId => ({ messageId, mimeType: "audio/mpeg", offsetBytes: 0 })),
        maxConcurrency: 7,
      },
    });

    expect(warmed.ok).toBe(true);
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(downloadChunk).toHaveBeenCalledTimes(13);

    const events = posted.slice(start).filter(message => message.requestId === "vector-warm");
    const missingTerminal = events.find(message =>
      message.event === "prefetch-terminal" && message.terminal?.messageId === missingId
    );
    expect(missingTerminal?.terminal).toMatchObject({
      messageId: missingId,
      status: "FAILED",
      code: "ROUTE_MISSING",
    });

    const readyIds = events
      .filter(message => message.event === "prefetch-terminal" && message.terminal?.status === "READY")
      .map(message => message.terminal.messageId)
      .sort((a, b) => a - b);
    expect(readyIds).toEqual(ids.slice(0, -1));
    expect(warmed.result.results).toHaveLength(14);
    expect(warmed.result.results.at(-1)).toMatchObject({ ok: false, messageId: missingId, code: "ROUTE_MISSING" });
  });
});
