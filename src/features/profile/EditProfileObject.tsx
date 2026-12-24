// Ola 4 · W5: the Edit profile object, ported as it is from Studio (Ola45.tsx `EditProfile`, variant A approved: the link
// field). The profile link is the @: the account's X username when X is connected, any other ends in 4 numbers (owner's
// decision D8). It is checked while it is written and can change once every 30 days.
import { useEffect, useRef, useState } from "react";
import { Button, Field, GlassObject, Icon } from "../../design-system/components";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { profileRefusalOf, type MyProfile, type MyProfileApi, type MyProfileRead } from "./myProfileApi";
import { Soon } from "../comingSoon";
import { ProfileLook } from "../looks/ProfileLook";
import type { LookLayer } from "../looks/looksApi";
import "../../components/objects.css";
import "./profile.css";

/** The shape of an @ (the server's own rule): 3–20 of a–z, 0–9, dot and _, no dot at the ends and no two dots together. */
const HANDLE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const FOUR_NUMBERS = /[0-9]{4}$/;
const CHECK_DELAY_MS = 400;
const LINE_MAX = 80;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
type Check = { handle: string; result: "free" | "taken" | "shape" };

export function EditProfileObject({ api, read, xConnected, onSaved, onStale, onConnectX, onClose, picture }: {
  api: MyProfileApi; read: MyProfileRead; /** The account signs in with X: its @ may be its X username. */ xConnected: boolean;
  onSaved: (profile: MyProfile, etag?: string) => void; /** The profile changed somewhere else: it has to be read again. */ onStale: () => void;
  /** Absent, the invitation to connect X is not shown. */ onConnectX?: () => void; onClose: () => void;
  /** Ola 8: the BeatGaler picture in place of the letter, and its editor. Absent, the picture stays «Coming soon». */
  picture?: { layers: readonly LookLayer[]; onEdit: () => void } | null;
}) {
  const { profile } = read;
  const current = profile?.handle ?? read.suggestion;
  const [handle, setHandle] = useState(current);
  const [line, setLine] = useState(profile?.line ?? "");
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPictureNotice, setShowPictureNotice] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A retry of the same save repeats its key.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const clean = handle.trim().replace(/^@/, "").toLowerCase();
  const changed = clean !== current;
  const coolingUntil = profile?.handleChangeAvailableAt && Date.parse(profile.handleChangeAvailableAt) > Date.now() ? profile.handleChangeAvailableAt : null;
  const locked = Boolean(coolingUntil || profile?.held);
  const wellFormed = HANDLE.test(clean) && !clean.includes("..");
  // With X the server says whether an @ without numbers is this account's X username.
  const shaped = wellFormed && (xConnected || FOUR_NUMBERS.test(clean));
  const known = check?.handle === clean ? check.result : null;
  useEffect(() => {
    if (!changed || !shaped) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      api.checkHandle(clean, abort.signal).then(
        ({ available }) => setCheck({ handle: clean, result: available ? "free" : "taken" }),
        (error) => { if (!abort.signal.aborted && ["digits", "format"].includes(profileRefusalOf(error).kind)) setCheck({ handle: clean, result: "shape" }); });
    }, CHECK_DELAY_MS);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [api, clean, changed, shaped]);

  const badShape = changed && (!shaped || known === "shape");
  const hint: { text: string; tone?: "ok" | "bad" } =
    profile?.held ? { text: "Hidden from others after a report. Its link can't change now." }
    : coolingUntil ? { text: `You can change it again on ${day(coolingUntil)}.` }
    : badShape ? { text: !xConnected ? "Letters, numbers, dots or _, then your 4 numbers"
      : wellFormed ? "Add 4 numbers at the end. Only your X username goes without them." : "Letters, numbers, dots or _", tone: "bad" }
    : !changed ? { text: "Your link today" }
    : known === "taken" ? { text: "Taken", tone: "bad" }
    : known === "free" ? { text: "Available", tone: "ok" }
    : { text: "Checking…" };
  const nextLine = line.trim();
  const lineChanged = nextLine !== (profile?.line ?? "");
  const canSave = !busy && !badShape && known !== "taken" && (!profile || changed || lineChanged);

  const save = async () => {
    const patch = { ...(changed || !profile ? { handle: clean } : {}), ...(lineChanged ? { line: nextLine } : {}) };
    const body = JSON.stringify([patch, read.etag ?? profile?.version ?? null]);
    if (attempt.current?.body !== body) attempt.current = { body, key: defaultIdempotencyKey() };
    setBusy(true); setProblem(null);
    try {
      const saved = await api.putMine(patch, { idempotencyKey: attempt.current.key, expectedVersion: profile?.version ?? null, etag: read.etag });
      onSaved(saved.profile, "etag" in saved ? saved.etag : undefined);
    } catch (error) {
      const refusal = profileRefusalOf(error);
      if (refusal.kind === "taken") setCheck({ handle: clean, result: "taken" });
      else if (refusal.kind === "digits" || refusal.kind === "format") setCheck({ handle: clean, result: "shape" });
      else if (refusal.kind === "changed") { onStale(); setProblem("Your profile changed. Try again."); }
      else setProblem(refusal.kind === "cooldown" ? `You can change your @ again${refusal.retryAt ? ` on ${day(refusal.retryAt)}` : " in a few days"}.`
        : refusal.kind === "held" ? "Your profile is hidden after a report, so its link can't change now."
        : refusal.kind === "line" ? "That line can't be used." : "Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <GlassObject size="small" title="Edit profile" onClose={onClose}>
      <div className="bgp-face">{picture ? <ProfileLook layers={picture.layers} size={96} label="Your picture" /> : <span aria-hidden="true">{current.slice(0, 1)}</span>}</div>
      <div className="bgp-center">
        {picture ? <Button variant="ghost" onClick={picture.onEdit}>Edit profile picture</Button> : <Soon open={showPictureNotice}>
          <Button variant="ghost" aria-expanded={showPictureNotice} onClick={() => setShowPictureNotice(open => !open)}>Edit profile picture</Button>
        </Soon>}
      </div>
      <div className="bgp-stack">
        <span className="bgp-label">Profile link</span>
        <label className="bg-field bgp-link">
          <span>beatgaler.com/</span>
          <input aria-label="Profile link" value={handle} disabled={locked} maxLength={21} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(event) => setHandle(event.target.value)} />
          {hint.tone === "ok" && <span className="bgp-hint" data-tone="ok"><Icon name="check" /></span>}
        </label>
        <p className="bgp-hint" data-tone={hint.tone} role={hint.tone === "bad" ? "alert" : undefined}>{hint.text}</p>
        {!xConnected && onConnectX && <div className="bgp-x">
          <p><b>Connect with X to get your real @</b><br />Your X username, without numbers</p>
          <Button size={36} variant="primary" aria-label="Connect with X" onClick={onConnectX}>Connect with<Icon name="xlogo" /></Button>
        </div>}
        <span className="bgp-label">Line</span>
        <Field label="Line" value={line} onChange={setLine} placeholder="What you do, where" maxLength={LINE_MAX} style={{ width: "100%" }} />
      </div>
      <Button className="bgo-wide" variant="primary" size={48} disabled={!canSave} onClick={() => { void save(); }}>Save</Button>
      <p className="bgo-note" role={problem ? "alert" : undefined}>{problem ?? "You can change your @ once every 30 days."}</p>
    </GlassObject>
  );
}
