// Ola 4 · W5: the Edit profile object, ported as it is from Studio (Ola45.tsx `EditProfile`, variant A approved: the link
// field). The profile link is the @: the account's X username when X is connected, any other ends in 4 numbers (owner's
// decision D8). It is checked while it is written and can change once every 30 days.
import { useEffect, useRef, useState } from "react";
import { Button, Field, GlassObject, Icon } from "../../design-system/components";
import { defaultIdempotencyKey } from "../library/catalog/catalogIdempotencyKey";
import { profileRefusalOf, type MyProfile, type MyProfileApi, type MyProfileRead } from "./myProfileApi";
import type { ProfileImageUpload } from "./profileImageUpload";
import "../../components/objects.css";
import "./profile.css";

/** The shape of an @ (the server's own rule): 3–20 of a–z, 0–9, dot and _, no dot at the ends and no two dots together. */
const HANDLE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;
const FOUR_NUMBERS = /[0-9]{4}$/;
const CHECK_DELAY_MS = 400;
const LINE_MAX = 80;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
type Check = { handle: string; result: "free" | "taken" | "shape" };

export function EditProfileObject({ api, read, xConnected, onSaved, onStale, onConnectX, onClose, photos, onPhotoSaved }: {
  api: MyProfileApi; read: MyProfileRead; /** The account signs in with X: its @ may be its X username. */ xConnected: boolean;
  onSaved: (profile: MyProfile, etag?: string) => void; /** The profile changed somewhere else: it has to be read again. */ onStale: () => void;
  photos?: ProfileImageUpload | null; onPhotoSaved?: () => void;
  /** Absent, the invitation to connect X is not shown. */ onConnectX?: () => void; onClose: () => void;
}) {
  const { profile } = read;
  const current = profile?.handle ?? read.suggestion;
  const [handle, setHandle] = useState(current);
  const [line, setLine] = useState(profile?.line ?? "");
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoWait, setPhotoWait] = useState(false);
  const [photoProblem, setPhotoProblem] = useState<string | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const photoUpload = useRef<AbortController | null>(null);
  // A retry of the same save repeats its key.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const clean = handle.trim().replace(/^@/, "").toLowerCase();
  const changed = clean !== current;
  const coolingUntil = profile?.handleChangeAvailableAt && Date.parse(profile.handleChangeAvailableAt) > Date.now() ? profile.handleChangeAvailableAt : null;
  const locked = Boolean(coolingUntil || profile?.held);
  const shaped = HANDLE.test(clean) && !clean.includes("..") && (xConnected || FOUR_NUMBERS.test(clean));
  const known = check?.handle === clean ? check.result : null;
  const imageId = profile?.image?.imageId;

  useEffect(() => {
    if (!photos || !imageId || photoUpload.current) return;
    const abort = new AbortController();
    void photos.load(abort.signal).then((blob) => {
      if (!abort.signal.aborted && !photoUpload.current) setPhoto(blob);
    }, () => {});
    return () => abort.abort();
  }, [photos, imageId]);
  useEffect(() => () => photoUpload.current?.abort(), []);
  useEffect(() => {
    if (!photo) return;
    const url = URL.createObjectURL(photo);
    setPhotoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  async function changePhoto(file: File) {
    if (!photos || photoUpload.current || busy) return;
    const abort = new AbortController();
    photoUpload.current = abort;
    setPhotoBusy(true);
    setPhotoProblem(null);
    try {
      const { preview } = await photos.upload(file, { signal: abort.signal, onWait: (ms) => setPhotoWait(ms > 0) });
      if (!abort.signal.aborted) {
        setPhoto(preview);
        onPhotoSaved?.();
      }
    } catch {
      if (!abort.signal.aborted) setPhotoProblem("Couldn't change your photo. Try again.");
    } finally {
      photoUpload.current = null;
      if (!abort.signal.aborted) { setPhotoBusy(false); setPhotoWait(false); }
    }
  }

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
    : badShape ? { text: xConnected ? "Letters, numbers, dots or _" : "Letters, numbers, dots or _, then your 4 numbers", tone: "bad" }
    : !changed ? { text: "Your link today" }
    : known === "taken" ? { text: "Taken", tone: "bad" }
    : known === "free" ? { text: "Available", tone: "ok" }
    : { text: "Checking…" };
  const nextLine = line.trim();
  const lineChanged = nextLine !== (profile?.line ?? "");
  const canSave = !busy && !photoBusy && !badShape && known !== "taken" && (!profile || changed || lineChanged);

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
      <div className="bgp-face">{photoUrl ? <img src={photoUrl} alt="Profile photo" /> : <span aria-hidden="true">{current.slice(0, 1)}</span>}</div>
      <div className="bgp-center">
        <Button variant="ghost" disabled={!photos || busy || photoBusy} onClick={() => photoInput.current?.click()}>
          {photoWait ? "Waiting to retry…" : photoBusy ? "Uploading…" : photos ? "Change photo" : "Change photo · Coming soon"}
        </Button>
        <input ref={photoInput} type="file" hidden accept="image/*" aria-label="Choose profile photo" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void changePhoto(file);
        }} />
      </div>
      {photoProblem && <p className="bgo-note" role="alert">{photoProblem}</p>}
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
