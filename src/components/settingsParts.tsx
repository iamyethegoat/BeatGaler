// Small pieces shared by the panes of Settings. Looks come from the design system (system.css) and settings-panel.css.
import type { ComponentProps, ReactNode } from "react";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { Field } from "../design-system/components";
import { Soon } from "../features/comingSoon";

/** A control of a feature that is still off: drawn in its place, with the "Coming soon" note under the pointer. */
export const SoonControl = ({ children }: { children: ReactNode }) => <span className="bgst-soon"><Soon>{children}</Soon></span>;

/** The system's sunk field with what an account form needs (password, one-time codes). */
export const SettingsField = ({ placeholder, type = "text", ...field }: Omit<ComponentProps<typeof Field>, "label" | "placeholder"> & { placeholder: string }) =>
  <Field label={placeholder} placeholder={placeholder} type={type} {...field} />;

/** The identity check of an account form: the current password and, with two-step verification on, a code. */
export function IdentityFields({ code, value, onChange }: { code: boolean; value: { password: string; code: string }; onChange: (value: { password: string; code: string }) => void }) {
  return <>
    <SettingsField type="password" placeholder="Current password" value={value.password} onChange={password => onChange({ ...value, password })} autoComplete="current-password" />
    {code && <SettingsField placeholder="Authenticator or recovery code" value={value.code} onChange={next => onChange({ ...value, code: next.trim() })} autoComplete="one-time-code" />}
  </>;
}

/** What a form answered, next to the form that asked. */
export function FormStatus({ form, message, error }: { form?: string; message?: string | null; error?: string | null }) {
  if (!message && !error) return null;
  return (
    <div className="bgst-status" data-account-status={form}>
      {message && <div role="status" data-tone="ok">{message}</div>}
      {error && <div role="alert" data-tone="error">{sanitizeUserVisibleText(error)}</div>}
    </div>
  );
}

/** The one result of a pane, drawn only at the place (form or row) that asked. */
export const PlaceStatus = ({ status, place }: { status: { place: string; message: string | null; error: string | null } | null; place: string }) =>
  status?.place === place ? <FormStatus form={place} message={status.message} error={status.error} /> : null;

/** A form that opens under its row, inside the same list. */
export const FormBlock = ({ name, children }: { name: string; children: ReactNode }) => <div className="bgst-form" data-account-form={name}>{children}</div>;
export const FormNote = ({ tone, children }: { tone?: "warn"; children: ReactNode }) => <p className="bgst-form-note" data-tone={tone}>{children}</p>;
export const FormActions = ({ children }: { children: ReactNode }) => <div className="bgst-form-actions">{children}</div>;

/** One pane of Settings: its heading (with an optional control at the end) and its footer stay; only what is between them scrolls. */
export function Pane({ title, action, footer, children }: { title: string; action?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <div className="bgst-pane">
      <header><h2>{title}</h2>{action}</header>
      <div className="bgst-body">{children}</div>
      {footer && <footer className="bgst-foot">{footer}</footer>}
    </div>
  );
}
