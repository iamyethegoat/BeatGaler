// Ola 5 · W2 — what each Inbox notice shows, by kind (pure). A kind the Web does not know gives null and is left out, so later
// waves add kinds without breaking the Web. Words follow the approved Inbox (Studio, Gallery2 Visual).
import type { Notification, UserCard } from "../socialApi";
import { coworkInviteNote } from "../cowork/coworkText";
import { licenseTitle, money } from "../../store/licenses";

/** A part of the row's title: names go in bold. */
export type TitlePart = string | { bold: string };
export type InboxAction = "ACCEPT" | "DECLINE";
export interface InboxRowModel {
  seq: number;
  /** The picture: the person who did it (round). */
  actor: UserCard | null;
  title: TitlePart[];
  note?: string;
  meta?: string;
  unread: boolean;
  actions: InboxAction[];
  /** FRIEND_REQUEST: the request that Accept and Decline answer. */
  requestId?: string;
  /** COWORK_INVITE: the grant that Accept and Decline answer, what it covers and its name. */
  cowork?: { grantId: string; target: "BEAT" | "FOLDER"; name: string };
  beatId?: string;
  beatName?: string;
  /** BEAT_RECEIVED: what its download is tagged with. */
  beatBpm?: string;
  beatKey?: string;
  /** PURCHASE_READY (Ola 7): the order whose beat «Open» shows in the Gallery. */
  orderId?: string;
  canSave?: boolean;
  saved?: boolean;
  /** SALE (Ola 7): it opens Settings → Selling, on the sales. */
  sale?: boolean;
  /** LOOK_UNLOCK / LOOK_GIFT (Ola 8): the piece's own drawing, in place of a person's picture. */
  image?: string;
}

