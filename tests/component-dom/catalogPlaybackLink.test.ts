import { describe, expect, it, vi } from "vitest";
import { linkPlayback } from "../../src/features/library/catalog/catalogPlaybackLink";
import { createCatalogPlaybackSession } from "../../src/features/library/catalog/catalogPlaybackSession";

function makeSession() {
  const release = vi.fn();
  const session = createCatalogPlaybackSession({
    api: {
      startRound: vi.fn(),
      nextInRound: vi.fn(),
      consumeInRound: vi.fn(),
      releaseRound: vi.fn(),
      neighbor: vi.fn(),
    },
    resolveSet: vi.fn(),
    resolveFile: async (beatId) => ({ fileId: beatId, version: "1" }),
    acquireSource: async (fileId) => ({ url: `blob:${fileId}`, cacheKey: fileId, bytes: 1, release }),
    accountId: () => "account",
  });
  return { session, release };
}

const first = { beatId: "first", fileId: null, version: null };
const second = { beatId: "second", fileId: null, version: null };
const third = { beatId: "third", fileId: null, version: null };

function setup() {
  const { session, release } = makeSession();
  const togglePause = vi.fn();
  let playingId: string | null = null;
  const endings = new Set<() => void>();
  const engine = {
    play: vi.fn((beatId: string, _urls: string[]) => {
      if (playingId === beatId) togglePause();
      playingId = beatId;
    }),
    seek: vi.fn(),
    togglePause,
    audioPaused: vi.fn<() => boolean | null>(() => null),
    onEnded: (listener: () => void) => { endings.add(listener); return () => { endings.delete(listener); }; },
  };
  const onFailure = vi.fn();
  const unlink = linkPlayback(session, engine, onFailure);
  /** El evento `ended` del motor. */
  const end = () => { for (const listener of endings) listener(); };
  return { session, release, engine, unlink, end, endings };
}

describe("enlace de reproducción del catálogo", () => {
  it("envía al motor el ID y la URL arrendada al recibir play", async () => {
    const { session, engine } = setup();

    await session.play(first);

    expect(engine.play).toHaveBeenCalledExactlyOnceWith("first", ["blob:first"]);
  });

  it("cada final de canción del motor avanza la sesión una vez", async () => {
    const { session, engine, end } = setup();
    await session.play(first);
    session.enqueue(second);
    session.enqueue(third);

    end();
    expect(session.getSnapshot().queue).toEqual([third]);

    await vi.waitFor(() => {
      expect(engine.play.mock.calls).toEqual([["first", ["blob:first"]], ["second", ["blob:second"]]]);
      expect(session.getSnapshot().status).toBe("playing");
    });
  });

  it("Previous con la canción pasada del 5 % vuelve al inicio en el motor sin cambiar de pista", async () => {
    const { session, engine } = setup();
    await session.play(first);

    expect(await session.previous(0.5)).toMatchObject({ beatId: "first" });
    expect(engine.seek).toHaveBeenCalledExactlyOnceWith(0);
    expect(engine.play).toHaveBeenCalledTimes(1);
  });

  it("busca el inicio en replay sin reanudar cuando el DOM devuelve null (B4)", async () => {
    const { session, engine, end } = setup();
    await session.play(first);
    session.setRepeat("one");

    end();

    expect(engine.seek).toHaveBeenCalledExactlyOnceWith(0);
    expect(engine.audioPaused).toHaveBeenCalledTimes(1);
    expect(engine.togglePause).not.toHaveBeenCalled();
  });

  it("delega la repetición de un beat al motor, que alterna pausa (D1)", async () => {
    const { session, engine } = setup();
    await session.play(first);
    session.enqueue(first);

    await session.next();

    expect(engine.play.mock.calls).toEqual([["first", ["blob:first"]], ["first", ["blob:first"]]]);
    expect(engine.togglePause).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().status).toBe("playing");
  });

  it("retiene el lease mientras suena y lo libera en el teardown (D2/B3)", async () => {
    const { session, release } = setup();
    await session.play(first);

    expect(session.getSnapshot()).toMatchObject({ status: "playing", source: { url: "blob:first" } });
    expect(release).not.toHaveBeenCalled();

    await session.teardown();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("al desconectar deja de escuchar la sesión y el final del motor", async () => {
    const { session, engine, unlink, end, endings } = setup();
    await session.play(first);
    session.enqueue(second);

    unlink();
    expect(endings.size).toBe(0);
    end();
    await session.play(third);
    expect(engine.play).toHaveBeenCalledExactlyOnceWith("first", ["blob:first"]);
    expect(session.getSnapshot().queue).toEqual([second]);
  });
});
