// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { getBeatGalerInstallationId } from "../../src/features/auth/webSession";
import { getWebClientId } from "../../src/lib/webClientId";

beforeEach(() => {
  localStorage.clear();
});

describe("Web startup platform behavior", () => {
  it("uses a stable browser installation id", async () => {
    const persisted = getWebClientId();
    const id = await getBeatGalerInstallationId();
    expect(id).toBe(persisted);
    expect(id).toMatch(/^beatgaler-web-/);
    expect(await getBeatGalerInstallationId()).toBe(id);
  });
});
