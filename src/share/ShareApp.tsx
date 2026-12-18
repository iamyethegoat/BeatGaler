import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createShareApi, isShareNotFound, parseSharePath } from "./shareApi";
import { createShareMedia } from "./shareMedia";
import { createShareTransport, type ShareTransportRuntime } from "./shareTransport";
import { ShareErrorBoundary } from "./ShareErrorBoundary";
import { SHARE_TEXT, ShareGone, SharePackPage, ShareSkeleton, type ShareSession } from "./SharePackPage";

type ShareView = { state: "loading" } | { state: "ready"; session: ShareSession } | { state: "missing" } | { state: "failed" };

/**
 * Arranque de la página de un enlace (§4.1): el Worker de datos y `open` salen a la vez, antes de pintar nada con React; el esqueleto
 * ya está en `share.html`. Una ruta que no es un enlace no gasta ni Worker ni red.
 */
export function startSharePage(container: HTMLElement, { pathname, prewarm, connect }: {
  pathname: string; prewarm: () => void; connect: (token: string) => Promise<ShareSession>;
}): Root {
  const target = parseSharePath(pathname);
  let opening: Promise<ShareView> = Promise.resolve({ state: "missing" });
  if (target) {
    prewarm();
    opening = connect(target.token).then(
      session => ({ state: "ready", session }),
      error => ({ state: isShareNotFound(error) ? "missing" : "failed" }),
    );
  }
  const root = createRoot(container);
  root.render(<ShareErrorBoundary fallback={(error) => <main className="sm bg-root" role="alert"><p>Something went wrong on this page. Reload to try again.</p><pre>{error}</pre></main>}>
    <ShareApp opening={opening} kind={target?.kind === "LINK" ? "link" : "pack"} />
  </ShareErrorBoundary>);
  return root;
}

/**
 * Un enlace abierto: `open` trae la página, el arriendo del visitante (se vincula ya, antes del toque) y la precarga. La clave temporal solo
 * se renueva con la pestaña visible o sonando (`active`).
 */
export async function connectShare({ token, runtime, audio, fetchImpl }: {
  token: string; runtime: ShareTransportRuntime; audio: HTMLAudioElement; fetchImpl?: typeof fetch;
}): Promise<ShareSession> {
  const api = createShareApi({ token, ...(fetchImpl ? { fetchImpl } : {}) });
  const open = await api.open();
  // Ocupado: la espera en curso se recuerda, porque el primer aviso puede llegar con `open`, antes de que la página escuche.
  const busy = new Set<(retryAfterMs: number) => void>();
  let busyUntil = 0;
  const transport = createShareTransport({
    api, runtime,
    active: () => document.visibilityState === "visible" || !audio.paused,
    onBusy: retryAfterMs => { busyUntil = Date.now() + retryAfterMs; for (const listener of busy) listener(retryAfterMs); },
  });
  transport.adopt(open);
  return {
    page: open.page,
    report: { doorToken: token, submit: api.reportContent },
    media: createShareMedia({ api, transport, prefetch: open.prefetch }),
    audio,
    played: beatId => { void api.played(beatId).catch(() => {}); },
    downloaded: beatId => { void api.downloaded(beatId).catch(() => {}); },
    onBusy: listener => {
      busy.add(listener);
      if (busyUntil > Date.now()) listener(busyUntil - Date.now());
      return () => { busy.delete(listener); };
    },
  };
}

function ShareApp({ opening, kind }: { opening: Promise<ShareView>; kind: "pack" | "link" }) {
  const [view, setView] = useState<ShareView>({ state: "loading" });
  useEffect(() => {
    let live = true;
    void opening.then(next => { if (live) setView(next); });
    return () => { live = false; };
  }, [opening]);

  if (view.state === "loading") return <ShareSkeleton kind={kind} />;
  if (view.state === "missing") return <ShareGone text={SHARE_TEXT.unavailable} />;
  if (view.state === "failed") return <ShareGone text={SHARE_TEXT.failed} onRetry={() => window.location.reload()} />;
  return <SharePackPage session={view.session} />;
}
