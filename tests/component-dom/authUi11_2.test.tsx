import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AuthExperienceGate from "../../src/features/auth/AuthExperienceGate";

// The entry floats over the Landing; here the Landing is a marker (its ring needs a real browser).
vi.mock("../../src/features/design/LANDING/LandingPage", () => ({ default: (props: { behind?: boolean }) => <div data-landing={props.behind ? "behind" : "page"} /> }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const API_KEY = "beatgaler:cloud-api:v1";
const SAME_ORIGIN_API = `${window.location.origin}/beatgaler-api`;

async function renderGate(props: Partial<React.ComponentProps<typeof AuthExperienceGate>> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<AuthExperienceGate {...props}><div data-testid="app">Authenticated application</div></AuthExperienceGate>);
    await Promise.resolve();
  });
  return { host, root };
}

function button(host: HTMLElement, label: string) {
  return Array.from(host.querySelectorAll("button")).find(node => node.textContent?.trim() === label);
}

function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit(host: HTMLElement) {
  await act(async () => {
    host.querySelector("form.bg-auth-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

/** The first step of log in and create account: "Continue with email" becomes the field, and continuing reveals the rest of the form. */
async function continueWithEmail(host: HTMLElement, field: string, email: string) {
  await act(async () => button(host, "Continue with email")?.click());
  expect(host.querySelector('button[type="submit"][aria-label="Continue"]')).not.toBeNull();
  await act(async () => setValue(host.querySelector<HTMLInputElement>(field)!, email));
  await submit(host);
}

describe("F2 11.2 complete Auth UI", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem(API_KEY, SAME_ORIGIN_API);
    vi.restoreAllMocks();
  });

  it("exposes login, signup OTP and password recovery without the legacy verification flow", async () => {
    const { host, root } = await renderGate();
    const forbiddenPlanControl = /simulat|dev[- ]?switch|switch (to|plan)|plan_id/i;
    expect(host.querySelector('main.bg-auth-shell [role="dialog"] form.bg-auth-form')).not.toBeNull();
    expect(host.querySelector('button.bg-btn[data-variant="primary"]')?.textContent).toBe("Continue with X");
    expect(host.textContent).not.toMatch(forbiddenPlanControl);
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Welcome back");
    // The form is revealed in steps: nothing but the two ways in at first, then the email, then the password.
    expect(host.querySelector("#auth-login-identifier")).toBeNull();
    await act(async () => button(host, "Continue with email")?.click());
    expect(host.querySelector("#auth-login-password")).toBeNull();
    await submit(host);
    expect(host.querySelector("#auth-login-password")).toBeNull();
    await act(async () => setValue(host.querySelector<HTMLInputElement>("#auth-login-identifier")!, "producer@example.test"));
    await submit(host);
    expect(host.querySelector<HTMLInputElement>("#auth-login-identifier")?.autocomplete).toBe("email");
    expect(host.querySelector<HTMLInputElement>("#auth-login-password")?.autocomplete).toBe("current-password");
    expect(host.querySelector('label[for="auth-login-identifier"]')?.textContent).toBe("Email");
    expect(host.querySelector('label[for="auth-login-password"]')?.textContent).toBe("Password");
    expect(button(host, "Verify email")).toBeUndefined();
    expect(host.querySelector("#auth-verify-token")).toBeNull();

    await act(async () => button(host, "Forgot password?")?.click());
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Reset your password");
    expect(host.querySelector<HTMLInputElement>("#auth-reset-email")?.type).toBe("email");

    await act(async () => button(host, "Back to log in")?.click());
    expect(host.querySelector<HTMLInputElement>("#auth-login-identifier")?.value).toBe("producer@example.test");
    await act(async () => button(host, "Sign up")?.click());
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Create account");
    expect(host.querySelector("#auth-register-email")).toBeNull();
    await continueWithEmail(host, "#auth-register-email", "producer@example.test");
    expect(host.querySelector<HTMLInputElement>("#auth-register-email")?.autocomplete).toBe("email");
    expect(host.querySelector<HTMLInputElement>("#auth-register-password")?.autocomplete).toBe("new-password");
    // Email and password, nothing else; the password is typed once and can be seen.
    expect([...host.querySelectorAll("form input")].map(input => input.id)).toEqual(["auth-register-email", "auth-register-name", "auth-register-password"]);
    expect(button(host, "Create account")?.getAttribute("type")).toBe("submit");
    await act(async () => button(host, "Show")?.click());
    expect(host.querySelector<HTMLInputElement>("#auth-register-password")?.type).toBe("text");
    await act(async () => button(host, "Hide")?.click());
    expect(host.querySelector<HTMLInputElement>("#auth-register-password")?.type).toBe("password");
    expect(host.querySelector('label[for="auth-register-email"]')?.textContent).toBe("Email");
    expect(host.textContent).not.toMatch(forbiddenPlanControl);

    await act(async () => root.unmount());
    host.remove();
  });

  it("opens the Landing signup destination directly without exposing the private application", async () => {
    const onAuthenticated = vi.fn();
    const { host, root } = await renderGate({initialPhase: "register", onAuthenticated});
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Create account");
    expect(host.querySelector('[data-testid="app"]')).toBeNull();
    expect(onAuthenticated).not.toHaveBeenCalled();
    await act(async () => root.unmount()); host.remove();
  });

  it("moves a pending signup to the six digit OTP form", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input) === `${SAME_ORIGIN_API}/auth/register`) {
        return new Response(JSON.stringify({ signup_pending: true, signup_id: "signup-1", status: "PENDING_VERIFICATION" }), { status: 202 });
      }
      if (String(input) === `${SAME_ORIGIN_API}/auth/signup/resend`) {
        return new Response(JSON.stringify({ signup_pending: true, status: "DELIVERY_PENDING" }), { status: 202 });
      }
      if (String(input) === `${SAME_ORIGIN_API}/auth/signup/verify`) {
        return new Response(JSON.stringify({ error: "That verification code is not valid.", code: "SIGNUP_CHALLENGE_INVALID" }), { status: 400 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { host, root } = await renderGate();
    await act(async () => button(host, "Sign up")?.click());
    await continueWithEmail(host, "#auth-register-email", "nadie@example.test");
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === `${SAME_ORIGIN_API}/auth/register`)).toHaveLength(0);
    await act(async () => setValue(host.querySelector<HTMLInputElement>("#auth-register-name")!, "@Goat Beats!"));
    expect(host.querySelector<HTMLInputElement>("#auth-register-name")?.value).toBe("goatbeats"); // only what an @ can hold
    await act(async () => setValue(host.querySelector<HTMLInputElement>("#auth-register-password")!, "clave-larga-1"));
    await submit(host);

    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Check your email");
    expect(host.querySelector<HTMLInputElement>("#auth-signup-code")?.autocomplete).toBe("one-time-code");
    expect(host.querySelector<HTMLInputElement>("#auth-signup-code")?.pattern).toBe("[0-9]{3}-[0-9]{3}");
    expect(button(host, "Confirm")).toBeTruthy();
    expect(button(host, "Verify email")).toBeUndefined();
    const registrations = fetchMock.mock.calls.filter(([input]) => String(input) === `${SAME_ORIGIN_API}/auth/register`);
    expect(registrations).toHaveLength(1);
    // The name is the one chosen, and never comes from the email: it is public.
    expect(JSON.parse(String(registrations[0][1]?.body))).toMatchObject({ email: "nadie@example.test", usernameBase: "goatbeats", password: "clave-larga-1" });

    const code = host.querySelector<HTMLInputElement>("#auth-signup-code")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(code, "123-123");
      code.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(code.value).toBe("123-123");
    await act(async () => { button(host, "Resend code")?.click(); await Promise.resolve(); });
    expect(code.value).toBe("", "a resend must clear the previous OTP before the next one is pasted");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(code, "987-654");
      code.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    const verifyCall = fetchMock.mock.calls.find(([input]) => String(input) === `${SAME_ORIGIN_API}/auth/signup/verify`);
    expect(verifyCall).toBeTruthy();
    expect(JSON.parse(String(verifyCall![1]?.body)).code).toBe("987-654",
      "the visible code must be sent even if browser paste/autofill did not update React state");

    await act(async () => root.unmount());
    host.remove();
  });

  it("moves a login that requires MFA into an accessible authenticator/recovery flow", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/health`) return new Response(JSON.stringify({ account_auth: true }), { status: 200 });
      if (url === `${SAME_ORIGIN_API}/auth/login`) {
        return new Response(JSON.stringify({ error: "Two-step verification required.", code: "MFA_REQUIRED", mfa_required: true }), { status: 401 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { host, root } = await renderGate();
    await continueWithEmail(host, "#auth-login-identifier", "producer@example.test");
    await act(async () => setValue(host.querySelector<HTMLInputElement>("#auth-login-password")!, "password-123"));
    expect(button(host, "Log in")?.getAttribute("type")).toBe("submit");
    await act(async () => button(host, "Log in")?.click());

    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Two-step verification");
    expect(host.querySelector<HTMLInputElement>("#auth-login-mfa")?.inputMode).toBe("numeric");
    await act(async () => button(host, "Use a recovery code")?.click());
    expect(host.querySelector('label[for="auth-login-mfa"]')?.textContent).toBe("Recovery code");
    expect(host.querySelector<HTMLInputElement>("#auth-login-mfa")?.inputMode).toBe("text");

    await act(async () => root.unmount());
    host.remove();
  });

  it("offers popup blocked recovery, redirect/new-tab fallback, cancel and retry semantics for OAuth", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/oauth/start`) {
        return new Response(JSON.stringify({ flow_id: "flow-1", authorization_url: "https://accounts.example.test/oauth" }), { status: 200 });
      }
      if (url === `${SAME_ORIGIN_API}/auth/health`) return new Response(JSON.stringify({ account_auth: true }), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "open").mockReturnValue(null);

    const { host, root } = await renderGate();
    expect(button(host, "Continue with Google")).toBeFalsy();
    await act(async () => button(host, "Continue with X")?.click());

    expect(host.textContent).toContain("Popup blocked.");
    const startCall = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/auth/oauth/start")) as unknown as [string, RequestInit];
    expect(JSON.parse(String(startCall[1].body)).purpose).toBe("login");
    expect(button(host, "Retry popup")).toBeTruthy();
    const newTab = Array.from(host.querySelectorAll("a")).find(node => node.textContent === "Open new tab");
    expect(newTab?.getAttribute("href")).toBe("https://accounts.example.test/oauth");
    expect(newTab?.getAttribute("target")).toBe("_blank");
    expect(button(host, "Continue in this tab")).toBeTruthy();

    await act(async () => root.unmount());
    host.remove();
  });

  // E5: a provider sign-in started right after "Sign out" waits for the sign-out to end, so it neither carries the old
  // session cookie ("Session invalid") nor offers the old account's installation.
  it("starts provider sign-in after an in-flight sign-out ends, on a new installation", async () => {
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    const { logoutBeatGalerAccount, getBeatGalerInstallationId } = await import("../../src/features/auth/webSession");
    const before = await getBeatGalerInstallationId();
    const logout = Promise.withResolvers<Response>();
    const order: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = String(input).slice(SAME_ORIGIN_API.length);
      order.push(`${route} ${JSON.parse(String(init?.body || "{}")).beatgalerUserId}`);
      if (route === "/auth/session") return new Response(JSON.stringify({ error: "x", code: "SESSION_INVALID" }), { status: 401 });
      if (route === "/auth/logout") return logout.promise;
      if (route === "/auth/oauth/start") return new Response(JSON.stringify({ flow_id: "f", authorization_url: "https://accounts.example.test/o" }));
      if (route === "/auth/signup/status") return new Response("{}", { status: 400 });
      throw new Error(`Unexpected request: ${route}`);
    }));
    vi.spyOn(window, "open").mockReturnValue(null);
    const { host, root } = await renderGate();
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    const sameId = await getBeatGalerInstallationId();
    const signedOut = logoutBeatGalerAccount();
    await act(async () => button(host, "Continue with X")?.click());
    expect(order.some(line => line.startsWith("/auth/oauth/start"))).toBe(false);
    await act(async () => { logout.resolve(new Response(JSON.stringify({ ok: true }))); await signedOut; });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const after = await getBeatGalerInstallationId();
    expect(after).not.toBe(sameId);
    expect(order).toContain(`/auth/logout ${sameId}`);
    expect(order.at(-1)).toBe(`/auth/oauth/start ${after}`);
    expect(before).toMatch(/^beatgaler-web-/);
    await act(async () => root.unmount());
    host.remove();
  });

  it("returns the Web auth gate to sign-in when the current account logs out", async () => {
    const onAuthenticated = vi.fn();
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    sessionStorage.setItem("beatgaler:web-csrf:v1", "csrf-before-logout");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/session`) {
        return new Response(JSON.stringify({
          user: {
            id: "user-1",
            username: "producer#1234",
            email: "producer@example.test",
            storage_ready: true,
          },
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { host, root } = await renderGate({onAuthenticated});
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="app"]')?.textContent).toBe("Authenticated application");
    expect(onAuthenticated).toHaveBeenCalledOnce();

    localStorage.removeItem("beatgaler:web-session-present:v1");
    sessionStorage.removeItem("beatgaler:web-csrf:v1");
    await act(async () => {
      window.dispatchEvent(new Event("beatgaler:account-logged-out"));
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="app"]')).toBeNull();
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Welcome back");
    expect(host.querySelector("#auth-login-identifier, #auth-login-password")).toBeNull();
    await act(async () => button(host, "Continue with email")?.click());
    expect(host.querySelector<HTMLInputElement>("#auth-login-identifier")?.value).toBe("");

    await act(async () => root.unmount());
    host.remove();
  });

  it("E3: explains an email-change sign-out and keeps the new address to sign in with", async () => {
    const { host, root } = await renderGate();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("beatgaler:account-logged-out", { detail: {
        email: "new@example.test", notice: "Your sign-in email is now new@example.test. Every session was signed out.",
      } }));
      await Promise.resolve();
    });
    expect(host.querySelector("#beatgaler-auth-title")?.textContent).toBe("Welcome back");
    expect(host.textContent).toContain("Your sign-in email is now new@example.test. Every session was signed out.");
    expect(host.querySelector<HTMLInputElement>("#auth-login-identifier")?.value).toBe("new@example.test");
    await act(async () => root.unmount());
    host.remove();
  });

  it("E2: resets the password with the account email and the short code", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === `${SAME_ORIGIN_API}/auth/password/reset/request`) return new Response(JSON.stringify({ ok: true }), { status: 202 });
      if (url === `${SAME_ORIGIN_API}/auth/password/reset/complete`) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { host, root } = await renderGate();
    await act(async () => button(host, "Continue with email")?.click());
    await act(async () => button(host, "Forgot password?")?.click());
    await act(async () => setValue(host.querySelector<HTMLInputElement>("#auth-reset-email")!, "producer@example.test"));
    await act(async () => {
      host.querySelector("form.bg-auth-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    const code = host.querySelector<HTMLInputElement>("#auth-reset-token")!;
    expect(code.pattern).toBe("[0-9]{3}-[0-9]{3}");
    expect(code.inputMode).toBe("numeric");
    expect(host.querySelector<HTMLInputElement>("#auth-reset-email-confirm")?.value).toBe("producer@example.test");
    await act(async () => {
      setValue(code, "123456");
      setValue(host.querySelector<HTMLInputElement>("#auth-reset-new-password")!, "new password 1");
      setValue(host.querySelector<HTMLInputElement>("#auth-reset-confirm-password")!, "new password 1");
    });
    expect(code.value).toBe("123-456");
    await act(async () => {
      code.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    const call = fetchMock.mock.calls.find(([input]) => String(input) === `${SAME_ORIGIN_API}/auth/password/reset/complete`);
    expect(JSON.parse(String(call![1]?.body))).toMatchObject({ email: "producer@example.test", code: "123-456", newPassword: "new password 1" });
    await act(async () => root.unmount());
    host.remove();
  });

  it("keeps private content hidden when remembered-session restore is offline", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network unavailable"); }));

    const { host, root } = await renderGate();
    expect(host.querySelector('[data-testid="app"]')).toBeNull();
    expect(host.querySelector(".bg-auth-shell")).not.toBeNull();

    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  });

  it("floats over the Landing and closes with the X, Escape or a click outside, but only where closing leads somewhere", async () => {
    const onClose = vi.fn();
    const { host, root } = await renderGate({ onClose });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('.bg-auth-entry > [data-landing="behind"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Close"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await act(async () => host.querySelector(".bg-scrim")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(3);

    await act(async () => root.unmount());
    host.remove();

    // A saved session that could not be checked is kept: there is nowhere to close to.
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network unavailable"); }));
    const kept = await renderGate({ onClose });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(kept.host.querySelector("#beatgaler-auth-title")?.textContent).toBe("BeatGaler Cloud is unavailable");
    expect(kept.host.querySelector('button[aria-label="Close"]')).toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(onClose).toHaveBeenCalledTimes(3);
    await act(async () => kept.root.unmount());
    kept.host.remove();
    localStorage.clear();

    const alone = await renderGate();
    expect(alone.host.querySelector('button[aria-label="Close"]')).toBeNull();
    await act(async () => alone.root.unmount());
    alone.host.remove();
  });
});
