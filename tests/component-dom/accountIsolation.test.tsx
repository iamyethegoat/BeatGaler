// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platformMocks = vi.hoisted(() => ({
  disconnect: vi.fn(async () => {}),
}));

vi.mock("../../src/platform", () => ({
  platform: {
    kind: "web",
    account: { getInstallationId: async () => "installation-test" },
    cloudData: { disconnect: platformMocks.disconnect },
  },
}));
vi.mock("../../src/features/library/catalog/catalogDirectPort", () => ({
  prewarmDirectRuntime: vi.fn(),
  discardPrewarmedDirectRuntime: vi.fn(async () => {}),
}));

// The entry floats over the Landing; here the Landing is a marker (its ring needs a real browser).
vi.mock("../../src/features/design/LANDING/LandingPage", () => ({ default: (props: { behind?: boolean }) => <div data-landing={props.behind ? "behind" : "page"} /> }));

import AuthExperienceGate from "../../src/features/auth/AuthExperienceGate";
import { getActiveWebAccountId, setActiveWebAccountId } from "../../src/features/auth/activeWebAccount";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const API = `${window.location.origin}/beatgaler-api`;
type User = { id: string; username: string; email: string; storage_ready: boolean };
const user = (id: string): User => ({ id, username: id, email: `${id}@example.test`, storage_ready: true });
const response = (id: string) => new Response(JSON.stringify({ user: user(id) }), { status: 200 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function Gallery() {
  return <div data-testid="gallery">{getActiveWebAccountId()}</div>;
}

let host: HTMLDivElement;
let root: Root;

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<AuthExperienceGate><Gallery /></AuthExperienceGate>); });
}

function visibleAccountId(): string | null {
  return host.querySelector('[data-testid="gallery"]')?.textContent ?? null;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setActiveWebAccountId(null);
  platformMocks.disconnect.mockClear();
  localStorage.setItem("beatgaler:web-session-present:v1", "1");
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  setActiveWebAccountId(null);
  vi.unstubAllGlobals();
});

describe("confirmed Web account isolation", () => {
  it("mounts Gallery only after confirming account B", async () => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input) === `${API}/auth/session`) return pending.promise;
      throw new Error(`Unexpected request ${String(input)}`);
    }));
    await mount();
    expect(visibleAccountId()).toBeNull();
    expect(host.querySelector(".bg-auth-card--loading")).not.toBeNull();

    await act(async () => { pending.resolve(response("usr_B")); await pending.promise; });
    expect(visibleAccountId()).toBe("usr_B");
  });

  it("keeps Gallery hidden when the remembered session has expired", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input) === `${API}/auth/session`) return Promise.resolve(new Response(JSON.stringify({ error: "expired", code: "SESSION_EXPIRED" }), { status: 401 }));
      throw new Error(`Unexpected request ${String(input)}`);
    }));
    await mount();
    expect(visibleAccountId()).toBeNull();
    expect(getActiveWebAccountId()).toBeNull();
  });

  it("ignores a late restore after a rapid A→B→A switch", async () => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input) === `${API}/auth/session`) return pending.promise;
      throw new Error(`Unexpected request ${String(input)}`);
    }));
    await mount();
    const setAccount = async (id: string | null) => act(async () => {
      if (!id) window.dispatchEvent(new Event("beatgaler:account-logged-out"));
      else {
        setActiveWebAccountId(id);
        window.dispatchEvent(new CustomEvent("beatgaler:account-updated", { detail: user(id) }));
      }
    });
    await setAccount("usr_A");
    expect(visibleAccountId()).toBe("usr_A");
    await setAccount(null);
    expect(visibleAccountId()).toBeNull();
    await setAccount("usr_B");
    expect(visibleAccountId()).toBe("usr_B");
    await setAccount(null);
    await setAccount("usr_A");
    expect(visibleAccountId()).toBe("usr_A");
    await act(async () => { pending.resolve(response("usr_B")); await pending.promise; });
    expect(visibleAccountId()).toBe("usr_A");
  });
});
