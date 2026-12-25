// @vitest-environment jsdom
// F5: on a phone Settings is the profile page (index → pushed pages); Escape closes only the top page; the audio picker takes several files.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/features/auth/accountApi", () => ({
  beginMfaSetup: vi.fn(), changeBeatGalerPassword: vi.fn(), disableMfa: vi.fn(), disconnectOAuthProvider: vi.fn(), enableMfa: vi.fn(),
  getBeatGalerAccountInfo: vi.fn(async () => ({ id: "user", username: "user", providers: {} })),
  getBeatGalerCurrentPlan: vi.fn(async () => { throw new Error("no plan"); }), getBeatGalerPlanCatalog: vi.fn(async () => []),
  listBeatGalerSessions: vi.fn(async () => []), startBeatGalerCheckout: vi.fn(), oauthBeatGalerAccount: vi.fn(),
}));
vi.mock("../../src/features/billing/billingPortal", async (original) => ({ ...(await original<object>()), beatGalerPortalAvailable: vi.fn(async () => false), openBeatGalerPortal: vi.fn() }));

import { SettingsHost } from "./settingsHost";
import { mount, stubPhoneMedia } from "./phoneMedia";
import { pickAudioFiles } from "../../src/platform/webImport";

afterEach(() => { vi.unstubAllGlobals(); document.documentElement.removeAttribute("data-phone"); });
const base = { currentFolder: null, customCursorEnabled: true, onCustomCursorChanged: () => {}, telegramConnected: true, networkOnline: true, telegramUsername: null,
  onFolderChanged: () => {}, hideCustomCursor: true };
const escape = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
const row = (host: HTMLElement, title: string) => Array.from(host.querySelectorAll<HTMLElement>(".bg-row")).find(r => r.textContent?.includes(title))!;

it("the profile lists its places in order; a place is a page over it and Escape closes only that page", async () => {
  stubPhoneMedia();
  const onClose = vi.fn(), onDisconnectTelegram = vi.fn(async () => {});
  const { host } = mount(<SettingsHost {...base} onClose={onClose} onDisconnectTelegram={onDisconnectTelegram} profile={{ handle: "ana", onEdit: () => {} }} />);
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelectorAll(".bg-push-page")).toHaveLength(1);
  expect(Array.from(host.querySelectorAll(".bgst-phone .bg-row-text > b")).map(b => b.textContent))
    .toEqual(["Plan", "Inbox", "Account", "Appearance & cache", "Trash", "Privacy Policy", "Terms of Service", "Log out"]);
  await act(async () => { row(host, "Trash").click(); });
  expect(host.querySelectorAll(".bg-push-page")).toHaveLength(2);
  await escape();
  expect(host.querySelectorAll(".bg-push-page:not([data-leaving])")).toHaveLength(1);
  expect(onClose).not.toHaveBeenCalled();
  // «Log out» is said once: the row of the profile, not also a button of the Account page.
  await act(async () => { row(host, "Account").click(); });
  expect(host.querySelectorAll(".bg-push-page")).toHaveLength(2);
  expect(Array.from(host.querySelectorAll(".bg-push-page .bg-push-page button")).filter(button => button.textContent?.includes("Log out"))).toHaveLength(0);
  await escape();
  await act(async () => { row(host, "Log out").click(); });
  expect(onDisconnectTelegram).toHaveBeenCalledTimes(1);
});

it("until the profile is made, the profile page offers «Create profile», not «My profile»", async () => {
  stubPhoneMedia();
  const onOpen = vi.fn();
  const { host } = mount(<SettingsHost {...base} onClose={() => {}} onDisconnectTelegram={async () => {}} profile={{ handle: "ana", needsProfile: true, onOpen }} />);
  await act(async () => { await Promise.resolve(); });
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(button => /profile$/.test(button.textContent ?? ""));
  expect(buttons.map(button => button.textContent)).toEqual(["Create profile"]);
  await act(async () => { buttons[0].click(); });
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("the audio picker asks for several files when told to", async () => {
  const input = document.createElement("input");
  vi.spyOn(document, "createElement").mockReturnValueOnce(input);
  vi.spyOn(input, "click").mockImplementation(() => {});
  const picked = pickAudioFiles({ multiple: true });
  expect(input.multiple).toBe(true);
  Object.defineProperty(input, "files", { value: [new File(["a"], "a.mp3"), new File(["b"], "b.wav")] });
  input.dispatchEvent(new Event("change"));
  expect((await picked).map(f => f.name)).toEqual(["a.mp3", "b.wav"]);
});
