// The one way to load a piece of the app after the page opens: a window, a menu or a whole page.
//   const Settings = later(() => import("./SettingsPanel").then((module) => module.default));
// It is used like any component. `Settings.preload()` brings it ahead of the click, and `preloadWhenIdle` does so once the page is quiet: a
// piece already here is drawn at once, without a gap. A window or a corner of a page that can't be fetched (no connection, a version that is no
// longer published) says so and lets you try again; a whole page (`page`) goes to the page's own error screen.
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { errorNotice } from "../lib/notice";
import { FloatingNotice } from "./FloatingNotice";

/** `onClose`: a piece that can't be loaded is closed like any window, whether or not it has one of its own. */
export type Later<P> = ComponentType<P & { onClose?: () => void }> & { /** Brings the piece; a failure is only seen where the piece is used, which tries again. */ preload(): Promise<void> };

const NOT_LOADED = errorNotice("Couldn't load this. Check your connection and try again.");

export function later<P extends object>(load: () => Promise<ComponentType<P>>, { waiting = null, page = false, decorative = false }: {
  /** What is drawn while it arrives. */ waiting?: ReactNode;
  /** It is the whole page: failing, there is nothing to stay on. */ page?: boolean;
  /** Nobody misses it: failing, nothing is said. */ decorative?: boolean;
} = {}): Later<P> {
  let Piece: ComponentType<P> | null = null;
  let loading: Promise<void> | null = null;
  const bring = () => loading ??= load().then((piece) => { Piece = piece; }, (error: unknown) => { loading = null; throw error; });

  function LaterPiece(props: P & { onClose?: () => void }) {
    const [failure, setFailure] = useState<{ error: unknown; closed?: boolean } | null>(null);
    const [attempt, setAttempt] = useState(1);
    const [, arrived] = useState(false);
    const here = Piece !== null;
    useEffect(() => {
      // Asked of what was drawn, not of what is here by now: a piece that arrives in between still has to be drawn.
      if (here) return undefined;
      let live = true;
      bring().then(() => { if (live) arrived(true); }, (error: unknown) => { if (live) setFailure({ error }); });
      return () => { live = false; };
    }, [attempt, here]);

    if (Piece) return <Piece {...props} />;
    if (!failure) return <>{waiting}</>;
    if (page) throw failure.error;
    if (decorative || failure.closed) return null;
    // Some browsers remember a file that failed and never ask for it again: from the second time on, the page starts over.
    const retry = () => { if (attempt > 1) window.location.reload(); else { setFailure(null); setAttempt(attempt + 1); } };
    const dismiss = () => {
      setFailure({ ...failure, closed: true });
      // Closed like the window it stands for, so the next click opens it again.
      props.onClose?.();
    };
    return <FloatingNotice notice={NOT_LOADED} onDismiss={dismiss} action={{ label: attempt > 1 ? "Reload" : "Try again", run: retry }} />;
  }
  return Object.assign(LaterPiece, { preload: () => bring().catch(() => {}) });
}

/** Brings these pieces one after another once the page has nothing better to do. Returns how to stop. */
export function preloadWhenIdle(pieces: readonly { preload(): Promise<void> }[]): () => void {
  let live = true;
  const run = async () => { for (const piece of pieces) if (live) await piece.preload(); };
  if (typeof requestIdleCallback !== "function") { const timer = window.setTimeout(run, 1500); return () => { live = false; window.clearTimeout(timer); }; }
  const idle = requestIdleCallback(run, { timeout: 5000 });
  return () => { live = false; cancelIdleCallback(idle); };
}
