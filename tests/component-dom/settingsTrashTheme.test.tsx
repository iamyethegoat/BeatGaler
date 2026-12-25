// @vitest-environment jsdom
// Settings as the approved glass object: its places, the Trash (restore, empty) and the Dark / Light theme of this device.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/features/auth/accountApi", () => ({
  beginMfaSetup: vi.fn(), changeBeatGalerPassword: vi.fn(), disableMfa: vi.fn(), disconnectOAuthProvider: vi.fn(), enableMfa: vi.fn(),
  getBeatGalerAccountInfo: vi.fn(async () => ({ id: "user", username: "user", providers: {} })),
  getBeatGalerCurrentPlan: vi.fn(async () => { throw new Error("no plan"); }), getBeatGalerPlanCatalog: vi.fn(async () => []),
  listBeatGalerSessions: vi.fn(async () => []), startBeatGalerCheckout: vi.fn(), oauthBeatGalerAccount: vi.fn(),
}));
vi.mock("../../src/features/billing/billingPortal", async (original) => ({
  ...(await original<object>()), beatGalerPortalAvailable: vi.fn(async () => false), openBeatGalerPortal: vi.fn(),
}));

import { SettingsHost as SettingsPanel } from "./settingsHost";
import { getAppTheme, setAppTheme } from "../../src/components/appTheme";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const THEME_KEY = "beatgaler:web-theme:v1";
const base = { currentFolder: null, customCursorEnabled: true,
  onCustomCursorChanged: () => {}, telegramConnected: true, networkOnline: true, telegramUsername: null,
  onDisconnectTelegram: async () => {}, onFolderChanged: () => {}, hideCustomCursor: true };

