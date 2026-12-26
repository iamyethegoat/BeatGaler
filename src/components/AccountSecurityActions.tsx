import { useEffect, useState } from "react";
import { Button, Row } from "../design-system/components";
import {
  deleteBeatGalerAccount, exportBeatGalerAccount, listBeatGalerSessions, regenerateMfaRecoveryCodes, revokeAllBeatGalerSessions,
  revokeBeatGalerSession,
} from "../features/auth/accountApi";
import type { BeatGalerAccount, BeatGalerSessionInfo } from "../features/auth/accountTypes";
import MfaRecoveryCodes from "./MfaRecoveryCodes";
import type { CurrentPlan } from "../features/billing/billingPresentation";
import type { AccountSettings } from "./SettingsAccount";
import { FormActions, FormBlock, FormNote, IdentityFields, PlaceStatus, SettingsField } from "./settingsParts";
import { saveBlobWithBrowser } from "../lib/saveBlob";

const when = (iso?: string | null) => iso ? new Date(iso).toLocaleString() : "never";
// The server names each session after its browser once that browser has opened the app.
const sessionName = (session: BeatGalerSessionInfo) => session.client_name ?? "Web browser";

// The rows of Account that act on the whole account: sessions (listed on demand), recovery codes, data export and deletion
// (immediate: 0117_account_close.sql says what ends and what stays, and the form tells it). Each asks for the identity check inside its own form.
export default function AccountSecurityActions({ model: m, account, plan }: { model: AccountSettings; account: BeatGalerAccount; plan: CurrentPlan | null }) {
  const [sessions, setSessions] = useState<BeatGalerSessionInfo[] | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [typedName, setTypedName] = useState("");
  const { busy } = m;
  const sessionsOpen = m.openForm === "sessions";
  const others = (sessions ?? []).filter(session => !session.current);
  const name = `@${account.username}`;
  // Without the plan at hand, the line about paying is shown: better said twice than missed.
  const paying = !plan || !!plan.access?.commercialAccessPlanId;
  const identity = account.has_password && <IdentityFields code={!!account.mfa_enabled} value={m.identity} onChange={m.setIdentity} />;

  const loadSessions = async () => setSessions(await listBeatGalerSessions());
  useEffect(() => {
    if (sessionsOpen) void m.run("sessions", loadSessions).finally(() => setSessions(now => now ?? []));
    else setSessions(null);
  }, [sessionsOpen]);

  const revoke = (session: BeatGalerSessionInfo) => m.run("sessions", async () => {
    // Signing out this session ends it here too: the app returns to the sign-in page.
    if ((await revokeBeatGalerSession(session.id)).current_revoked) return;
    await loadSessions();
    return "Session signed out.";
  });
  const revokeOthers = () => m.run("sessions", async () => {
    let count = 0;
    try { for (const session of others) { await revokeBeatGalerSession(session.id); count += 1; } }
    finally { await loadSessions(); }
    return `${count} other session${count === 1 ? "" : "s"} signed out.`;
  });
  const exportData = () => m.run("export", async () => {
    const data = await exportBeatGalerAccount(await m.permit());
    const day = String(data.exported_at || "").slice(0, 10) || "now";
    saveBlobWithBrowser(new Blob([`${JSON.stringify(data.export, null, 2)}\n`], { type: "application/json" }), `beatgaler-account-export-${day}.json`);
    m.closeForm();
    return "Account data downloaded.";
  });
  const regenerate = () => m.run("codes", async () => {
    const next = await regenerateMfaRecoveryCodes(await m.permit());
    if (!next.length) throw new Error("No recovery codes were returned. Try again.");
    setCodes(next);
    m.closeForm();
  });
  const deleteAccount = () => m.run("delete", async () => {
    if (!account.has_password && typedName.trim().replace(/^@/, "").toLowerCase() !== account.username.toLowerCase()) throw new Error(`Type ${name} to confirm.`);
    await deleteBeatGalerAccount(await m.permit());
  });

  return <>
    <div data-settings-sessions="">
      <Row hover={false} title="Sessions"
        end={<Button size={36} aria-expanded={sessionsOpen} onClick={() => m.toggle("sessions")}>Manage sessions</Button>} />
      {sessionsOpen && <>
        {sessions === null && <Row hover={false} title="Loading…" />}
        {(sessions ?? []).map(session => <div key={session.id} data-session-id={session.id}>
          <Row hover={false} title={<>{sessionName(session)}{session.current && <em className="bgst-tag">This device</em>}</>}
            note={`Signed in ${when(session.created_at)} · Last active ${when(session.last_seen_at)}`}
            end={<Button size={36} disabled={busy} onClick={() => void revoke(session)}>Sign out</Button>} />
        </div>)}
        {!!sessions?.length && <FormBlock name="sessions">
          <FormActions>
            {others.length > 0 && <Button size={36} disabled={busy} onClick={() => void revokeOthers()}>Sign out other sessions</Button>}
            <Button size={36} variant="danger" disabled={busy} onClick={() => void m.run("sessions", async () => { await revokeAllBeatGalerSessions(); })}>Sign out everywhere</Button>
          </FormActions>
        </FormBlock>}
      </>}
      <PlaceStatus status={m.status} place="sessions" />
    </div>

    <div data-settings-account-data="">
      {account.mfa_enabled && <>
        <Row hover={false} title="Recovery codes"
          end={<Button size={36} disabled={!!codes} aria-expanded={m.openForm === "codes"} onClick={() => m.toggle("codes")}>Regenerate</Button>} />
        {m.openForm === "codes" && <FormBlock name="codes">
          <FormNote>The previous codes stop working.</FormNote>
          {identity}
          <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void regenerate()}>Regenerate codes</Button></FormActions>
        </FormBlock>}
        {codes && <MfaRecoveryCodes codes={codes} onDone={() => setCodes(null)} />}
        <PlaceStatus status={m.status} place="codes" />
      </>}

      {/* With a password the identity check opens under the row; without one the provider asks. */}
      <Row hover={false} title="Export data"
        end={<Button size={36} disabled={busy} aria-expanded={m.openForm === "export"} onClick={() => account.has_password ? m.toggle("export") : void exportData()}>Export</Button>} />
      {m.openForm === "export" && <FormBlock name="export">
        {identity}
        <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void exportData()}>Download</Button></FormActions>
      </FormBlock>}
      <PlaceStatus status={m.status} place="export" />

      <Row hover={false} title="Delete account"
        end={<Button size={36} variant="danger" disabled={busy} aria-expanded={m.openForm === "delete"} onClick={() => { setTypedName(""); m.toggle("delete"); }}>Delete</Button>} />
      {m.openForm === "delete" && <FormBlock name="delete">
        <FormNote tone="warn">You lose your beats, folders, links and profile right away. This can't be undone. Download what you want to keep first.</FormNote>
        {paying && <FormNote>Your paid plan ends now: no more charges, no refund for the time left.</FormNote>}
        <FormNote>We keep your {account.email && "email, "}username, payment records and stored files. Copies other people saved stay with them.{account.email && " You can't sign up again with this email."}</FormNote>
        {/* With a password it confirms; without one, the name, and then the provider asks. */}
        {identity || <SettingsField placeholder={`Type ${name}`} value={typedName} onChange={setTypedName} autoComplete="off" />}
        <FormActions>
          <Button size={36} variant="confirm" disabled={busy} onClick={() => void deleteAccount()}>Delete my account</Button>
          <Button size={36} disabled={busy} onClick={() => m.toggle("delete")}>Cancel</Button>
        </FormActions>
      </FormBlock>}
      <PlaceStatus status={m.status} place="delete" />
    </div>
  </>;
}
