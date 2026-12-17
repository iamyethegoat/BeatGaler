import { useEffect, useRef, useState } from "react";
import { publicCopy } from "./publicCopy";
import { Button } from "../../design-system/components";
import { hasPossibleWebSession } from "../auth/webSessionBootstrap";
import { ProfileAura } from "./ProfileAura";
import { PublicBeatGrid } from "./PublicBeatGrid";
import { VisitorBeatObject, visitorSaveAction, type VisitorActions } from "./VisitorBeatObject";
import { createPublicProfileApi, PublicProfileError, publicProfilePath, type PublicBeat, type PublicFolder, type PublicProfileApi, type PublicProfileRoute } from "./publicProfileApi";
import { useVisitorMedia } from "./useVisitorMedia";
import "./publicProfile.css";

const publicApi = createPublicProfileApi();
type ProfileData = Awaited<ReturnType<PublicProfileApi["profile"]>> & {
  folder?: PublicFolder; folders?: PublicFolder[]; tags?: string[]; beat?: PublicBeat;
};


export function PublicProfileUnavailable() {
  return <main className="bg-root bg-public-note" data-public-page-ready="true">
    <h1>This page isn't available</h1><a className="bg-btn" href="/">Back to BeatGaler</a>
  </main>;
}

function RequestFailed({ onRetry }: { onRetry: () => void }) {
  return <div role="alert"><p>Couldn't load this page.</p><Button onClick={onRetry}>Try again</Button></div>;
}

function BeatPages({ api, route, tag, grid, onUnavailable }: {
  api: PublicProfileApi; route: PublicProfileRoute; tag?: string;
  onUnavailable: () => void;
  grid: (beats: PublicBeat[]) => React.ReactNode;
}) {
  const [beats, setBeats] = useState<PublicBeat[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const sentinel = useRef<HTMLButtonElement>(null);

  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function load() {
    if (pending.current || cursor === null) return;
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    setError(undefined);
    void api.beats(route.handle, { folderId: route.folderId, tag, cursor: cursor ?? undefined }, request.signal).then(page => {
      if (request.signal.aborted) return;
      setBeats(previous => {
        const known = new Set(previous.map(beat => beat.beatId));
        const added = page.items.filter(beat => {
          if (known.has(beat.beatId)) return false;
          known.add(beat.beatId);
          return true;
        });
        return [...previous, ...added];
      });
      setCursor(page.nextCursor);
    }).catch((reason: unknown) => {
      if (request.signal.aborted) return;
      if (reason instanceof PublicProfileError && reason.status === 404) onUnavailable();
      else setError(reason);
    }).finally(() => {
      if (pending.current === request) { pending.current = null; setLoading(false); }
    });
  }

  useEffect(() => {
    if (cursor === undefined && !error) { load(); return; }
    if (!sentinel.current || !cursor || error || loading || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) load(); });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  });

  return <>
    {grid(beats)}
    {loading && <p role="status">Loading beats…</p>}
    {error ? <RequestFailed onRetry={load} /> : cursor && !loading && <button ref={sentinel} className="bg-btn" type="button" onClick={load}>Load more</button>}
  </>;
}

