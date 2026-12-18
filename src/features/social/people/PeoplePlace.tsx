// Ola 5 · W3 — People (Studio, Gallery2 Visual): title, search, Requests (opens the Inbox) and Everyone / Friends over the sphere.
// The sphere stops while something is open over it. Everyone lists discoverable profiles, with public photos.
// The page covers the Gallery and its playbar: People never shows a player.
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Button, Field } from "../../../design-system/components";
import { FloatingNotice } from "../../../components/FloatingNotice";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { errorNotice } from "../../../lib/notice";
import type { Notice } from "../../../lib/notice";
import { socialApi, socialErrorText } from "../socialApi";
import type { PeopleFilter, PersonItem, SocialApi } from "../socialApi";
import { useInboxSummary } from "../inboxSummary";
import { socialView, useSocialView } from "../socialView";
import ProfileSphere from "./ProfileSphere";
import { PersonCard } from "./PersonCard";
import { toPerson } from "./peopleData";
import "./people.css";

const FILTERS: readonly [PeopleFilter, string][] = [["everyone", "Everyone"], ["friends", "Friends"]];
/** Galer Cloud searches from two characters; one character filters what is already here. */
const SEARCH_FROM = 2;
const TYPING_MS = 250;

export function PeoplePlace({ header, photos, api = socialApi() }: { photos?: Pick<import("../../profile/profileImageUpload").ProfileImageUpload, "load"> | null; /** The page's header (Places and the account). */ header: ReactNode; api?: SocialApi }) {
  const summary = useInboxSummary();
  const { inbox } = useSocialView();
  const [filter, setFilter] = useState<PeopleFilter>("everyone");
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<{ filter: PeopleFilter; query: string } | null>(null);
  const [results, setResults] = useState<PersonItem[]>([]);
  const [items, setItems] = useState<PersonItem[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [now] = useState(Date.now);

  const q = query.trim().replace(/^@/, "").toLowerCase();
  const asked = q.length >= SEARCH_FROM ? q : "";
  useEffect(() => {
    const stop = new AbortController();
    const timer = window.setTimeout(() => {
      api.people(filter, asked, stop.signal).then((page) => { if (!stop.signal.aborted) {
        setResults(page.items);
        setItems(page.items);
        setLoaded({ filter, query: asked });
      } }, (error) => { if (!stop.signal.aborted) setNotice(errorNotice(socialErrorText(error))); });
    }, asked ? TYPING_MS : 0);
    return () => { window.clearTimeout(timer); stop.abort(); };
  }, [api, filter, asked]);

  useEffect(() => {
    if (!photos) return;
    const stop = new AbortController();
    const urls: string[] = [];
    const { load } = photos;
    const queue = results.flatMap(({ user }) => user.avatar?.imageId ? [{ user, imageId: user.avatar.imageId }] : []);
    async function loadNext() {
      while (!stop.signal.aborted && queue.length) {
        const { user, imageId } = queue.shift()!;
        try {
          const blob = await load(stop.signal, { handle: user.handle, imageId });
          if (stop.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setItems(list => list.map(item => item.user === user ? { ...item, user: { ...user, avatar: { url } } } : item));
        } catch { /* Keep the monogram when a photo is unavailable. */ }
      }
    }
    for (let i = 0; i < 3; i++) void loadNext();
    return () => { stop.abort(); urls.forEach(url => URL.revokeObjectURL(url)); };
  }, [photos, results]);

  const shown = useMemo(() => items.filter((item) => item.user.handle.toLowerCase().includes(q)), [items, q]);
  const empty = loaded?.filter === filter && loaded.query === asked && !shown.length;
  const people = useMemo(() => shown.map(toPerson), [shown]);
  const opened = items.find((item) => item.user.userId === open);
  return (
    <div className="bgs-people-page">
      {header}
      <div className="bgs-people">
        <h1>People</h1>
        <div className="bgs-people-row"><Field label="Search people" icon="search" pill float clearable placeholder="Search people" value={query} onChange={setQuery} style={{ width: 280 }} />
          <Button float onClick={socialView.openInbox}>Requests{summary.pendingRequests > 0 && <b className="bgs-count">{summary.pendingRequests}</b>}</Button></div>
        <div className="bgs-pills" role="group" aria-label="People filter">{FILTERS.map(([value, label]) => <Button key={value} size={36} float={filter === value} variant={filter === value ? "normal" : "bare"} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</Button>)}</div>
        <div className="bgs-sphere">{empty ? <p className="lab-people-empty" role="status">No people found</p> : <ProfileSphere now={now} paused={opened !== undefined || inbox} people={people}
          onOpen={(person) => setOpen(shown.find((item) => item.user.handle === person.username)?.user.userId ?? null)} />}</div>
      </div>
      {opened && (
        <ObjectLayer kind="social" onClose={() => setOpen(null)}>
          <PersonCard key={opened.user.userId} item={opened} api={api} onClose={() => setOpen(null)} onNotice={setNotice}
            onRelationship={(relationship) => setItems((list) => list.map((item) => (item.user.userId === opened.user.userId ? { ...item, relationship } : item)))} />
        </ObjectLayer>
      )}
      <FloatingNotice notice={notice} onDismiss={() => setNotice(null)} />
    </div>
  );
}
