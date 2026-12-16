// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsHost as SettingsPanel } from "./settingsHost";

const apiBase = window.location.origin + "/beatgaler-api";
const markerKey = "beatgaler:web-session-present:v1";
const csrfKey = "beatgaler:web-csrf:v1";
const codes = ["rcv_00112233445566778899", "rcv_aabbccddeeff00112233", "rcv_99887766554433221100"];
const props = {
  currentFolder: null,
  customCursorEnabled: true, onCustomCursorChanged() {}, telegramConnected: false,
  networkOnline: true, telegramUsername: null, async onDisconnectTelegram() {},
  onClose() {}, onFolderChanged() {},
  trashSource: {
    async listBeats() { return []; },
    async restoreBeat() { throw new Error("Unexpected restore"); },
    async purgeBeats() { throw new Error("Unexpected purge"); },
  },
};
const reply = (body: object, status = 200) => Response.json(body, { status });

describe("SettingsPanel Web · códigos de recuperación del 2.º factor", () => {
  let root: Root;
  let host: HTMLDivElement;
  let mfaEnabled: boolean;
  let enableReply: () => Response;
  let storageWrites: unknown[][];
  let consoleCalls: unknown[][];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear(); sessionStorage.clear();
    localStorage.setItem(markerKey, "1");
    sessionStorage.setItem(csrfKey, "fake-csrf");
    storageWrites = vi.spyOn(Storage.prototype, "setItem").mock.calls;
    consoleCalls = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); });
    }
    mfaEnabled = false;
    enableReply = () => { mfaEnabled = true; return reply({ ok: true, recovery_codes: codes }); };
    const routes: Record<string, () => Response> = {
      "/auth/account": () => reply({ user: { id: "user", username: "user", storage_ready: true, email: "u@example.test", has_password: true, mfa_enabled: mfaEnabled } }),
      "/auth/sessions": () => reply({ sessions: [] }),
      "/plans/me": () => reply({ plan: { effective_plan_id: "free", label: "Free" } }),
      "/plans/catalog": () => reply({ plans: [] }),
      "/billing/portal/availability": () => reply({ available: false }),
      "/auth/mfa/setup": () => reply({ secret: "FAKESECRETBASE32", otpauth_url: "otpauth://totp/fake" }),
      "/auth/mfa/enable": () => enableReply(),
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const route = url.startsWith(apiBase) ? url.slice(apiBase.length) : url;
      const handler = routes[route];
      if (!handler) throw new Error(`Unexpected fake API request: ${route}`);
      return handler();
    }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    const persisted = JSON.stringify([storageWrites, { ...localStorage }, { ...sessionStorage }]);
    const logged = JSON.stringify(consoleCalls.map(args => args.map(String)));
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    localStorage.clear(); sessionStorage.clear();
    for (const code of codes) {
      expect(persisted).not.toContain(code);
      expect(logged).not.toContain(code);
    }
  });

  const button = (label: string) => {
    const node = Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
    expect(node, label).toBeDefined();
    return node!;
  };
  const click = async (label: string) => act(async () => button(label).click());
  const mfaSwitch = () => host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Two-step verification"]')!;
  const panel = () => host.querySelector('[data-testid="mfa-recovery-codes"]');
  const enable = async () => {
    await act(async () => root.render(<SettingsPanel {...props} />));
    expect(mfaSwitch().getAttribute("aria-checked")).toBe("false");
    await act(async () => mfaSwitch().click());
    const input = host.querySelector<HTMLInputElement>('input[placeholder="6-digit code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "123456");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Confirm and enable");
  };

  it("muestra los códigos una vez tras activar y los borra al confirmar que se guardaron", async () => {
    await enable();
    expect(panel()).not.toBeNull();
    expect(Array.from(panel()!.querySelectorAll("li"), item => item.textContent)).toEqual(codes);
    expect(panel()!.textContent).toContain("will not be shown again");
    // While the codes are on screen two-step verification cannot be turned off: the switch does nothing.
    await act(async () => mfaSwitch().click());
    expect(host.textContent).not.toContain("Confirm disable");
    expect(host.textContent).toContain("Save your recovery codes to finish.");

    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await click("Copy");
    expect(writeText).toHaveBeenCalledWith(codes.join("\n"));
    expect(panel()!.textContent).toContain("Copied.");

    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return "blob:fake"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("beatgaler-recovery-codes.txt");
    });
    await click("Download .txt");
    expect(anchorClick).toHaveBeenCalledTimes(1);
    const fileText = await new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]);
    });
    for (const code of codes) expect(fileText).toContain(code);

    expect(button("Done").disabled).toBe(true);
    await click("Done");
    expect(panel()).not.toBeNull();
    const confirm = panel()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => confirm.click());
    expect(button("Done").disabled).toBe(false);
    await click("Done");

    expect(panel()).toBeNull();
    for (const code of codes) expect(host.innerHTML).not.toContain(code);
    expect(host.textContent).not.toContain("Save your recovery codes to finish.");
    // Now the switch offers to turn it off, asking for a current code.
    expect(mfaSwitch().getAttribute("aria-checked")).toBe("true");
    await act(async () => mfaSwitch().click());
    expect(host.textContent).toContain("Confirm disable");
  });

  it("no muestra un panel vacío si el servidor no devuelve códigos", async () => {
    enableReply = () => { mfaEnabled = true; return reply({ ok: true }); };
    await enable();
    expect(panel()).toBeNull();
    expect(mfaSwitch().getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Two-step verification enabled.");
  });
});
