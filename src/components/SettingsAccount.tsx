// Settings → Account: who you are, how you sign in (X, email, password, two-step verification), your plan, your sessions and your data.
// Each row has at most one action; what an action needs (fields, identity check, consequences) opens under its row, one form at a time.
// `useAccountSettings` keeps the account and its forms while Settings is open, so changing pane does not lose them.
import { useEffect, useState } from "react";
import { Button, Icon, List, Row, Switch } from "../design-system/components";
import {
  beginMfaSetup, changeBeatGalerPassword, confirmBeatGalerEmailChange, disableMfa, disconnectOAuthProvider, enableMfa,
  getBeatGalerAccountInfo, oauthBeatGalerAccount, reauthenticateBeatGalerPassword, reauthenticateBeatGalerProvider,
  resendBeatGalerEmailChange, startBeatGalerEmailChange,
} from "../features/auth/accountApi";
import type { BeatGalerAccount, OAuthProvider } from "../features/auth/accountTypes";
import { BetaLinks } from "../features/billing/BetaLinks";
import { planStatus } from "../features/billing/billingPresentation";
import { ProfileLook } from "../features/looks/ProfileLook";
import type { LookLayer } from "../features/looks/looksApi";
import { profileAddress } from "../features/profile/myProfileApi";
import type { Plans } from "../features/billing/usePlans";
import AccountSecurityActions from "./AccountSecurityActions";
import MfaRecoveryCodes from "./MfaRecoveryCodes";
import { FormActions, FormBlock, FormNote, FormStatus, IdentityFields, Pane, PlaceStatus, SettingsField } from "./settingsParts";

// The forms that open under a row (one at a time) and the places a result is shown.
export type AccountForm = "x" | "email" | "password" | "sessions" | "codes" | "export" | "delete";
type StatusPlace = AccountForm | "mfa";
const VALID_EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const digits = (value: string) => value.replace(/\D/g, "").slice(0, 6);
const NO_IDENTITY = { password: "", code: "" };

// A permit is single use and bound to this session: a stale or foreign one asks for a new identity check.
function actionError(error: any): string {
  const code = String(error?.code || "");
  if (code === "REAUTH_REQUIRED" || code === "REAUTH_SCOPE_DENIED") return "Confirm your identity again and retry.";
  if (code === "ACCOUNT_RETENTION_POLICY_REQUIRED") return "Account deletion is not available yet.";
  return String(error?.message || error);
}

