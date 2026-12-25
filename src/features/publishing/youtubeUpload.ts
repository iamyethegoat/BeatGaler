// Upload of a finished video, from the browser straight to Google, with Google's resumable protocol: one request opens
// the upload with the video's details and the bytes follow in pieces. After a network cut the upload asks Google how
// much it already holds and continues from there, so nothing is sent twice and no video is duplicated.
import { sleep } from "../../lib/async";

type YouTubeVisibility = "public" | "unlisted" | "private";
export interface YouTubeVideoDetails {
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: YouTubeVisibility;
  /** ISO date of a scheduled publication. Only a public video can be scheduled. */
  readonly publishAt: string | null;
}
export interface YouTubeUpload {
  /** Sends what is still missing and returns the link of the new YouTube video. After a failure or a cancellation,
   *  calling it again continues where it stopped. `progress` receives 0–100. */
  send(token: string, signal: AbortSignal, progress: (percent: number) => void): Promise<string>;
}

const START_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&fields=id";
const MUSIC_CATEGORY = "10";
/** Google asks for pieces in multiples of 256 KiB. */
const PIECE_BYTES = 8 * 256 * 1024;
/** Waits before each new try after a network cut or a temporary YouTube failure. Any progress starts the count again. */
const RETRY_WAITS_MS = [1000, 2000, 4000, 8000, 16000];

/** Google no longer accepts the permission in use. The upload is kept: with a new permission it continues. */
export class YouTubeAccessExpired extends Error {
  constructor() { super("Your Google session expired. Connect again and publish: the upload continues where it stopped."); }
}
/** A network cut or a temporary failure: worth waiting and trying again. */
class Interrupted extends Error {}
type Answer = { readonly link: string } | { readonly received: number };

async function responseError(response: Response): Promise<Error> {
  const data = await response.json().catch(() => null);
  const reason = data?.error?.errors?.[0]?.reason;
  return new Error(`YouTube API HTTP ${response.status}${typeof reason === "string" && /^[a-zA-Z0-9_-]+$/.test(reason) ? ` (${reason})` : ""}`);
}

async function call(input: string | URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(input, { ...init, signal });
  } catch (error) {
    throw signal.aborted ? error : new Interrupted();
  }
  if (response.status >= 500 || response.status === 429 || response.status === 408) throw new Interrupted();
  return response;
}

/** Prepares the upload of `video` with `details`. Nothing travels until `send` is called. */
export function createYouTubeUpload(details: YouTubeVideoDetails, video: Blob): YouTubeUpload {
  const contentType = video.type || "video/mp4";
  let session: URL | null = null;
  let link: string | null = null;

  async function open(token: string, signal: AbortSignal): Promise<void> {
    const status: { privacyStatus: string; publishAt?: string } = { privacyStatus: details.visibility };
    if (details.visibility === "public" && details.publishAt) {
      const date = new Date(details.publishAt);
      if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) throw new Error("Choose a future publication time.");
      // YouTube schedules a video by keeping it private until publishAt.
      status.privacyStatus = "private"; status.publishAt = date.toISOString();
    }
    const response = await call(START_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Upload-Content-Type": contentType, "X-Upload-Content-Length": String(video.size) },
      body: JSON.stringify({ snippet: { title: details.title, description: details.description, tags: details.tags, categoryId: MUSIC_CATEGORY }, status }),
    }, signal);
    if (!response.ok) throw await responseError(response);
    const location = response.headers.get("Location");
    if (!location) throw new Error("YouTube did not return an upload session URL.");
    const target = new URL(location);
    // The token only ever travels to Google's upload endpoint.
    if (target.protocol !== "https:" || target.hostname !== "www.googleapis.com" || !target.pathname.startsWith("/upload/youtube/")) throw new Error("Invalid YouTube upload session.");
    session = target;
  }

  /** One exchange with the open upload. `range` names the bytes that travel in `piece`; `*` only asks how much Google holds. */
  async function exchange(target: URL, token: string, signal: AbortSignal, range: string, piece?: Blob): Promise<Answer> {
    const response = await call(target, {
      method: "PUT", body: piece,
      headers: { Authorization: `Bearer ${token}`, "Content-Range": `bytes ${range}/${video.size}`, ...(piece ? { "Content-Type": contentType } : {}) },
    }, signal);
    // 308 is Google's "go on": its Range header says how many bytes it holds, and its absence means none.
    if (response.status === 308) {
      const held = /-(\d+)$/.exec(response.headers.get("Range") ?? "");
      return { received: held ? Number(held[1]) + 1 : 0 };
    }
    if (response.status === 401) throw new YouTubeAccessExpired();
    // Any other refusal ends this upload at Google; the next try opens a new one.
    session = null;
    if (response.status === 404 || response.status === 410) throw new Error("YouTube no longer has this upload. Publish again to start it over.");
    if (!response.ok) throw await responseError(response);
    const data = await response.json();
    if (typeof data.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(data.id)) throw new Error("YouTube did not confirm a video ID. Check YouTube Studio before retrying.");
    return { link: `https://www.youtube.com/watch?v=${data.id}` };
  }

  async function send(token: string, signal: AbortSignal, progress: (percent: number) => void): Promise<string> {
    if (link) return link;
    let received = 0;
    let failures = 0;
    // An upload that was already open always asks Google what it holds before sending anything.
    let ask = session !== null;
    for (;;) {
      try {
        let answer: Answer;
        if (!session) {
          await open(token, signal);
          answer = { received: 0 };
        } else if (ask) {
          answer = await exchange(session, token, signal, "*");
        } else {
          const end = Math.min(received + PIECE_BYTES, video.size);
          answer = await exchange(session, token, signal, `${received}-${end - 1}`, video.slice(received, end));
          if (!("link" in answer) && answer.received <= received) throw new Interrupted();
        }
        if ("link" in answer) {
          progress(100);
          return link = answer.link;
        }
        if (answer.received > received) failures = 0;
        received = answer.received;
        ask = false;
        progress(Math.floor(received / video.size * 100));
      } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
        if (failures === RETRY_WAITS_MS.length) throw new Error("The upload was interrupted. Check your connection and publish again: it continues where it stopped.");
        await sleep(RETRY_WAITS_MS[failures++], signal);
        ask = true;
      }
    }
  }

  return { send };
}
