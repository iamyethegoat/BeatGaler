import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { playerBeat } from "../../share/playbarAudio";
import { Collection } from "../../share/Collection";
import { useQueueControls } from "../../share/useQueueControls";
import { VisitorPlayer } from "../../share/VisitorPlayer";
import { publicCopy } from "./publicCopy";
import { Brand } from "../../design-system/Brand";
import { Button, MenuButton } from "../../design-system/components";
import { pickCoverIds } from "../../design-system/pileCovers";
import { GalleryHeader } from "../library/shell/GalleryHeader";
import { SearchToggle } from "../library/shell/SearchToggle";
import { PublicProfileUnavailable } from "../../app/PublicProfileUnavailable";
import { FloatingNotice } from "../../components/FloatingNotice";
import { errorNotice, progressNotice, successNotice, type Notice } from "../../lib/notice";
import { hasPossibleWebSession } from "../auth/webSessionBootstrap";
import { ProfileAura } from "./ProfileAura";
import { ProfileLook } from "../looks/ProfileLook";
import { PlanTags } from "./PlanTags";
import { requestBeatEdit, requestMyProfile } from "./galleryIntent";
import { PublicBeatGrid, coverBackdrop, publicCover, usePublicTagColors } from "./PublicBeatGrid";
import { ProfileTags } from "./ProfileTags";
import { VisitorBeatObject, visitorSaveAction, type VisitorActions } from "./VisitorBeatObject";
import { createPublicProfileApi, PublicProfileError, publicProfilePath, type PublicBeat, type PublicFolder, type PublicProfileApi, type PublicProfileRoute } from "./publicProfileApi";
import { useVisitorMedia } from "./useVisitorMedia";
import { findDiscoverablePerson, socialApi, type PersonItem } from "../social/socialApi";
import { FriendRequestButton } from "../social/FriendRequestButton";
import type { ReportTarget } from "../moderation/reportApi";
import type { ReportSubject } from "../moderation/ReportObject";
import ProfileSendBeat, { useProfileSend } from "./ProfileSendBeat";
import { BeatStore } from "../store/buy/BeatStore";
import "./publicProfile.css";
import "../phone/phone-gallery.css"; // the phone look of this same page, also for someone who never opened a Gallery

const VisitorReportObject = lazy(() => import("../moderation/VisitorReportObject"));

const publicApi = createPublicProfileApi();
type ProfileData = Awaited<ReturnType<PublicProfileApi["profile"]>> & {
  folder?: PublicFolder; folders?: PublicFolder[]; tags?: string[]; beat?: PublicBeat;
};

function RequestFailed({ onRetry }: { onRetry: () => void }) {
  return <div role="alert"><p>Couldn't load this page.</p><Button onClick={onRetry}>Try again</Button></div>;
}

