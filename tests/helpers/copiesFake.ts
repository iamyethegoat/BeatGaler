// Double of POST /catalog/v1/copies as cloud-server/catalog/saved-copies.js answers it (ADR-0006 §2.7): writes carry CSRF, era,
// epoch and Idempotency-Key; a repeated key gives the same answer (another request under it, 409 IDEMPOTENCY_MISMATCH); what is
// not shared, cannot be downloaded or is one's own is the same 404; then ALREADY_SAVED, COPY_LIMIT and SOURCE_CHANGED.
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";

export interface SharedBeat { ownerId: string; beatId: string; download: boolean; doorToken?: string; changing?: boolean }
export interface CopyCall { headers: Record<string, string>; body: { ownerId?: unknown; beatId?: unknown; doorToken?: unknown } }

export function createCopiesFake({ viewerId = "u-me", maxCopies = 20, shared = [] as SharedBeat[] } = {}) {
  const state = { shared, maxCopies, /** Fail the next answers at the network, after the server did its work. */ loseAnswers: 0 };
  const copies = new Map<string, string>();
  const requests = new Map<string, { hash: string; result: Record<string, unknown> }>();
  const calls: CopyCall[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const refuse = (status: number, code: string, detail: Record<string, unknown> = {}) => json(status, { error: code, code, detail });

  function answer(call: CopyCall): Response {
    const { headers, body } = call;
    if (headers["x-beatgaler-csrf"] !== "csrf-1") throw new Error("write without CSRF");
    const key = headers["idempotency-key"];
    if (!key || !headers["x-catalog-era"] || !headers["x-catalog-epoch"]) return refuse(428, "PRECONDITION_REQUIRED");
    const { ownerId, beatId, doorToken = null } = body;
    if (typeof ownerId !== "string" || typeof beatId !== "string" || (doorToken !== null && (typeof doorToken !== "string" || doorToken.length < 16))) return refuse(400, "INPUT_INVALID");
    const hash = JSON.stringify([ownerId, beatId, doorToken]);
    const prior = requests.get(key);
    if (prior) return prior.hash === hash ? json(200, { ...prior.result, replay: true }) : refuse(409, "IDEMPOTENCY_MISMATCH");
    const source = state.shared.find((beat) => beat.ownerId === ownerId && beat.beatId === beatId);
    if (ownerId === viewerId || !source || !source.download || (source.doorToken ?? null) !== doorToken) return refuse(404, "NOT_FOUND");
    const saved = copies.get(`${ownerId}/${beatId}`);
    if (saved) return refuse(409, "ALREADY_SAVED", { beatId: saved });
    if (copies.size >= state.maxCopies) return refuse(409, "COPY_LIMIT", { used: copies.size, max: state.maxCopies });
    if (source.changing) return refuse(409, "SOURCE_CHANGED");
    const copyBeatId = `b-copy-${copies.size + 1}`;
    copies.set(`${ownerId}/${beatId}`, copyBeatId);
    const result = { beatId: copyBeatId, copy: { sourceOwnerId: ownerId, sourceBeatId: beatId, via: { kind: "DOOR", doorId: "d-1" }, savedAt: "2026-12-17T10:00:00.000Z" }, slots: ["ARTWORK", "MASTER", "WAV"] };
    requests.set(key, { hash, result });
    return json(200, { ...result, replay: false });
  }

  async function fetchImpl(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input), "http://galer.test");
    if ((init.method ?? "GET") !== "POST" || url.pathname !== "/catalog/v1/copies") throw new Error(`the double does not answer ${init.method} ${url.pathname}`);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value]));
    const call: CopyCall = { headers, body: JSON.parse(String(init.body)) };
    calls.push(call);
    const response = answer(call);
    if (state.loseAnswers > 0) { state.loseAnswers--; throw new TypeError("connection lost"); }
    return response;
  }
  const commands = createCatalogCommandsApi({ fetchImpl: fetchImpl as typeof fetch, baseUrl: () => "", token: () => null, csrf: () => "csrf-1", headers: () => ({ era: "era-1", epoch: "1" }) });
  return { state, calls, commands, savedCount: () => copies.size };
}
