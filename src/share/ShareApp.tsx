import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Button } from "../design-system/components";
import { isShareNotFound, parseSharePath, type ShareApi, type ShareOpen } from "./shareApi";

type ShareView = { state: "loading" } | { state: "ready"; open: ShareOpen } | { state: "missing" } | { state: "failed" };

/**
 * Arranque de la página de un enlace (§4.1): el Worker de datos y `open` salen a la vez, antes de pintar nada con React; el esqueleto
 * ya está en `share.html`. Una ruta que no es un enlace no gasta ni Worker ni red.
 */
export function startSharePage(container: HTMLElement, { pathname, prewarm, createApi }: {
  pathname: string; prewarm: () => void; createApi: (token: string) => ShareApi;
}): Root {
  const target = parseSharePath(pathname);
  let opening: Promise<ShareView> = Promise.resolve({ state: "missing" });
  if (target) {
    prewarm();
    opening = createApi(target.token).open().then(
      open => ({ state: "ready", open }),
      error => ({ state: isShareNotFound(error) ? "missing" : "failed" }),
    );
  }
  const root = createRoot(container);
  root.render(<ShareApp opening={opening} />);
  return root;
}

function ShareApp({ opening }: { opening: Promise<ShareView> }) {
  const [view, setView] = useState<ShareView>({ state: "loading" });
  useEffect(() => {
    let live = true;
    void opening.then(next => { if (live) setView(next); });
    return () => { live = false; };
  }, [opening]);

  if (view.state === "loading") return <ShareSkeleton />;
  if (view.state === "missing") return <main className="bg-root share share-note" role="alert"><h1>This link isn't available.</h1></main>;
  if (view.state === "failed") return (
    <main className="bg-root share share-note" role="alert">
      <h1>Couldn't open this link.</h1>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </main>
  );
  const { page } = view.open;
  return (
    <main className="bg-root share" data-share-kind={page.kind}>
      <h1>{page.title}</h1>
      {page.ownerName && <p className="share-owner">{page.ownerName}</p>}
      <ol className="share-beats">{page.beats.map(beat => <li key={beat.beatId}>{beat.name}</li>)}</ol>
    </main>
  );
}

/** El mismo marcado que `share.html` trae pintado: React lo sustituye sin salto. */
function ShareSkeleton() {
  return (
    <main className="bg-root share" aria-busy="true">
      <div className="share-cover" />
      <div className="share-line" />
      <div className="share-line share-line-short" />
    </main>
  );
}
