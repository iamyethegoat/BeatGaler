import type { Beat } from "../../../types";
import type { CatalogBeatDto } from "./catalogApi";
import type { CatalogPlaybackSession } from "./catalogPlaybackSession";
import { errorNotice, type Notice } from "../../../lib/notice";

/** El motor de audio visto por la sesión: lo que ella le pide y el final de la canción (que llega por callback, sin estado de React). */
interface EngineFacade {
  play(beatId: string, urls: string[]): void;
  seek(ratio: number): void;
  togglePause(): void;
  audioPaused(): boolean | null;
  onEnded(listener: () => void): () => void;
}

/** Conecta la sesión con el motor: sus eventos mueven el motor y el final de cada canción avanza la sesión. Devuelve la desconexión. */
export function linkPlayback(session: CatalogPlaybackSession, engine: EngineFacade, onEndedFailure: (error: unknown) => void): () => void {
  const offEvents = session.onEvent(({ kind, beatId }) => {
    const { source } = session.getSnapshot();
    if (kind === "play" && beatId && source) engine.play(beatId, [source.url]);
    else if (kind === "seek0") engine.seek(0);
    else if (kind === "replay") {
      engine.seek(0);
      if (engine.audioPaused() === true) engine.togglePause();
    }
  });
  const offEnded = engine.onEnded(() => { void session.ended().catch(onEndedFailure); });
  return () => { offEvents(); offEnded(); };
}

export function reportPlaybackFailure(setNotice: (notice: Notice) => void, action: string, error: unknown): void {
  const { code, message } = (error as { code?: unknown; message?: unknown }) ?? {};
  setNotice(errorNotice(`${action}: ${code ? `${String(code)} — ` : ""}${String(message ?? error)}`));
}

export function createGalleryPlaybackCommands({ session, knownDto, playingId, position, togglePause, setNotice }: {
  session: CatalogPlaybackSession;
  knownDto(id: string): CatalogBeatDto | undefined;
  playingId: string | null;
  /** Avance (0–1) de la canción en el motor; solo lo lee Previous. */
  position(): number;
  togglePause(): void;
  setNotice(notice: Notice): void;
}) {
  function targetOf({ id }: Beat) {
    const dto = knownDto(id);
    return { beatId: id, version: dto?.version ?? null, fileId: dto?.playback?.fileId ?? null };
  }
  const onFailure = (action: string) => (error: unknown) => reportPlaybackFailure(setNotice, action, error);
  const onPlayFailure = onFailure("Couldn't play the beat");

  return {
    handlePlay(beat: Beat) {
      if (playingId === beat.id) { togglePause(); return; }
      void session.play(targetOf(beat)).catch(onPlayFailure);
    },
    addToQueue(beat: Beat) { session.enqueue(targetOf(beat)); },
    handleNext() { void session.next().catch(onFailure("Couldn't skip to the next beat")); },
    handlePrev() { void session.previous(position()).catch(onFailure("Couldn't go back to the previous beat")); },
    toggleShuffle() { void session.setShuffle(!session.getSnapshot().shuffle); },
    cycleRepeat() {
      const { repeat } = session.getSnapshot();
      session.setRepeat(repeat === "off" ? "all" : repeat === "all" ? "one" : "off");
    },
    playQueueIndex(index: number) {
      const target = session.getSnapshot().queue[index];
      if (!target) return;
      session.dequeue(target.beatId);
      void session.play(target).catch(onPlayFailure);
    },
  };
}
