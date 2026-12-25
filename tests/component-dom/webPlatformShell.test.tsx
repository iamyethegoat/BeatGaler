// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/features/auth/accountApi", () => ({
  beginMfaSetup: vi.fn(async () => ({ secret: "TEST" })),
  changeBeatGalerEmail: vi.fn(),
  changeBeatGalerPassword: vi.fn(),
  disableMfa: vi.fn(),
  disconnectOAuthProvider: vi.fn(),
  enableMfa: vi.fn(),
  getBeatGalerAccountInfo: vi.fn(async () => ({
    id: "web-user",
    username: "web#0001",
    email: "web@example.test",
    storage_ready: true,
    providers: {},
    plan: { label: "Free", quotas: {}, entitlements: {} },
  })),
  getBeatGalerPlanCatalog: vi.fn(async () => []),
  oauthBeatGalerAccount: vi.fn(),
}));

import { SettingsHost as SettingsPanel } from "./settingsHost";
import { webAdapter } from "../../src/platform/webAdapter";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("BeatGaler Web platform shell", () => {
  beforeEach(() => localStorage.clear());

  it("persists shared browser preferences", async () => {
    await webAdapter.preferences.setCustomCursor(false);

    const settings = await webAdapter.preferences.load();
    expect(settings.custom_cursor_enabled).toBe(false);
  });

  it("renders shared Settings and hides unsupported settings sections", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SettingsPanel
        trashSource={{ listBeats: async () => [], restoreBeat: vi.fn(), purgeBeats: async () => 0 }}
        currentFolder={null}
        customCursorEnabled
        onCustomCursorChanged={() => undefined}
        telegramConnected
        networkOnline
        telegramUsername={null}
        onDisconnectTelegram={async () => undefined}
        onClose={() => undefined}
        onFolderChanged={() => undefined}
      />);
      await Promise.resolve();
    });

    expect(host.textContent).toContain("Account");
    expect(host.textContent).toContain("Trash");
    expect(host.textContent).not.toContain("Tools (Dev)");

    const preferences = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.trim().toLowerCase() === "preferences");
    expect(preferences).toBeTruthy();
    await act(async () => preferences?.click());

    expect(host.textContent).toContain("Custom cursor");
    expect(host.textContent).not.toContain("Playback cache");

    const trash = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.trim().toLowerCase() === "trash");
    expect(trash).toBeTruthy();
    await act(async () => trash?.click());
    expect(host.textContent).toContain("Trash is empty");
    expect(host.textContent).not.toContain("Presets");

    await act(async () => root.unmount());
    host.remove();
  });
});