export default function PublicProfilePage({ route, api = publicApi, actions, onNavigate, coverOf: suppliedCover, avatar }: {
  route: PublicProfileRoute; api?: PublicProfileApi; actions?: VisitorActions;
  onNavigate: (path: string) => void; coverOf?: (beatId: string) => string | undefined; avatar?: string;
}) {
  const [state, setState] = useState<{ data?: ProfileData; error?: unknown }>({});
  const [attempt, setAttempt] = useState(0);
  const [tag, setTag] = useState<string>();
  const [details, setDetails] = useState<PublicBeat | null>(null);
  const [notice, setNotice] = useState("");
  const [save] = useState(publicCopy);
  const [saving, setSaving] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    if (actions || !hasPossibleWebSession()) return;
    let active = true;
    void import("../auth/webSession").then(({ restoreBeatGalerSession }) => restoreBeatGalerSession())
      .then(account => { if (active) setSignedIn(!!account); }).catch(() => {});
    return () => { active = false; };
  }, [actions]);
  const { handle, folderId, beatId } = route;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read(): Promise<ProfileData> {
      const header = await api.profile(handle, signal);
      const canonical = header.profile.handle;
      if (folderId) return { ...header, ...await api.folder(canonical, folderId, signal) };
      if (beatId) return { ...header, ...await api.beat(canonical, beatId, signal) };
      const [folders, tags] = await Promise.all([api.folders(canonical, signal), api.tags(canonical, signal)]);
      return { ...header, folders: folders.items, tags: tags.tags.map(item => item.label) };
    }
    void read().then(data => { if (!signal.aborted) setState({ data }); },
      (error: unknown) => { if (!signal.aborted) setState({ error }); });
    return () => controller.abort();
  }, [api, handle, folderId, beatId, attempt]);

  const profile = state.data?.profile;
  useEffect(() => {
    if (!profile) return;
    const canonical = publicProfilePath({ handle: profile.handle, folderId, beatId });
    if (window.location.pathname !== canonical) window.history.replaceState(window.history.state, "", canonical + window.location.search);
    document.title = `@${profile.handle} — BeatGaler`;
  }, [profile, folderId, beatId]);

  const { data, error } = state;
  const openBeat = details ?? data?.beat;
  const media = useVisitorMedia(api, data && !error && !data.viewer.isOwner && !actions ? profile?.handle : undefined, setNotice);
  const coverOf = suppliedCover ?? media?.coverOf;
  useEffect(() => {
    if (openBeat?.artwork) media?.loadCover(openBeat.beatId);
  }, [openBeat, media]);
  if (error instanceof PublicProfileError && (error.status === 404 || error.status === 400)) return <PublicProfileUnavailable />;
  if (error) return <main className="bg-root bg-public-note"><RequestFailed onRetry={() => { setState({}); setAttempt(attempt + 1); }} /></main>;
  if (!data) return <main aria-busy="true" aria-label="Loading profile" />;

  const { profile: owner, folder, beat } = data;
  const canonicalRoute = { ...route, handle: owner.handle };
  const home = publicProfilePath({ handle: owner.handle });
  const visitor: VisitorActions = actions ?? {
    ...media, signedIn: signedIn || data.viewer.isOwner,
    canSaveCopy: item => item.downloadable === true,
    onSaveCopy: async item => {
      setNotice("Saving…");
      setSaving(true);
      try { await save({ ownerId: "@" + owner.handle, beatId: item.beatId }, setNotice); }
      finally { setSaving(false); }
    },
  };
  const face = avatar ? <img className="o45-face" src={avatar} alt="" /> :
    <span aria-hidden="true" className="o45-face public-monogram">{owner.handle[0].toUpperCase()}</span>;
  function copyLink(path: string) {
    void (async () => {
      try {
        await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
        setNotice("Link copied");
      } catch { setNotice("Couldn't copy the link"); }
    })();
  }
  return <div className="bg-root o45-m" data-place={folder ? "folder" : "profile"} data-public-page-ready="true">
    <ProfileAura colors={owner.colors} />
    <div className="o45-m-bar">
      {folder || beat ? <Button float icon="back" label={`Back to @${owner.handle}`} onClick={() => onNavigate(home)} /> : <span />}
      <Button float icon="link" label="Copy link" onClick={() => copyLink(publicProfilePath(canonicalRoute))} />
    </div>
    <main>
      {folder ? <div className="vx-head"><div><h1>{folder.name}</h1><p>{face}@{owner.handle} · {folder.beatCount} beats</p></div></div> :
        <div className="vx-hero">
          {face}
          <h1>@{owner.handle}</h1>
          <p>{[owner.line, `${owner.publicBeats} public beats`].filter(Boolean).join(" · ")}</p>
        </div>}
      {!!data.tags?.length && <nav className="vx-tags" aria-label="Tags">
        <button type="button" aria-pressed={!tag} onClick={() => setTag(undefined)}>All</button>
        {data.tags.map(label => <button type="button" key={label} aria-pressed={tag === label} onClick={() => setTag(label)}>{label}</button>)}
      </nav>}
      {!beat && <BeatPages key={tag ?? ""} api={api} route={canonicalRoute} tag={tag}
        onUnavailable={() => setState({ error: new PublicProfileError(404) })} grid={beats => <PublicBeatGrid
        beats={beats} loadCover={media?.loadCover} folders={tag ? [] : data.folders ?? []} coverOf={coverOf} actions={visitor} isOwner={data.viewer.isOwner}
        onFolder={item => onNavigate(publicProfilePath({ handle: owner.handle, folderId: item.folderId }))}
        onDetails={setDetails} onCopyLink={item => copyLink(publicProfilePath({ handle: owner.handle, beatId: item.beatId }))}
        onAction={action => { void action().catch(() => setNotice("Couldn't complete the action")); }} />} />}
      {openBeat && <VisitorBeatObject beat={openBeat} cover={coverOf?.(openBeat.beatId)}
        notice={notice} saving={saving} onSaveCopy={visitorSaveAction(visitor, openBeat, data.viewer.isOwner)}
        onDownload={visitor.canDownload?.(openBeat) && visitor.onDownload ? () => {
          void visitor.onDownload!(openBeat).catch(() => setNotice("Couldn't download this beat"));
        } : undefined}
        onPlay={visitor.onPlay && (() => visitor.onPlay?.(openBeat))}
        onClose={() => beat ? onNavigate(home) : setDetails(null)} />}
      {!openBeat && notice && <p role="status">{notice}</p>}
    </main>
  </div>;
}
