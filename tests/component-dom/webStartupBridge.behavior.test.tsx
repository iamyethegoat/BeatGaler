// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const platformMock = vi.hoisted(() => ({
  platform: {
    kind: "web" as string,
  },
}));
vi.mock("../../src/platform", () => platformMock);


import { getWebClientId } from "../../src/lib/webClientId";

beforeEach(() => {
  localStorage.clear();
});

describe("Web startup platform behavior", () => {
  it("uses a stable browser installation id", async () => {
    const persisted = getWebClientId();
    const { webAdapter } = await import("../../src/platform/webAdapter");
    const id = await webAdapter.account.getInstallationId();
    expect(id).toBe(persisted);
    expect(id).toMatch(/^beatgaler-web-/);
    expect(await webAdapter.account.getInstallationId()).toBe(id);
  });
});