const nameOf = (user: UserCard) => user.displayName || user.handle;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "now", "5m", "3h", "2d"; a week or more, the date. */
function age(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Who did a grouped thing: "mika", "mika and sol.wav", "mika and 4 others"; without names (people without an account), "3 people". */
function who(actors: UserCard[], count: number): TitlePart[] {
  const total = Math.max(count, actors.length);
  if (!actors.length) return [plural(total, "person", "people")];
  if (total === 1) return [{ bold: nameOf(actors[0]) }];
  if (total === 2 && actors.length >= 2) return [{ bold: nameOf(actors[0]) }, " and ", { bold: nameOf(actors[1]) }];
  return [{ bold: nameOf(actors[0]) }, ` and ${plural(total - 1, "other", "others")}`];
}
const actorsOf = (notice: Notification): UserCard[] => (Array.isArray(notice.subject.actors) ? notice.subject.actors as UserCard[] : []);

export function inboxRow(notice: Notification, now: number): InboxRowModel | null {
  const base = { seq: notice.seq, unread: notice.unread, meta: age(notice.updatedAt || notice.createdAt, now), actions: [] as InboxAction[] };
  const actor = notice.actor;
  switch (notice.kind) {
    case "FRIEND_REQUEST": {
      const requestId = text(notice.subject.requestId);
      if (!actor || !requestId) return null;
      const actions = notice.actions.filter((action): action is InboxAction => action === "ACCEPT" || action === "DECLINE");
      return { ...base, actor, title: [{ bold: nameOf(actor) }, " sent you a friend request"], actions, requestId };
    }
    case "COWORK_INVITE": {
      const grantId = text(notice.subject.grantId);
      const target = notice.subject.target === "FOLDER" ? "FOLDER" : "BEAT";
      const name = text(notice.subject.name) || (target === "FOLDER" ? "a folder" : "a beat");
      if (!actor || !grantId) return null;
      const actions = notice.actions.filter((action): action is InboxAction => action === "ACCEPT" || action === "DECLINE");
      return { ...base, actor, title: [{ bold: nameOf(actor) }, " invited you to ", { bold: name }], note: coworkInviteNote(target), actions, cowork: { grantId, target, name } };
    }
    case "FRIEND_ACCEPTED":
      if (!actor) return null;
      return { ...base, actor, title: [{ bold: nameOf(actor) }, " accepted your friend request"] };
    case "BEAT_RECEIVED": {
      if (!actor) return null;
      const beats = Array.isArray(notice.subject.beats) ? notice.subject.beats as Record<string, unknown>[] : [];
      const count = Math.max(number(notice.subject.beatCount), beats.length, 1);
      const first = beats[0];
      const bpm = first && (text(first.bpm) || (number(first.bpm) ? String(number(first.bpm)) : ""));
      const note = count === 1 && first ? [text(first.name), bpm ? `${bpm} BPM` : "", text(first.key)].filter(Boolean).join(" · ") : beats.map((beat) => text(beat.name)).filter(Boolean).join(", ");
      const beatId = first ? text(first.beatId) : undefined;
      const canSave = count === 1 && notice.actions.includes("SAVE");
      return { ...base, actor, beatName: text(first?.name), beatBpm: bpm || undefined, beatKey: text(first?.key) || undefined, beatId: notice.actions.includes("PLAY") ? beatId : undefined, canSave, saved: notice.saved, title: [{ bold: nameOf(actor) }, count === 1 ? " sent you a beat" : ` sent you ${count} beats`], note: note || undefined };
    }
    case "COPY_SAVED": {
      const actors = actorsOf(notice);
      return { ...base, actor: actors[0] ?? null, title: [...who(actors, notice.count), " saved a copy of ", { bold: text(notice.subject.name) || "your beat" }] };
    }
    case "PACK_ACTIVITY": {
      const actors = actorsOf(notice);
      const counts = [number(notice.subject.opens) ? plural(number(notice.subject.opens), "open", "opens") : "", number(notice.subject.downloads) ? plural(number(notice.subject.downloads), "download", "downloads") : ""];
      // Its count adds up opens and downloads, not people: only the named actors are said (people without an account are "Someone").
      return { ...base, actor: actors[0] ?? null, title: [...(actors.length ? who(actors, actors.length) : ["Someone"]), " opened your Quick Pack"], note: [text(notice.subject.packName), ...counts].filter(Boolean).join(" · ") || undefined };
    }
    case "LOOK_UNLOCK":
    case "LOOK_GIFT": {
      // Ola 8 (0113): a piece for your picture: unlocked (a goal, the month's piece) or given by BeatGaler.
      const name = text(notice.subject.name);
      if (!name) return null;
      const asset = notice.subject.asset as { kind?: unknown; src?: unknown } | undefined;
      const image = asset && asset.kind === "SVG" && typeof asset.src === "string" && /^\/looks\/[a-z0-9-]+\.svg$/.test(asset.src) ? asset.src : undefined;
      const title: TitlePart[] = notice.kind === "LOOK_GIFT" ? ["BeatGaler gave you ", { bold: name }] : ["You unlocked ", { bold: name }];
      return { ...base, actor: null, title, note: "New for your picture", image };
    }
    case "PURCHASE_READY": {
      // Ola 7: a beat I bought with this account: paid, with its files ready.
      const orderId = text(notice.subject.orderId), tier = text(notice.subject.tier);
      if (!orderId) return null;
      return { ...base, actor: null, title: ["You bought ", { bold: text(notice.subject.name) || "a beat" }], note: [tier && licenseTitle(tier), "Your files are ready"].filter(Boolean).join(" · "), orderId };
    }
    case "SALE": {
      // Ola 7 (0120): someone bought a license from me.
      const buyer = text(notice.subject.buyerName);
      // A sale paid with PayPal that couldn't be completed: only the seller can return the money.
      if (notice.subject.refund === true) return { ...base, actor: null, sale: true, title: ["Refund ", buyer ? { bold: buyer } : "the buyer", " in PayPal"],
        note: [text(notice.subject.name), number(notice.subject.amountMinor) ? money(number(notice.subject.amountMinor)) : "", "The sale couldn't be completed"].filter(Boolean).join(" · ") };
      return { ...base, actor: null, sale: true, title: [buyer ? { bold: buyer } : "Someone", " bought ", { bold: text(notice.subject.name) || "your beat" }],
        note: [licenseTitle(text(notice.subject.tier)), number(notice.subject.amountMinor) ? money(number(notice.subject.amountMinor)) : ""].filter(Boolean).join(" · ") };
    }
    default:
      return null;
  }
}

export const inboxRows = (notices: readonly Notification[], now: number): InboxRowModel[] =>
  notices.map((notice) => inboxRow(notice, now)).filter((row): row is InboxRowModel => row !== null);
