// «My profile» (owner, 23-dic): one window for everything that is yours to show, no larger than the uploader's, laid out as it is
// (a sunk card on the left, the work on the right, the foot with the one action) and without scrolling.
// In the card the picture and, right under it, the way to your public gallery and to X; your name as Discord shows it — the name
// large and, under it, always, the whole @ with the 4 numbers BeatGaler gave the account, which never change (the server holds that
// rule; with X the @ is the X username and does not change either) — with your plan beside it; and your line. On the right
// the picture's pieces, with everything still to unlock, inviting in a card of its own, and «Save» in the foot. The name and the line are written right where they show, in
// the room they already have (nothing moves), and what is not saved yet carries an asterisk. «Save» has its own place and waits,
// off, until something changed: one save keeps the picture (/looks/v1) and then the @ and the line (/catalog/v1/me/profile).
import { useEffect, useRef, useState } from "react";
import { Button, GlassObject, Icon } from "../../design-system/components";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { profileRefusalOf, type MyProfile as Profile, type MyProfileApi, type MyProfileRead } from "./myProfileApi";
import { InvitePanel } from "../looks/InvitePanel";
import { LookPieces, useLookDraft, type LookDraft } from "../looks/LookEditor";
import { ProfileLook } from "../looks/ProfileLook";
import { PlanTags, type PlanTag } from "./PlanTags";
import type { LooksApi, LooksMe } from "../looks/looksApi";
import "../../components/objects.css";
import "../looks/looks.css";
import "./profile.css";

/** The shape of an @ (the server's own rule): 3–20 of a–z, 0–9, dot and _, no dot at the ends and no two dots together. */
const HANDLE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const FOUR_NUMBERS = /[0-9]{4}$/;
const CHECK_DELAY_MS = 400;
const LINE_MAX = 80;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
type Check = { handle: string; result: "free" | "taken" | "shape" };

/** An @ in its two parts: the name, and the account's 4 numbers ("" in an X username, which has none). */
export function handleParts(handle: string): { name: string; digits: string } {
  const digits = FOUR_NUMBERS.exec(handle)?.[0] ?? "";
  return { name: handle.slice(0, handle.length - digits.length), digits };
}

/** The account's picture, with the server's pictures: what the window edits and where it invites from. */
export interface MyProfileLook {
  api: LooksApi; me: LooksMe; /** The @ the invite link carries. */ inviteHandle: string | null; /** The link is copied, and said. */ copyInvite: () => void;
  onSaved: (next: Pick<LooksMe, "version" | "layers" | "equipped">) => void; /** The picture changed somewhere else: it has to be read again. */ onStale: () => void;
}
interface Props {
  api: MyProfileApi; read: MyProfileRead; /** Absent without the server's pictures: the window is the name and the line. */ look?: MyProfileLook | null;
  /** The account signs in with X. */ xConnected: boolean;
  onProfileSaved: (profile: Profile, etag?: string) => void; /** The profile changed somewhere else: it has to be read again. */ onStale: () => void;
  /** Everything that changed is kept. */ onSaved: () => void;
  /** Absent, the invitation to connect X is not shown. */ onConnectX?: () => void;
  /** The account's plan, shown as a small tag by the name. */ plan?: PlanTag | null;
  onOpenGallery: (handle: string) => void; onClose: () => void;
}

export function MyProfile(props: Props) {
  return props.look ? <WithPicture {...props} look={props.look} /> : <Window {...props} draft={null} />;
}
function WithPicture(props: Props & { look: MyProfileLook }) {
  return <Window {...props} draft={useLookDraft(props.look)} />;
}

