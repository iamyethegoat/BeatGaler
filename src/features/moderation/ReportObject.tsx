import { useRef, useState } from "react";
import { Button, Field, GlassObject, Icon, List, Row, Switch } from "../../design-system/components";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import { evidenceFrom, REASONS, type SubmitReport, type ReportInput, type ReportReason, type ReportTarget } from "./reportForm";
import "./moderation.css";

export interface ReportSubject {
  title: string;
  image?: string | null;
  note?: string;
}

export function ReportObject({ api, target, subject, signedIn, onLogin, onClose }: {
  api: { report: SubmitReport };
  target: ReportTarget;
  subject: ReportSubject;
  signedIn: boolean;
  onLogin: (method: "x" | "email") => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState<ReportReason>("COPYRIGHT");
  const [sworn, setSworn] = useState(false);
  const [details, setDetails] = useState("");
  const [links, setLinks] = useState([""]);
  const [state, setState] = useState<"ready" | "sending" | "sent" | "login" | "verify">("ready");
  const [problem, setProblem] = useState<string | null>(null);
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const sending = useRef(false);
  const copyright = reason === "COPYRIGHT";

  async function submit() {
    if (sending.current || (copyright && !sworn)) return;
    const evidence = evidenceFrom(copyright ? links : []);
    if (!evidence) { setProblem("Use a shorter link starting with https://."); return; }
    const input: ReportInput = { target, reason, details: details.trim(), evidence, sworn: copyright && sworn };
    const body = JSON.stringify(input);
    if (attempt.current?.body !== body) attempt.current = { body, key: defaultIdempotencyKey() };
    sending.current = true;
    setState("sending");
    setProblem(null);
    try {
      await api.report(input, attempt.current.key);
      setState("sent");
    } catch (error) {
      const refusal = error as { status?: number; code?: string; detail?: { reason?: string } } | null;
      if (refusal?.status === 401) setState("login");
      else if (refusal?.code === "EMAIL_NOT_VERIFIED") setState("verify");
      else {
        const swornRequired = refusal?.code === "SWORN_REQUIRED" || refusal?.detail?.reason === "SWORN_REQUIRED";
        setState("ready");
        if (swornRequired) setSworn(false);
        setProblem(refusal?.status === 429 ? "You've reached the report limit. Try again later."
          : swornRequired ? "Confirm you own the work or are authorized to act for its owner."
          : refusal?.detail?.reason === "OWN_CONTENT" ? "You can't report your own content."
          : refusal?.status === 404 ? "This content is no longer available." : "Couldn't send your report. Try again.");
      }
    } finally {
      sending.current = false;
    }
  }

  if (state === "sent") return (
    <GlassObject size="small" title="Thanks. We'll review it." onClose={onClose}>
      <p className="bgr-text">We'll email you when we decide. The owner never sees who reported.</p>
      <Button className="bgo-wide" variant="primary" size={48} onClick={onClose}>Done</Button>
    </GlassObject>
  );
  if (!signedIn || state === "login") return (
    <GlassObject size="small" title="Log in to report" onClose={onClose}>
      <p className="bgr-text">Reports come from accounts with a verified email, so we can answer you.</p>
      <Button className="bgo-wide" variant="primary" size={48} label="Continue with X" onClick={() => onLogin("x")}>Continue with<Icon name="xlogo" /></Button>
      <Button className="bgo-wide" size={48} onClick={() => onLogin("email")}>Continue with email</Button>
      {signedIn && <Button variant="bare" onClick={() => setState("ready")}>Try again</Button>}
    </GlassObject>
  );
  if (state === "verify") return (
    <GlassObject size="small" title="Verify your email to report" onClose={onClose}>
      <p className="bgr-text">Verify your email in your BeatGaler account, then try again.</p>
      <Button className="bgo-wide" variant="primary" size={48} onClick={() => setState("ready")}>Try again</Button>
    </GlassObject>
  );
  return (
    <GlassObject size="medium" title="Report" onClose={onClose}>
      <List style={{ marginBottom: 12 }}><Row hover={false} {...subject} /></List>
      <span className="bgo-question">Why?</span>
      <div className="bgr-reasons">{REASONS.map(([value, name]) => (
        <Button key={value} size={36} variant={reason === value ? "primary" : "normal"} aria-pressed={reason === value}
          onClick={() => { setReason(value); setSworn(false); setProblem(null); }}>{name}</Button>
      ))}</div>
      <div className="bgo-answers">
        {copyright && <>
          <span className="bgo-question">Links to the original (optional)</span>
          {links.map((link, index) => <Field key={index} label={`Link ${index + 1}`} icon="link" inputMode="url" placeholder="https://" value={link}
            onChange={(value) => setLinks((list) => list.map((item, at) => at === index ? value : item))} style={{ width: "100%" }} />)}
          {links.length < 5 && <div><Button variant="ghost" icon="plus" onClick={() => setLinks((list) => [...list, ""])}>link</Button></div>}
          <List><Row hover={false} title="I own this work or I'm authorized to act for its owner" note="A false claim can close your account"
            end={<Switch label="I own this work" checked={sworn} onChange={setSworn} />} /></List>
        </>}
        <label className="bg-field bgo-area"><textarea aria-label="Details" placeholder="Add details (optional)" value={details} maxLength={2000}
          onChange={(event) => setDetails(event.target.value)} /></label>
      </div>
      <Button className="bgo-wide" variant="primary" size={48} disabled={state === "sending" || (copyright && !sworn)}
        onClick={() => void submit()}>{state === "sending" ? "Submitting…" : "Submit"}</Button>
      {problem && <p className="bgo-note" role="alert">{problem}</p>}
    </GlassObject>
  );
}