function BeatPages({ api, route, tag, q, grid, onBeats, onUnavailable, emptyText }: {
  api: PublicProfileApi; route: PublicProfileRoute; tag?: string; q?: string; emptyText?: string;
  onUnavailable: () => void; /** Every beat loaded so far, each time there are more. */ onBeats?: (beats: PublicBeat[]) => void;
  grid: (beats: PublicBeat[]) => React.ReactNode;
}) {
  const [beats, setBeats] = useState<PublicBeat[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const sentinel = useRef<HTMLButtonElement>(null);

  useEffect(() => { onBeats?.(beats); }, [beats, onBeats]);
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
    void api.beats(route.handle, { folderId: route.folderId, tag, q, cursor: cursor ?? undefined }, request.signal).then(page => {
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
    {emptyText && cursor === null && !beats.length && !error && <p className="bgp-empty" role="status">{emptyText}</p>}
    {loading && <p role="status">Loading beats…</p>}
    {error ? <RequestFailed onRetry={load} /> : cursor && !loading && <button ref={sentinel} className="bg-btn" type="button" onClick={load}>Load more</button>}
  </>;
}

export default function PublicProfilePage({ route, api = publicApi, actions, onNavigate, coverOf: suppliedCover }: {
  route: PublicProfileRoute; api?: PublicProfileApi; actions?: VisitorActions;
  onNavigate: (path: string) => void; coverOf?: (beatId: string) => string | undefined;
}) {
  const [state, setState] = useState<{ data?: ProfileData; error?: unknown }>({});
  const [attempt, setAttempt] = useState(0);
  const [tag, setTag] = useState<string>();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  // The grid follows the field a moment after typing stops, so each key does not start a new page.
  useEffect(() => { const t = setTimeout(() => setQuery(search.trim()), 250); return () => clearTimeout(t); }, [search]);
  const [details, setDetails] = useState<PublicBeat | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [save] = useState(publicCopy);
  const [saving, setSaving] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [person, setPerson] = useState<PersonItem>();
  const [sending, setSending] = useState(false);
  const [report, setReport] = useState<{ target: ReportTarget; subject: ReportSubject }>();
  // The restored session: who is signed in here (null without one). With the server's `isOwner`, it says whose covers this browser holds.
  const session = useRef<Promise<string | null> | null>(null);
  useEffect(() => {
    if (actions || !hasPossibleWebSession()) return;
    let active = true;
    const restored = import("../auth/webSession").then(({ restoreBeatGalerSession }) => restoreBeatGalerSession());
    session.current = restored.then(account => account?.id ?? null, () => null);
    void restored.then(account => { if (active) setSignedIn(!!account); }).catch(() => {});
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
      if (header.profile.publicBeats === 0 && header.profile.publicFolders === 0) return header;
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
    document.title = `${profile.handle} — BeatGaler`;
  }, [profile, folderId, beatId]);

  const { data, error } = state;
  const socialHandle = signedIn && data && !data.viewer.isOwner && !folderId && !beatId ? profile?.handle : undefined;
  useEffect(() => {
    if (!socialHandle) return;
    const request = new AbortController();
    void findDiscoverablePerson(socialApi(), socialHandle, request.signal).then(match => {
      if (!request.signal.aborted) setPerson(match);
    }).catch(() => {});
    return () => request.abort();
  }, [socialHandle]);
  const visitorPerson = person?.user.handle === socialHandle ? person : undefined;
  const sendContext = useProfileSend(visitorPerson?.relationship === "FRIEND");
  const openBeat = details ?? data?.beat;
  const isOwner = data?.viewer.isOwner === true;
  const tagColors = usePublicTagColors(isOwner);
  const ownerAccount = useCallback(() => (isOwner ? session.current : null), [isOwner]);
  const media = useVisitorMedia(api, actions || error || profile?.publicBeats === 0 ? undefined : handle, setNotice, !!folderId, ownerAccount);
  useEffect(() => { if (profile) media?.open(); }, [profile, media]);
  const coverOf = suppliedCover ?? media?.coverOf;
  // A folder is one list: its beats play one after another and the playbar goes through them. Elsewhere each plays alone (an empty list).
  const [listed, setListed] = useState<PublicBeat[]>([]);
  useEffect(() => { if (folderId) media?.follow(listed); }, [media, folderId, listed]);
  const loadedCovers = listed.map(item => coverOf?.(item.beatId)).join();
  const queue = useQueueControls(media?.player, useMemo(() => listed.map(item => playerBeat(item, coverOf?.(item.beatId))), [listed, loadedCovers]), media?.index ?? -1);
  useEffect(() => {
    if (openBeat) {
      media?.prepareLater(openBeat);
      if (openBeat.artwork) media?.loadCover(openBeat.beatId);
    }
    if (report?.target.kind === "BEAT") media?.loadCover(report.target.beatId);
  }, [openBeat, media, report]);
  if (error instanceof PublicProfileError && (error.status === 404 || error.status === 400)) return <PublicProfileUnavailable />;
  if (error) return <main className="bg-root bg-public-note"><RequestFailed onRetry={() => { setState({}); setAttempt(attempt + 1); }} /></main>;
  if (!data) return <main aria-busy="true" aria-label="Loading profile" />;

  const { profile: owner, folder, beat } = data;
  const empty = !folder && !beat && owner.publicBeats === 0 && owner.publicFolders === 0;
  const canonicalRoute = { ...route, handle: owner.handle };
  const home = publicProfilePath({ handle: owner.handle });
  function reportBeat(item: PublicBeat) {
    setReport({ target: { kind: "BEAT", handle: owner.handle, beatId: item.beatId },
      subject: { title: item.name, note: owner.handle } });
  }
  function reportPage() {
    setReport(folder ? { target: { kind: "FOLDER", handle: owner.handle, folderId: folder.folderId },
      subject: { title: folder.name, note: owner.handle, image: folder.coverBeatIds.map(id => coverOf?.(id)).find(Boolean) } } :
      { target: { kind: "PROFILE", handle: owner.handle }, subject: { title: owner.handle } });
  }
  const visitor: VisitorActions = {
    onReport: reportBeat,
    ...(actions ?? {
      ...media, signedIn: signedIn || data.viewer.isOwner,
      onSaveCopy: async item => {
        setNotice(progressNotice("Saving…"));
        setSaving(true);
        try { await save({ ownerId: "@" + owner.handle, beatId: item.beatId }, setNotice); }
        finally { setSaving(false); }
      },
    }),
  };
  const lookLayers = owner.look?.layers ?? null;
  const face = (size: number) => lookLayers?.length ? <ProfileLook layers={lookLayers} size={size} className="bgp-face" />
    : <span aria-hidden="true" className="bgp-face bgp-monogram">{owner.handle[0].toUpperCase()}</span>;
  // The aura takes the picture's two colours (background and silhouette), where there is a picture.
  const lookColors = lookLayers ? lookLayers.flatMap((layer) => layer.asset.kind === "COLOR" && (layer.slot === "BACKGROUND" || layer.slot === "SILHOUETTE") ? [layer.asset.color] : []) : [];
  // Your own page: «My profile» opens in the Gallery, where its window is.
  const openMyProfile = () => { requestMyProfile(); onNavigate("/gallery"); };
  // And so does Edit, on your own beats.
  const editBeat = (item: PublicBeat) => { requestBeatEdit(item.beatId); onNavigate("/gallery"); };
  function copyLink(path: string) {
    void (async () => {
      try {
        await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
        setNotice(successNotice("Link copied"));
      } catch { setNotice(errorNotice("Couldn't copy the link")); }
    })();
  }
  const tags = !folder && !beat ? data.tags ?? [] : [];
  const pages = !beat && !empty && <BeatPages key={`${tag ?? ""}\u0000${folder ? "" : query}`} api={api} route={canonicalRoute} tag={tag} q={folder ? undefined : query || undefined}
    emptyText={folder ? "No beats in this folder yet" : query ? `No beats match “${query}”` : undefined} onBeats={folder && setListed}
    onUnavailable={() => setState({ error: new PublicProfileError(404) })} grid={beats => <PublicBeatGrid list={!!folder}
      beats={beats} prepare={media?.prepare} prepareFirst={media?.prepareLater} playingId={media?.playing ? media.current?.beatId : undefined} loadingId={media?.loading ? media.current?.beatId : undefined} currentId={media?.current?.beatId} loadCover={media?.loadCover}
      folders={tag || (!folder && query) ? [] : data.folders ?? []} coverOf={coverOf} actions={visitor} isOwner={data.viewer.isOwner}
      onFolder={item => onNavigate(publicProfilePath({ handle: owner.handle, folderId: item.folderId }))}
      onOpen={isOwner ? editBeat : setDetails} onCopyLink={item => copyLink(publicProfilePath({ handle: owner.handle, beatId: item.beatId }))}
      onAction={action => { void action().catch(() => setNotice(errorNotice("Couldn't complete the action"))); }} />} />;
  /** The folder's pile, from the first beats the server names; each its own cover, never a stand-in while it is on its way. */
  const pile = !folder ? [] : pickCoverIds(folder.coverBeatIds, folder.folderId).reverse().map(id => {
    const item = listed.find(known => known.beatId === id);
    return { id, src: item ? publicCover(item, coverOf) : coverOf?.(id) };
  });
  // The approved design (Studio's Gallery2 Visual, «profile»): the profile is a Gallery page. The Gallery's header — one row as wide
  // as the grid, with its tags in the middle — its grid of whole covers, and the hero with the picture over the picture's colours.
  return <BeatStore open={data.capabilities?.store === true} handle={owner.handle} isOwner={isOwner} signedIn={visitor.signedIn} beat={beat} coverOf={item => publicCover(item, coverOf)}><div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page bgp" data-place={folder ? "folder" : "profile"} data-public-page-ready="true">
    <ProfileAura colors={lookColors.length === 2 ? lookColors : owner.colors} seed={owner.handle} />
    <GalleryHeader>
      {folder || beat ? <Button float icon="back" label={`Back to ${owner.handle}`} onClick={() => onNavigate(home)} /> :
        visitor.signedIn ? <Button float icon="back" label="Back to Gallery" onClick={() => onNavigate("/gallery")} />
          : <Brand onClick={event => { event.preventDefault(); onNavigate("/"); }} />}
      {tags.length ? <ProfileTags tags={tags} colors={tagColors} chosen={tag} onChoose={setTag} /> : <span className="bgp-gap" />}
      <div className="bgs-tools">
        {!folder && !beat && !empty && <SearchToggle value={search} onChange={setSearch} />}
        <Button float icon="link" label="Copy link" onClick={() => copyLink(publicProfilePath(canonicalRoute))} />
        {!beat && !data.viewer.isOwner && <MenuButton items={[{ id: "report", label: "Report" }]} label="Page actions" align="right" onPick={reportPage}>
          {(open, toggle) => <Button float icon="more" label={folder ? "Folder actions" : "Profile actions"}
            aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
        </MenuButton>}
        {!visitor.signedIn && <a className="bg-btn" data-float="" href="/login">Log in</a>}
      </div>
    </GalleryHeader>
    <div className="lab-gallery-main" data-library-scroll="true"><main className="bgp-main" data-kind={folder && "pack"}>
      {folder ? <Collection covers={pile} title={folder.name} note={<>{face(20)}{owner.handle} · {folder.beatCount} {folder.beatCount === 1 ? "beat" : "beats"}</>}
        playing={media?.playing === true} onPlay={visitor.onPlay && listed[0] && (() => { if (media?.current) media.toggle(); else visitor.onPlay?.(listed[0]); })}>
        <div>{pages}</div>
      </Collection> :
        <div className="bgp-hero">
          {face(112)}
          <div className="bgp-name"><h1>{owner.handle}</h1><PlanTags plan={owner.plan} /></div>
          <p>{[owner.line, !empty && `${owner.publicBeats} public ${owner.publicBeats === 1 ? "beat" : "beats"}`,
            visitorPerson && `${visitorPerson.counts.friends} ${visitorPerson.counts.friends === 1 ? "friend" : "friends"}`].filter(Boolean).join(" · ")}</p>
          {data.viewer.isOwner && <div className="public-owner-actions">
            <Button variant="primary" onClick={openMyProfile}>My profile</Button>
          </div>}
          {visitorPerson && <div>
            <FriendRequestButton user={visitorPerson.user} relationship={visitorPerson.relationship} api={socialApi()} primary
              onRelationship={relationship => setPerson(current => current && { ...current, relationship,
                counts: { ...current.counts, friends: current.counts.friends + Number(relationship === "FRIEND" && current.relationship !== "FRIEND") },
              })} onNotice={setNotice} />
            {sendContext && <Button onClick={() => setSending(true)}>Send a beat</Button>}
          </div>}
        </div>}
      {empty && <p className="bgp-empty" role="status">No public beats yet</p>}
      {!folder && pages}
    </main></div>
    {/* Over the page, not inside its scroller: there the header would show through them and, on a phone, they would shrink with it. */}
    {openBeat && !report && <VisitorBeatObject beat={openBeat} cover={publicCover(openBeat, coverOf)} backdrop={coverBackdrop(openBeat)} tagColors={tagColors}
      loading={media?.loading && media.current?.beatId === openBeat.beatId}
      saving={saving} onSaveCopy={visitorSaveAction(visitor, openBeat, isOwner)} onEdit={isOwner ? () => editBeat(openBeat) : undefined}
      onDownload={visitor.onDownload ? () => {
        void visitor.onDownload!(openBeat).catch(() => setNotice(errorNotice("Couldn't download this beat")));
      } : undefined}
      onPlay={visitor.onPlay && (() => visitor.onPlay?.(openBeat))}
      onReport={!isOwner && visitor.onReport ? () => visitor.onReport?.(openBeat) : undefined}
      onClose={() => beat ? onNavigate(home) : setDetails(null)} />}
    {media?.current && <VisitorPlayer beat={playerBeat(media.current, coverOf?.(media.current.beatId))} clock={media.clock} playing={media.playing} loading={media.loading}
      volume={media.volume} {...queue} menuActions={[]} onToggle={media.toggle} onSeek={media.seek} onVolumeChange={media.setVolume} />}
    <Suspense fallback={null}>
      {report && <VisitorReportObject target={report.target}
        subject={report.target.kind === "BEAT" ? { ...report.subject, image: coverOf?.(report.target.beatId) } : report.subject}
        onClose={() => setReport(undefined)} />}
      {sending && visitorPerson && sendContext && <ProfileSendBeat recipient={visitorPerson.user} context={sendContext}
        onClose={() => setSending(false)} onSent={() => { setSending(false); setNotice(successNotice("Sent to Inbox")); }} />}
    </Suspense>
    <FloatingNotice notice={notice} onDismiss={() => setNotice(null)} />
  </div></BeatStore>;
}