export function useAccountSettings() {
  const [account, setAccount] = useState<BeatGalerAccount | null>(null);
  const [busy, setBusy] = useState(false);
  // One result for the whole pane, shown next to the form that asked: starting anything else replaces it.
  const [status, setStatusState] = useState<{ place: StatusPlace; message: string | null; error: string | null } | null>(null);
  // Loading the account is not a form: its failure must not replace, nor its success clear, a form's result.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openForm, setOpenForm] = useState<AccountForm | null>(null);
  // The identity check of the open form (current password and, with two-step verification, a code).
  const [identity, setIdentity] = useState(NO_IDENTITY);
  const [email, setEmail] = useState("");
  const [confirmEmail, setConfirmEmail] = useState("");
  const [emailChangePending, setEmailChangePending] = useState(false);
  const [emailChangeCode, setEmailChangeCode] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [mfaSecret, setMfaSecret] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [showDisableMfaConfirm, setShowDisableMfaConfirm] = useState(false);

  const refresh = async () => {
    try { const value = await getBeatGalerAccountInfo(); setAccount(value); setLoadError(null); }
    catch (e: any) { setLoadError(String(e?.message || e)); }
  };
  useEffect(() => { void refresh(); }, []);

  const setStatus = (place: StatusPlace | null, message: string | null = null, error: string | null = null) =>
    setStatusState(place && (message || error) ? { place, message, error } : null);
  // Opening or closing a form starts over: no old result, no typed identity left behind.
  const closeForm = () => { setOpenForm(null); setIdentity(NO_IDENTITY); };
  const toggle = (form: AccountForm) => { setOpenForm(now => now === form ? null : form); setIdentity(NO_IDENTITY); setStatus(null); };
  /** Runs an action of `place`: busy while it lasts, and its answer (or why it failed) shown there. */
  const run = async (place: StatusPlace, action: () => Promise<string | void>) => {
    setBusy(true); setStatus(null);
    try { setStatus(place, (await action()) || null); }
    catch (e: any) { setStatus(place, null, actionError(e)); }
    finally { setBusy(false); }
  };

  // A one-use permit: the current password (and 2nd factor) when the account has one, otherwise a connected provider.
  // A refusal names what to fix instead of "Reauthentication failed.".
  const permit = async (prefer: OAuthProvider = "x"): Promise<string> => {
    if (!account?.has_password) {
      const other: OAuthProvider = prefer === "x" ? "google" : "x";
      const provider = account?.providers?.[prefer]?.connected ? prefer : account?.providers?.[other]?.connected ? other : null;
      if (!provider) throw new Error("Add a usable sign-in method before changing providers.");
      return reauthenticateBeatGalerProvider(provider);
    }
    if (!identity.password) throw new Error("Enter your current password to confirm your identity.");
    if (account.mfa_enabled && !identity.code.trim()) throw new Error("Enter your authenticator or recovery code to confirm your identity.");
    try {
      const token = await reauthenticateBeatGalerPassword(identity.password, identity.code);
      setIdentity(NO_IDENTITY);
      return token;
    } catch (e: any) {
      if ([400, 401, 403].includes(Number(e?.status))) throw new Error(account.mfa_enabled ? "Your current password or authenticator code is incorrect." : "Your current password is incorrect.");
      throw e;
    }
  };

  const changeEmail = () => run("email", async () => {
    const next = email.trim().toLowerCase();
    if (!next) throw new Error("Enter your new email address.");
    if (!VALID_EMAIL.test(next)) throw new Error("Enter a valid email address.");
    if (next !== confirmEmail.trim().toLowerCase()) throw new Error("Email addresses do not match.");
    if (next === String(account?.email || "").trim().toLowerCase()) throw new Error("The new email must be different from the current email.");
    try { await startBeatGalerEmailChange(email, await permit("google")); }
    catch (e: any) {
      if (!["EMAIL_CHANGE_DELIVERY_FAILED", "EMAIL_CHANGE_DELIVERY_UNAVAILABLE"].includes(String(e?.code || ""))) throw e;
      setEmailChangePending(true);
      throw new Error("The change is pending, but the message was not delivered. Retry the confirmation message shortly.");
    }
    setEmailChangePending(true);
    return "Check the new address for a confirmation code. Your current email remains active until confirmation.";
  });
  const confirmEmailChange = () => run("email", async () => {
    if (!emailChangeCode.trim()) throw new Error("Enter the email confirmation code.");
    // An account that signs in with a provider has no password: its email comes with one, or it could not sign in with it.
    const first = !account?.has_password;
    if (first && newPassword.length < 8) throw new Error("Password must be at least 8 characters.");
    if (first && newPassword !== confirmPassword) throw new Error("Passwords do not match.");
    await confirmBeatGalerEmailChange(emailChangeCode.trim(), first ? newPassword : "");
    setEmailChangePending(false); setEmailChangeCode(""); setEmail(""); setConfirmEmail(""); setNewPassword(""); setConfirmPassword("");
    setAccount(null);
    return "Email updated. Sign in again with the new address.";
  });
  const resendEmailChange = () => run("email", async () => { await resendBeatGalerEmailChange(); return "A new confirmation message was requested."; });
  const restartEmailChange = () => { setEmailChangePending(false); setEmailChangeCode(""); setOpenForm("email"); setStatus(null); };

  const changePassword = () => run("password", async () => {
    if (account?.has_password && !currentPassword) throw new Error("Enter your current password.");
    if (newPassword.length < 8) throw new Error("New password must be at least 8 characters.");
    if (newPassword !== confirmPassword) throw new Error("New passwords do not match.");
    await changeBeatGalerPassword(currentPassword, newPassword, account?.has_password ? "" : await permit());
    setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
    await refresh();
    return "Password updated.";
  });

  const xAction = (connect: boolean) => run("x", async () => {
    const reauth = await permit();
    if (connect) await oauthBeatGalerAccount("x", true, reauth); else await disconnectOAuthProvider("x", reauth);
    closeForm();
    await refresh();
    return connect ? "X connected." : "X disconnected.";
  });

  const beginMfa = () => run("mfa", async () => { const result = await beginMfaSetup(); setMfaSecret(result.secret); setMfaCode(""); });
  const confirmMfa = () => run("mfa", async () => {
    if (!/^\d{6}$/.test(mfaCode.trim())) throw new Error("Enter the 6-digit code from your authenticator app.");
    const codes = await enableMfa(mfaCode);
    setMfaSecret(null); setRecoveryCodes(codes.length ? codes : null); setMfaCode("");
    await refresh();
    return "Two-step verification enabled.";
  });
  const turnOffMfa = () => run("mfa", async () => {
    if (!/^\d{6}$/.test(mfaCode.trim())) throw new Error("Enter the current 6-digit authenticator code.");
    await disableMfa(mfaCode);
    setMfaCode(""); setShowDisableMfaConfirm(false);
    await refresh();
    return "Two-step verification disabled.";
  });
  // The switch: on starts the setup (or leaves it), off asks for one current code. It rests while the new codes are on screen.
  const switchMfa = () => {
    if (busy || recoveryCodes) return;
    setStatus(null);
    if (account?.mfa_enabled) { setMfaCode(""); setShowDisableMfaConfirm(shown => !shown); }
    else if (mfaSecret) { setMfaSecret(null); setMfaCode(""); }
    else void beginMfa();
  };

  return {
    account, busy, status, loadError, openForm, toggle, closeForm, run, permit, identity, setIdentity,
    email, setEmail, confirmEmail, setConfirmEmail, emailChangePending, emailChangeCode, setEmailChangeCode,
    currentPassword, setCurrentPassword, newPassword, setNewPassword, confirmPassword, setConfirmPassword,
    mfaSecret, mfaCode, setMfaCode, recoveryCodes, setRecoveryCodes, showDisableMfaConfirm, setShowDisableMfaConfirm,
    changeEmail, confirmEmailChange, resendEmailChange, restartEmailChange, changePassword, xAction,
    confirmMfa, turnOffMfa, switchMfa,
  };
}
export type AccountSettings = ReturnType<typeof useAccountSettings>;