function Window({ api, read, look, draft, plan, xConnected, onProfileSaved, onStale, onSaved, onConnectX, onOpenGallery, onClose }: Props & { draft: LookDraft | null }) {
  const { profile } = read;
  const current = profile?.handle ?? read.suggestion;
  const own = handleParts(current);
  // The @ is the X username: nothing to write. Before the profile exists, an @ without numbers can only be that.
  const xName = Boolean(profile?.xVerified || (!profile && !own.digits));
  // X was connected after the profile was made: the account may take its X username in place of «name + numbers».
  const xOffer = profile && !xName && !FOUR_NUMBERS.test(read.suggestion) && read.suggestion !== current ? read.suggestion : null;
  const [name, setName] = useState(own.name);
  const [useX, setUseX] = useState(false);
  const [line, setLine] = useState(profile?.line ?? "");
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A retry of the same save repeats its key.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const typed = name.trim().replace(/^@/, "").toLowerCase();
  const next = useX && xOffer ? xOffer : xName ? current : typed + own.digits;
  const changed = next !== current;
  const coolingUntil = profile?.handleChangeAvailableAt && Date.parse(profile.handleChangeAvailableAt) > Date.now() ? profile.handleChangeAvailableAt : null;
  const locked = Boolean(xName || coolingUntil || profile?.held);
  const shaped = !changed || useX || (typed.length > 0 && HANDLE.test(next) && !next.includes(".."));
  const known = check?.handle === next ? check.result : null;
  useEffect(() => {
    if (!changed || !shaped) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      api.checkHandle(next, abort.signal).then(
        ({ available }) => setCheck({ handle: next, result: available ? "free" : "taken" }),
        (error) => { if (!abort.signal.aborted && ["digits", "format", "locked"].includes(profileRefusalOf(error).kind)) setCheck({ handle: next, result: "shape" }); });
    }, CHECK_DELAY_MS);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [api, next, changed, shaped]);

  const badShape = !shaped || (changed && known === "shape");
  const hint: { text: string; tone?: "ok" | "bad" } =
    profile?.held ? { text: "Hidden from others after a report. Your name can't change now." }
    : xName ? { text: "" }
    : coolingUntil ? { text: `You can change it again on ${day(coolingUntil)}.` }
    : badShape ? { text: "Letters, numbers, dots or _", tone: "bad" }
    : !changed ? { text: "" }
    : known === "taken" ? { text: "Taken", tone: "bad" }
    : known === "free" ? { text: "Available", tone: "ok" }
    : { text: "Checking…" };
  const nextLine = line.trim();
  const lineChanged = nextLine !== (profile?.line ?? "");
  const profileDirty = !profile || changed || lineChanged;
  const dirty = profileDirty || Boolean(draft?.changed);
  const canSave = !busy && !badShape && known !== "taken";

  const save = async () => {
    setBusy(true); setProblem(null);
    try {
      // The picture first: if it cannot be kept, nothing else is sent and its problem says why.
      if (draft && !(await draft.save())) return;
      if (profileDirty) {
        const patch = { ...(changed || !profile ? { handle: next } : {}), ...(lineChanged ? { line: nextLine } : {}) };
        const body = JSON.stringify([patch, read.etag ?? profile?.version ?? null]);
        if (attempt.current?.body !== body) attempt.current = { body, key: defaultIdempotencyKey() };
        const saved = await api.putMine(patch, { idempotencyKey: attempt.current.key, expectedVersion: profile?.version ?? null, etag: read.etag });
        setName(handleParts(saved.profile.handle).name); setLine(saved.profile.line); setUseX(false);
        onProfileSaved(saved.profile, "etag" in saved ? saved.etag : undefined);
      }
      onSaved();
    } catch (error) {
      const refusal = profileRefusalOf(error);
      if (refusal.kind === "taken") setCheck({ handle: next, result: "taken" });
      else if (refusal.kind === "digits" || refusal.kind === "format") setCheck({ handle: next, result: "shape" });
      else if (refusal.kind === "changed") { onStale(); setProblem("Your profile changed. Try again."); }
      else setProblem(refusal.kind === "cooldown" ? `You can change your name again${refusal.retryAt ? ` on ${day(refusal.retryAt)}` : " in a few days"}.`
        : refusal.kind === "held" ? "Your profile is hidden after a report, so your name can't change now."
        : refusal.kind === "locked" ? "Your @ is your X username, so it can't change."
        : refusal.kind === "line" ? "That line can't be used." : "Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const said = draft?.problem ?? problem;
  const canTakeX = Boolean(xOffer && !coolingUntil && !profile?.held);
  /** What sits after a field: an asterisk while what it holds is not saved, the pencil while it can be written. */
  const mark = (unsaved: boolean, writable: boolean) => unsaved ? <i className="bgmp-mark" role="img" aria-label="Not saved">*</i>
    : writable ? <i className="bgmp-mark" aria-hidden="true"><Icon name="edit" /></i> : null;
  return (
    <GlassObject size={look ? "large" : "medium"} labelledBy="bgmp-title" onClose={onClose}>
      <div className="bgmp" data-plain={look ? undefined : ""}>
        <h2 id="bgmp-title" className="bgmp-head">My profile</h2>
        <div className="bgmp-me">
          {look && draft ? <ProfileLook layers={draft.layers} size={380} label="Your picture" className="bgl-editor-look" />
            : <span className="bgmp-letter" aria-hidden="true">{current.slice(0, 1)}</span>}
          {/* The name is the whole @, as Discord shows it: only the part before the account's 4 numbers is written. */}
          <label className="bgmp-name" title={xName ? "Your X username. It can't be changed." : undefined}>
            <span aria-hidden="true">@</span>
            <input aria-label="Name" size={Math.max(name.length, 1)} value={useX && xOffer ? xOffer : xName ? current : name} disabled={locked || useX} maxLength={20 - own.digits.length} autoCapitalize="none" autoComplete="off" spellCheck={false}
              onChange={(event) => setName(event.target.value.toLowerCase())} />
            {!(useX && xOffer) && !xName && <span className="bgmp-digits">{own.digits}</span>}
            {mark(changed, !locked && !useX)}
          </label>
          <div className="bgmp-id"><PlanTags plan={plan} /></div>
          <label className="bgmp-line">
            <input aria-label="Line" size={Math.max(line.length, 10)} value={line} placeholder="Add a line" maxLength={LINE_MAX} onChange={(event) => setLine(event.target.value)} />
            {mark(lineChanged, true)}
          </label>
          <hr className="bgmp-rule" />
          <div className="bgmp-go">
            {profile && !profile.held && <Button size={36} icon="grid" onClick={() => onOpenGallery(profile.handle)}>Open public gallery</Button>}
            {canTakeX ? <Button size={36} aria-pressed={useX} onClick={() => setUseX((on) => !on)}>{useX ? `Keep @${current}` : `Use your X username @${xOffer}`}</Button>
              : !xConnected && !xName && onConnectX && <Button size={36} aria-label="Connect with X" title="Get your real @: your X username, without numbers" onClick={onConnectX}>Connect with<Icon name="xlogo" /></Button>}
          </div>
        </div>
        {look && draft && <div className="bgmp-side">
          <div className="bgmp-pieces"><LookPieces me={look.me} draft={draft} rows /></div>
          {look.me.invite && look.inviteHandle && <InvitePanel invite={look.me.invite} handle={look.inviteHandle} onCopy={look.copyInvite} />}
        </div>}
        {/* The foot, as the uploader's: what the name is told on one side, «Save» on the other. */}
        <footer className="bgmp-foot">
          {said ? <p className="bgo-error" role="alert">{said}</p>
            : <p className="bgmp-hint" data-tone={hint.tone} role={hint.tone === "bad" ? "alert" : undefined}>{hint.text}</p>}
          <Button variant="primary" disabled={!dirty || !canSave} onClick={() => { void save(); }}>Save</Button>
        </footer>
      </div>
    </GlassObject>
  );
}
