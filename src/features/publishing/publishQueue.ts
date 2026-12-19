// Publishes several beats one after another, with no interface: for each one, generate its video and upload it.
// Nothing leaves the browser before publish() is called. Each beat is independent: when one fails the others go on,
// and publishing again repeats only what is missing — a video already generated is not rendered again, an upload
// already started continues, and a beat already published is not sent twice.
import type { PublisherSources } from "./publisherSources";
import type { YouTubeChannel, YouTubeSession } from "./youtubeAccess";
import { YouTubeAccessExpired, type YouTubeUpload, type YouTubeVideoDetails } from "./youtubeUpload";

export interface PublishItem {
  readonly beatId: string;
  /** The image of the video; null uses the beat's own cover. */
  readonly image: Blob | null;
  readonly details: YouTubeVideoDetails;
}
export type PublishItemStage = "waiting" | "generating" | "uploading" | "published" | "failed";
export interface PublishItemState {
  readonly beatId: string;
  readonly stage: PublishItemStage;
  /** 0–100 of the stage in progress. */
  readonly progress: number;
  readonly url: string | null;
  readonly error: string | null;
}
export interface PublishQueueSnapshot {
  readonly channel: YouTubeChannel | null;
  /** The channel this browser connected last time, offered again while none is connected. */
  readonly remembered: YouTubeChannel | null;
  readonly connecting: boolean;
  readonly running: boolean;
  /** The beats of the last publish(), in its order. */
  readonly items: readonly PublishItemState[];
  /** What stopped the whole queue (no channel, permission expired), as opposed to one beat's own error. */
  readonly error: string | null;
}
export interface PublishQueuePorts {
  loadSources(beatId: string): Promise<PublisherSources>;
  render(audio: Blob, artwork: Blob, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob>;
  /** `again`: reconnect the remembered channel without choosing the account. */
  connect(signal: AbortSignal, again: boolean): Promise<YouTubeSession>;
  /** Where the last connected channel is kept between visits. */
  remembered?: { load(): YouTubeChannel | null; save(channel: YouTubeChannel | null): void };
  startUpload(details: YouTubeVideoDetails, video: Blob): YouTubeUpload;
  revoke(token: string): Promise<void>;
  /** Told once when a beat's video is up (not for one published before this publish()). */
  onPublished?(beatId: string, url: string | null): void;
  now?(): number;
}
export type PublishQueue = ReturnType<typeof createPublishQueue>;

/** What is already done for a beat, kept so that a new try repeats nothing. */
interface Done {
  image: Blob | null;
  /** The generated video, until it is published. */
  video: Blob | null;
  /** The details the upload was opened with: other details mean another upload. */
  sent: string;
  upload: YouTubeUpload | null;
  url: string | null;
}

const INITIAL: PublishQueueSnapshot = { channel: null, remembered: null, connecting: false, running: false, items: [], error: null };
const EXPIRED = "Your Google session expired. Connect again.";
const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

export function createPublishQueue(ports: PublishQueuePorts) {
  const now = ports.now ?? Date.now;
  const listeners = new Set<() => void>();
  const done = new Map<string, Done>();
  let snapshot: PublishQueueSnapshot = { ...INITIAL, remembered: ports.remembered?.load() ?? null };
  let access: YouTubeSession | null = null;
  let work: AbortController | null = null;
  let link: AbortController | null = null;
  let closed = false;

  const set = (patch: Partial<PublishQueueSnapshot>) => {
    if (closed) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const setItem = (beatId: string, patch: Partial<PublishItemState>) =>
    set({ items: snapshot.items.map((item) => (item.beatId === beatId ? { ...item, ...patch } : item)) });

  async function connect(): Promise<void> {
    if (closed || snapshot.connecting) return;
    const controller = link = new AbortController();
    set({ connecting: true, error: null });
    try {
      const session = await ports.connect(controller.signal, snapshot.remembered !== null);
      if (controller.signal.aborted) return;
      access = session;
      ports.remembered?.save(session.channel);
      set({ channel: session.channel, remembered: session.channel, connecting: false });
    } catch (error) {
      set({ connecting: false, error: controller.signal.aborted ? null : messageOf(error, "Could not connect YouTube.") });
    } finally {
      if (link === controller) link = null;
    }
  }

  /** Forgets the channel, here and for the next visits, and asks Google to revoke the permission. */
  async function disconnect(): Promise<void> {
    const token = access?.token;
    access = null;
    ports.remembered?.save(null);
    set({ channel: null, remembered: null });
    if (token) await ports.revoke(token).catch(() => { /* the user can still revoke it from their Google account */ });
  }

  async function publishOne(item: PublishItem, sent: string, token: string, signal: AbortSignal): Promise<void> {
    let state = done.get(item.beatId);
    if (!state || state.image !== item.image) done.set(item.beatId, state = { image: item.image, video: null, sent: "", upload: null, url: null });
    const report = (stage: PublishItemStage) => (percent: number) => { if (!signal.aborted) setItem(item.beatId, { stage, progress: percent }); };
    if (!state.video) {
      report("generating")(0);
      const sources = await ports.loadSources(item.beatId);
      signal.throwIfAborted();
      const image = item.image ?? sources.artwork;
      if (!image) throw new Error("This beat has no cover. Choose an image for it.");
      state.video = await ports.render(sources.audio, image, signal, report("generating"));
      signal.throwIfAborted();
    }
    if (!state.upload || state.sent !== sent) { state.upload = ports.startUpload(item.details, state.video); state.sent = sent; }
    report("uploading")(0);
    state.url = await state.upload.send(token, signal, report("uploading"));
    state.video = null;
    state.upload = null;
  }

  /** The only place a video leaves the browser. Publishes `items` in order; the ones already published are kept. */
  async function publish(items: readonly PublishItem[]): Promise<void> {
    if (closed || snapshot.running) return;
    const sent = new Map(items.map((item) => [item.beatId, JSON.stringify(item.details)]));
    const published = (item: PublishItem) => {
      const state = done.get(item.beatId);
      return state?.url && state.image === item.image && state.sent === sent.get(item.beatId) ? state.url : null;
    };
    const controller = work = new AbortController();
    set({
      running: true, error: null,
      items: items.map((item) => {
        const url = published(item);
        return { beatId: item.beatId, stage: url ? "published" : "waiting", progress: url ? 100 : 0, url, error: null };
      }),
    });
    try {
      for (const item of items) {
        if (published(item)) continue;
        if (!access) { set({ error: "Connect your YouTube channel first." }); return; }
        if (access.expiresAt <= now()) { access = null; set({ channel: null, error: EXPIRED }); return; }
        try {
          await publishOne(item, sent.get(item.beatId)!, access.token, controller.signal);
          setItem(item.beatId, { stage: "published", progress: 100, url: published(item) });
          ports.onPublished?.(item.beatId, published(item));
        } catch (error) {
          if (controller.signal.aborted) { setItem(item.beatId, { stage: "waiting", progress: 0 }); return; }
          if (error instanceof YouTubeAccessExpired) {
            access = null;
            setItem(item.beatId, { stage: "waiting", progress: 0 });
            set({ channel: null, error: EXPIRED });
            return;
          }
          setItem(item.beatId, { stage: "failed", progress: 0, error: messageOf(error, "Could not publish this beat.") });
        }
      }
    } finally {
      if (work === controller) work = null;
      set({ running: false });
    }
  }

  /** Stops the generation or the upload in progress. What was already done is kept for the next try. */
  function cancel(): void { work?.abort(); }

  /** Ends the queue: stops everything and forgets the videos and the Google permission held in memory. */
  function close(): void {
    work?.abort(); link?.abort();
    closed = true;
    access = null; done.clear(); snapshot = INITIAL;
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    connect, disconnect, publish, cancel, close,
  };
}