async function mount(extra: Partial<React.ComponentProps<typeof SettingsPanel>> = {}) {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  await act(async () => { root.render(<SettingsPanel {...base} onClose={onClose} {...extra}/>); await Promise.resolve(); });
  const button = (label: string, within: ParentNode = host) => Array.from(within.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  const click = async (label: string, within?: ParentNode) => {
    expect(button(label, within), label).toBeTruthy();
    await act(async () => { button(label, within)!.click(); await Promise.resolve(); await Promise.resolve(); });
  };
  return { host, onClose, button, click, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

describe("Settings object", () => {
  beforeEach(() => { localStorage.clear(); setAppTheme("dark"); localStorage.clear(); });

  it("is a dialog with its places; the chosen one is marked, and Escape or the X close it", async () => {
    const view = await mount();
    expect(view.host.querySelector('[role="dialog"]')).toBeTruthy();
    const places = Array.from(view.host.querySelectorAll('nav[aria-label="Settings"] > button'));
    expect(places.map(place => place.textContent)).toEqual(["Plan", "Account", "Preferences", "Trash"]);
    expect(places.find(place => place.getAttribute("aria-current") === "true")?.textContent).toBe("Account");
    await view.click("Preferences");
    expect(view.host.querySelector('nav > button[aria-current="true"]')?.textContent).toBe("Preferences");
    expect(view.host.querySelector("[data-settings]")?.getAttribute("data-settings")).toBe("preferences");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(view.onClose).toHaveBeenCalledTimes(1);
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(view.onClose).toHaveBeenCalledTimes(2);
    await view.close();
  });

  it("changes the theme on the document root and remembers it on this device", async () => {
    const view = await mount();
    await view.click("Preferences");
    const appearance = view.host.querySelector('[role="group"][aria-label="Appearance"]')!;
    expect(view.button("Dark", appearance)?.getAttribute("aria-pressed")).toBe("true");
    await view.click("Light", appearance);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    expect(getAppTheme()).toBe("light");
    expect(view.button("Light", appearance)?.getAttribute("aria-pressed")).toBe("true");
    await view.click("Dark", appearance);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    await view.close();
  });

  it("keeps Preferences to appearance, warnings and one cache control that clears every local copy", async () => {
    const localCaches = { usage: vi.fn(async () => []), clear: vi.fn(async () => []) };
    const view = await mount({ localCaches });
    await view.click("Preferences");
    const rows = Array.from(view.host.querySelectorAll(".bgst-body .bg-row-text > b"), item => item.textContent);
    expect(rows).toEqual(["Appearance", "Cache"]);
    expect(view.host.querySelector(".bgst-body")!.textContent).not.toMatch(/\d\s?(KB|MB|GB)|Gallery data|Audio starts|Original covers/);
    expect(view.host.querySelector('[role="status"]')).toBeNull();
    await view.click("Clear cache");
    expect(localCaches.clear.mock.calls).toEqual([["all"]]);
    expect(view.host.querySelector('[role="status"]')?.textContent).toBe("Cleared. Your beats are not deleted.");
    await view.close();
  });

  it("applies the remembered theme when the module loads; anything else is dark", async () => {
    localStorage.setItem(THEME_KEY, "light");
    vi.resetModules();
    const fresh = await import("../../src/components/appTheme");
    expect(fresh.getAppTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    localStorage.setItem(THEME_KEY, "sepia");
    vi.resetModules();
    expect((await import("../../src/components/appTheme")).getAppTheme()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("lists the Trash, restores one beat and empties the rest", async () => {
    let items = [
      { id: "b1", beat_name: "Vanta", trashed_at: Date.now(), is_cloud: true },
      { id: "b2", beat_name: "", trashed_at: Date.now() - 3 * 86_400_000, is_cloud: true },
    ];
    const restored = vi.fn();
    const emptied = vi.fn();
    const trashSource = {
      listBeats: vi.fn(async () => items),
      restoreBeat: vi.fn(async (id: string) => { items = items.filter(item => item.id !== id); return { id } as never; }),
      purgeBeats: vi.fn(async () => { const count = items.length; items = []; return count; }),
    };
    const view = await mount({ trashSource, onBeatRestored: restored, onTrashEmptied: emptied });
    await view.click("Trash");
    const row = (id: string) => view.host.querySelector<HTMLElement>(`[data-trash-item-id="${id}"]`);
    expect(row("b1")?.textContent).toContain("Vanta");
    expect(row("b1")?.textContent).toContain("Deleted today");
    expect(row("b2")?.getAttribute("data-trash-beat-name")).toBe("Untitled beat");
    expect(row("b2")?.textContent).toContain("Deleted 3 days ago");
    // Deleting one beat forever does not exist yet: nothing that does not work is drawn.
    expect(Array.from(row("b1")!.querySelectorAll("button"), item => item.textContent)).toEqual(["Restore"]);

    await view.click("Restore", row("b1")!);
    expect(trashSource.restoreBeat).toHaveBeenCalledWith("b1");
    expect(restored).toHaveBeenCalledWith({ id: "b1" });
    expect(row("b1")).toBeNull();

    await view.click("Empty Trash");
    expect(trashSource.purgeBeats).toHaveBeenCalledTimes(1);
    expect(emptied).toHaveBeenCalledTimes(1);
    expect(view.host.textContent).toContain("Trash is empty");
    expect(view.host.textContent).toContain("1 beat permanently deleted.");
    expect(view.button("Empty Trash")).toBeUndefined();
    await view.close();
  });

  it("does not empty the Trash without a connection", async () => {
    const trashSource = { listBeats: vi.fn(async () => [{ id: "b1", beat_name: "Vanta", trashed_at: Date.now(), is_cloud: true }]), restoreBeat: vi.fn(), purgeBeats: vi.fn() };
    const view = await mount({ trashSource, networkOnline: false });
    await view.click("Trash");
    expect(view.button("Empty Trash")?.disabled).toBe(true);
    expect(trashSource.purgeBeats).not.toHaveBeenCalled();
    await view.close();
  });
});
