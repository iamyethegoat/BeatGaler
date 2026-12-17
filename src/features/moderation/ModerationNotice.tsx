import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, Field, GlassObject, List, Row } from "../../design-system/components";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../library/catalog/catalogIdempotencyKey";
import { evidenceFrom, REASONS, type AppealResult, type ModerationHold, type ReportApi } from "./reportApi";
import type { ReportSubject } from "./ReportObject";
import "./moderation.css";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function hiddenAfter(hold: ModerationHold, fromOthers = false) {
  const reason = REASONS.find(([value]) => value === hold.reason)?.[1].toLowerCase();
  const hidden = fromOthers || !reason ? "Hidden from others" : "Hidden";
  return reason ? `${hidden} after a ${reason} report` : hidden;
}

function canAppeal(hold: ModerationHold) {
  return hold.reportId && !hold.appeal && hold.appealUntil && Date.parse(hold.appealUntil) > Date.now();
}

function appealStatus(hold: ModerationHold) {
  if (hold.appeal) {
    if (hold.appeal.state === "OPEN") return "Appeal sent";
    return hold.appeal.state === "UPHELD" ? "Appeal upheld" : "Appeal rejected";
  }
  if (canAppeal(hold) && hold.appealUntil) return `You can appeal until ${day(hold.appealUntil)}`;
  return hold.reportId ? "The appeal window has closed" : null;
}

export function ModerationNotice({ hold, onAppeal, inbox }: {
  hold: ModerationHold;
  onAppeal: () => void;
  inbox?: ReportSubject;
}) {
  const note = [hiddenAfter(hold), !inbox && day(hold.since), !inbox && "Only you can see and play it"].filter(Boolean).join(" · ");
  const status = appealStatus(hold);
  const end = canAppeal(hold) ? <Button size={36} onClick={onAppeal}>Appeal</Button> : undefined;
  if (inbox) return <Row image={inbox.image} title={<span style={{ fontWeight: 500 }}><b>{inbox.title}</b> is hidden from others</span>}
    note={[note, status].filter(Boolean).join(" · ")} end={end} />;
  return <List style={{ marginBottom: 16 }}>
    <Row hover={false} title={<span className="o45-hint" data-tone="bad">Hidden from others</span>}
      note={<>{note}{status && <><br />{status}</>}</>} end={end} />
  </List>;
}

export function AppealObject({ api, hold, subject, onResult, onClose }: {
  api: Pick<ReportApi, "appeal">;
  hold: ModerationHold;
  subject: ReportSubject;
  onResult: (result: AppealResult) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [terminal, setTerminal] = useState(false);
  const sending = useRef(false);
  const attempt = useRef<{ body: string; key: string } | null>(null);

  async function submit() {
    if (!hold.reportId || !text.trim() || sending.current || terminal) return;
    if (!canAppeal(hold)) { setTerminal(true); setProblem("The appeal window has closed."); return; }
    const evidence = evidenceFrom([link]);
    if (!evidence) { setProblem("Enter a valid HTTPS link."); return; }
    const input = { statement: text.trim(), evidence };
    const body = JSON.stringify(input);
    if (attempt.current?.body !== body) attempt.current = { body, key: defaultIdempotencyKey() };
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      onResult(await api.appeal(hold.reportId, input, attempt.current.key));
    } catch (error) {
      const refusal = error instanceof CatalogApiError ? error : null;
      const already = refusal?.code === "APPEAL_EXISTS";
      const expired = refusal?.code === "APPEAL_WINDOW_CLOSED";
      const missing = refusal?.status === 404;
      setTerminal(already || expired || missing);
      setProblem(already ? "This report already has an appeal." : expired ? "The appeal window has closed."
        : missing ? "This report is no longer available." : "Couldn't send your appeal. Try again.");
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  return (
    <GlassObject size="medium" title="Appeal" onClose={onClose}>
      <List style={{ marginBottom: 12 }}><Row hover={false} image={subject.image} title={subject.title} note={`${hiddenAfter(hold, true)} · ${day(hold.since)}`} /></List>
      <div className="o45-stack">
        <span className="o45-label">Why should it come back?</span>
        <label className="bg-field o45-area"><textarea aria-label="Your answer" placeholder="Tell us what the report gets wrong" value={text} maxLength={2000}
          onChange={(event) => setText(event.target.value)} /></label>
        <Field label="Link" icon="link" inputMode="url" placeholder="A link that proves it (optional)" value={link} onChange={setLink} style={{ width: "100%" }} />
      </div>
      <Button className="vx-wide" variant="primary" size={48} disabled={busy || terminal || !text.trim()}
        onClick={() => void submit()}>{busy ? "Sending…" : "Send appeal"}</Button>
      <p className="vx-note">One appeal per report, within 30 days. We'll email you the answer.</p>
      {problem && <p className="vx-note" role="alert">{problem}</p>}
    </GlassObject>
  );
}

export function ModerationInbox({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return <GlassObject size="medium" title="Inbox" onClose={onClose}><List>{children}</List></GlassObject>;
}
