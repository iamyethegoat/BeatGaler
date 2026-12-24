// «My profile» (owner, 23-dic): one window for everything that is yours to show, no larger than the uploader's and without scrolling.
// On the left the picture; your name as Discord shows it — the name large and, under it, always, the whole @ with the 4 numbers
// BeatGaler gave the account, which never change (the server holds that rule; with X the @ is the X username and does not change
// either) — with your plan beside it; your line; and the way to your public gallery. On the right the picture's pieces and inviting
// (what was earned, the link, the pieces it unlocks). The name and the line are written right where they show (the pencil) and
// «Save» shows only once something changed: one save keeps the picture (/looks/v1) and then the @ and the line (/catalog/v1/me/profile).
import { useEffect, useRef, useState } from "react";
import { Button, Field, GlassObject, Icon } from "../../design-system/components";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { profileRefusalOf, type MyProfile as Profile, type MyProfileApi, type MyProfileRead } from "./myProfileApi";
import { InvitePanel, inviteGoals, isInviteGoal } from "../looks/InvitePanel";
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
  api: LooksApi; me: LooksMe; /** The @ the invite link carries. */ inviteHandle: string | null;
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
  // The name and the line are written where they show: the pencil turns each into its field.
  const [editName, setEditName] = useState(false);
  const [editLine, setEditLine] = useState(false);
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
    : xName ? { text: "Your X username. It can't be changed." }
    : coolingUntil ? { text: `You can change it again on ${day(coolingUntil)}.` }
    : badShape ? { text: "Letters, numbers, dots or _", tone: "bad" }
    : !changed ? { text: "Your numbers never change. The name can, once every 30 days." }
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
        setEditName(false); setEditLine(false);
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

  const shown = handleParts(shaped ? next : current);
  const said = draft?.problem ?? problem;
  return (
    <GlassObject size={look ? "large" : "medium"} labelledBy="bgmp-title" onClose={onClose}>
      <div className="bgmp" data-plain={look ? undefined : ""}>
        <header className="bgmp-head" data-dirty={dirty || said ? "" : undefined}>
          <h2 id="bgmp-title">My profile</h2>
          {said ? <p className="bgo-error" role="alert">{said}</p> : dirty && <p>Unsaved changes</p>}
          {dirty && <Button variant="primary" size={36} disabled={!canSave} onClick={() => { void save(); }}>Save</Button>}
        </header>
        <div className="bgmp-me">
          {look && draft ? <ProfileLook layers={draft.layers} size={380} label="Your picture" className="bgl-editor-look" />
            : <span className="bgmp-letter" aria-hidden="true">{current.slice(0, 1)}</span>}
          {editName ? <>
            <label className="bg-field bgmp-handle">
              <span>@</span>
              <input aria-label="Name" autoFocus size={Math.max(name.length, 1)} value={useX && xOffer ? xOffer : name} disabled={locked || useX} maxLength={20 - own.digits.length} autoCapitalize="none" autoComplete="off" spellCheck={false}
                onChange={(event) => setName(event.target.value)} />
              {!useX && own.digits && <span className="bgmp-digits" aria-label="Your 4 numbers">{own.digits}</span>}
              {hint.tone === "ok" && <span className="bgmp-hint" data-tone="ok"><Icon name="check" /></span>}
            </label>
            <p className="bgmp-hint" data-tone={hint.tone} role={hint.tone === "bad" ? "alert" : undefined}>{hint.text}</p>
          </> : <div className="bgmp-name">
            <b>{shown.name || shown.digits}</b>
            {!xName && <Button variant="bare" size={36} icon="edit" label="Edit name" onClick={() => setEditName(true)} />}
          </div>}
          <div className="bgmp-id">
            <span className="bgmp-at" title={xName ? "Your X username. It can't be changed." : undefined}>@{shown.name}{shown.digits}</span>
            <PlanTags plan={plan} />
          </div>
          {editLine ? <Field label="Line" autoFocus value={line} onChange={setLine} placeholder="What you do, where" maxLength={LINE_MAX} style={{ width: "100%" }} />
            : <div className="bgmp-line">
              <small data-empty={nextLine ? undefined : ""}>{nextLine || "Add a line"}</small>
              <Button variant="bare" size={36} icon="edit" label="Edit line" onClick={() => setEditLine(true)} />
            </div>}
          {editName && xOffer && !coolingUntil && !profile?.held && <Button size={36} variant="ghost" aria-pressed={useX} onClick={() => setUseX((on) => !on)}>{useX ? `Keep @${current}` : `Use your X username @${xOffer}`}</Button>}
          {editName && !xConnected && !xOffer && onConnectX && <div className="bgmp-x">
            <p><b>Connect with X to get your real @</b><br />Your X username, without numbers</p>
            <Button size={36} variant="primary" aria-label="Connect with X" onClick={onConnectX}>Connect with<Icon name="xlogo" /></Button>
          </div>}
          {profile && !profile.held && <Button icon="grid" onClick={() => onOpenGallery(profile.handle)}>Open public gallery</Button>}
        </div>
        {look && draft && <div className="bgmp-side">
          <div className="bgmp-pieces"><LookPieces me={look.me} draft={draft} rows goals={look.me.locked.filter((goal) => !isInviteGoal(goal))} /></div>
          {look.me.invite && look.inviteHandle && <InvitePanel invite={look.me.invite} handle={look.inviteHandle} goals={inviteGoals(look.me.locked)} />}
        </div>}
      </div>
    </GlassObject>
  );
}
