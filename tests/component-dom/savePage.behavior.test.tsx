import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import SavePage from "../../src/features/profile/SavePage";

const account = vi.hoisted(() => ({ ready: false }));
vi.mock("../../src/features/auth/AuthExperienceGate", () => ({
  default: ({ children }: { children: ReactNode }) => account.ready ? children : "Sign in",
}));

it("waits for login and confirmation, then posts the fragment with the receiving library headers", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => Response.json(url.endsWith("/context")
    ? { authority_era: "era", authority_epoch: "7" } : { beatId: "copy" }));
  vi.stubGlobal("fetch", fetcher);
  window.history.replaceState(null, "", "/save#door=abcdefghijklmnopqrstuvwxyz&owner=share%3Aopaque&beat=b1");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SavePage />));
    expect(host.textContent).toBe("Sign in");
    account.ready = true;
    await act(async () => root.render(<SavePage />));
    expect(fetcher).not.toHaveBeenCalled();
    const submit = [...document.querySelectorAll("button")].find(b => b.textContent === "Save a copy");
    await act(async () => submit!.click());
    expect(document.body.textContent).toContain("Saved to your gallery");
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toMatch(/\/catalog\/v1\/copies$/);
    expect(init?.headers).toMatchObject({ "X-Catalog-Era": "era", "X-Catalog-Epoch": "7", "Idempotency-Key": expect.any(String) });
    expect(JSON.parse(String(init?.body))).toEqual({ ownerId: "share:opaque", beatId: "b1", doorToken: "abcdefghijklmnopqrstuvwxyz" });
  } finally {
    act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});