/** The owner's profile in Settings: its @, its picture (with the server's pictures) and the way to «My profile»; until it is made,
 *  to «Create profile», like the account menu. */
export interface SettingsProfile { handle: string; layers?: readonly LookLayer[]; needsProfile?: boolean; onOpen: () => void }

export const ProfileButton = ({ profile }: { profile: SettingsProfile }) => <Button size={36} onClick={profile.onOpen}>{profile.needsProfile ? "Create profile" : "My profile"}</Button>;

export function AccountPane({ model, plans, profile, onViewPlans, onLogOut }: {
  model: AccountSettings; plans: Plans; /** The owner's profile link, where the server has profiles. */ profile?: SettingsProfile;
  onViewPlans: () => void; /** Absent on a phone: «Log out» is a row of the profile page. */ onLogOut?: () => void;
}) {
  const m = model;
  const { account, busy } = m;
  const hasProvider = !!account?.providers?.google?.connected || !!account?.providers?.x?.connected;
  const canChangeCredentials = !!account?.has_password || hasProvider;
  const xConnected = !!account?.providers?.x?.connected;
  const emailOpen = m.openForm === "email" || m.emailChangePending;
  const identity = account?.has_password && <IdentityFields code={!!account.mfa_enabled} value={m.identity} onChange={m.setIdentity} />;
  const planStatusLines = plans.current ? planStatus(plans.current, plans.catalog) : [];
  // With a password the identity check opens under the row; without one the provider asks.
  const xClick = () => account?.has_password ? m.toggle("x") : void m.xAction(!xConnected);

  return (
    <Pane title="Account" footer={onLogOut && <Button icon="out" disabled={busy} onClick={onLogOut}>Log out</Button>}>
      <List>
        <Row hover={false}
          title={<span data-beatgaler-username-target="true">{profile ? `@${profile.handle}` : account?.official_username ? `@${account.username}` : (account?.username || "…")}</span>}
          note={xConnected ? "Connected with X" : undefined}
          end={xConnected
            ? <Button size={36} disabled={busy} aria-expanded={m.openForm === "x"} onClick={xClick}>Disconnect</Button>
            : <Button size={36} variant="primary" disabled={busy} title="Connect with X" aria-label="Connect with X" aria-expanded={m.openForm === "x"} onClick={xClick}>Connect with<Icon name="xlogo" /></Button>} />
        {m.openForm === "x" && <FormBlock name="x">
          {identity}
          <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void m.xAction(!xConnected)}>{xConnected ? "Disconnect X" : "Continue to X"}</Button></FormActions>
        </FormBlock>}
        <PlaceStatus status={m.status} place="x" />

        {profile && <Row hover={false} title={<span className="bgst-profile">{profile.layers?.length ? <ProfileLook layers={profile.layers} size={28} /> : null}Profile</span>}
          note={profileAddress(profile.handle)} end={<ProfileButton profile={profile} />} />}

        <Row hover={false} title="Email" note={account?.email || "Not connected"}
          end={<Button size={36} data-account-open="email" aria-expanded={emailOpen} onClick={() => m.toggle("email")}>{account && !account.email ? "Add email" : "Change"}</Button>} />
        {emailOpen && <FormBlock name="email">
          {!m.emailChangePending ? <>
            <SettingsField type="email" placeholder="New email" value={m.email} onChange={m.setEmail} autoComplete="off" />
            <SettingsField type="email" placeholder="Type new email again" value={m.confirmEmail} onChange={m.setConfirmEmail} autoComplete="off" />
            {identity || <FormNote>You will confirm your identity with {account?.providers?.google?.connected ? "Google" : "X"} first.</FormNote>}
            <FormActions><Button size={36} variant="primary" disabled={busy || !canChangeCredentials} onClick={() => void m.changeEmail()}>Send confirmation to new email</Button></FormActions>
          </> : <>
            <FormNote>Enter the code sent to {m.email}.</FormNote>
            <SettingsField placeholder="Email confirmation code" value={m.emailChangeCode} onChange={value => m.setEmailChangeCode(value.trim())} autoComplete="one-time-code" />
            {account && !account.has_password && <>
              <FormNote>Create a password to sign in with this email.</FormNote>
              <SettingsField type="password" placeholder="New password" value={m.newPassword} onChange={m.setNewPassword} autoComplete="new-password" />
              <SettingsField type="password" placeholder="Confirm new password" value={m.confirmPassword} onChange={m.setConfirmPassword} autoComplete="new-password" />
            </>}
            <FormActions>
              <Button size={36} variant="primary" disabled={busy} onClick={() => void m.confirmEmailChange()}>Confirm new email</Button>
              <Button size={36} disabled={busy} onClick={() => void m.resendEmailChange()}>Resend code</Button>
              <Button size={36} disabled={busy} onClick={m.restartEmailChange}>Start over</Button>
            </FormActions>
          </>}
        </FormBlock>}
        <PlaceStatus status={m.status} place="email" />

        <Row hover={false} title="Password"
          end={<Button size={36} data-account-open="password" aria-expanded={m.openForm === "password"} onClick={() => m.toggle("password")}>{account && !account.has_password ? "Set password" : "Change"}</Button>} />
        {m.openForm === "password" && <FormBlock name="password">
          {account?.has_password
            ? <SettingsField type="password" placeholder="Current password" value={m.currentPassword} onChange={m.setCurrentPassword} autoComplete="current-password" />
            : <FormNote>Needs a verified email. You will confirm your identity with {account?.providers?.x?.connected ? "X" : "Google"} first.</FormNote>}
          <SettingsField type="password" placeholder="New password" value={m.newPassword} onChange={m.setNewPassword} autoComplete="new-password" />
          <SettingsField type="password" placeholder="Confirm new password" value={m.confirmPassword} onChange={m.setConfirmPassword} autoComplete="new-password" />
          <FormActions><Button size={36} variant="primary" disabled={busy || !canChangeCredentials} onClick={() => void m.changePassword()}>{account?.has_password ? "Change password" : "Save password"}</Button></FormActions>
        </FormBlock>}
        <PlaceStatus status={m.status} place="password" />

        <Row hover={false} title="Two-step verification" note={m.recoveryCodes ? "Save your recovery codes to finish." : undefined}
          end={<Switch label="Two-step verification" checked={!!account?.mfa_enabled || !!m.mfaSecret} onChange={m.switchMfa} />} />
        {m.mfaSecret && <FormBlock name="mfa-setup">
          <FormNote>Add this secret to your authenticator app. You will be asked for its 6-digit code when you sign in with your password.</FormNote>
          <code className="bgst-secret">{m.mfaSecret}</code>
          <SettingsField inputMode="numeric" maxLength={6} placeholder="6-digit code" value={m.mfaCode} onChange={value => m.setMfaCode(digits(value))} autoComplete="one-time-code" />
          <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void m.confirmMfa()}>Confirm and enable</Button></FormActions>
        </FormBlock>}
        {m.recoveryCodes && <MfaRecoveryCodes codes={m.recoveryCodes} onDone={() => m.setRecoveryCodes(null)} />}
        {account?.mfa_enabled && !m.recoveryCodes && m.showDisableMfaConfirm && <FormBlock name="mfa-disable">
          <SettingsField autoFocus inputMode="numeric" maxLength={6} placeholder="6-digit authenticator code" value={m.mfaCode} onChange={value => m.setMfaCode(digits(value))} autoComplete="one-time-code" />
          <FormActions>
            <Button size={36} variant="confirm" disabled={busy} onClick={() => void m.turnOffMfa()}>Confirm disable</Button>
            <Button size={36} disabled={busy} onClick={() => { m.setMfaCode(""); m.setShowDisableMfaConfirm(false); }}>Cancel</Button>
          </FormActions>
        </FormBlock>}
        <PlaceStatus status={m.status} place="mfa" />
      </List>

      <List>
        <Row hover={false} title="Plan"
          note={plans.current ? <><span data-testid="account-current-plan">{plans.current.label}</span>{planStatusLines.map(line => ` · ${line}`).join("")}</>
            : plans.currentLoading ? "Checking…" : "Unavailable"}
          end={<Button size={36} onClick={onViewPlans}>View plans</Button>} />
        {plans.current?.beta_links && <BetaLinks />}
        {account && <AccountSecurityActions model={m} account={account} plan={plans.current} />}
      </List>

      <FormStatus error={m.loadError} />
    </Pane>
  );
}
