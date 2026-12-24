// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { beatsRange, campaignProps, createAnalytics, failureReason, track, type AnalyticsClient } from "../../src/features/analytics/analytics";
import { openInApp } from "../../src/app/inAppNavigation";

function fakeClient() {
  const calls: unknown[][] = [];
  const client: AnalyticsClient = {
    capture: (event, props) => { calls.push(["capture", event, props]); },
    identify: (accountId) => { calls.push(["identify", accountId]); },
    reset: () => { calls.push(["reset"]); },
    captureException: (error) => { calls.push(["exception", error]); },
  };
  return { client, calls };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("funnel measurement", () => {
  it("loads the client once, on first use, and delivers every call in order", async () => {
    const { client, calls } = fakeClient();
    const load = vi.fn(async () => client);
    const analytics = createAnalytics(load);
    expect(load).not.toHaveBeenCalled();
    const failure = new Error("boom");
    analytics.track("landing_viewed", { utm_source: "instagram" });
    analytics.track("signup_completed", { method: "email" });
    analytics.identifyAccount("account-1");
    analytics.reportError(failure);
    analytics.forgetAccount();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      ["capture", "landing_viewed", { utm_source: "instagram" }],
      ["capture", "signup_completed", { method: "email" }],
      ["identify", "account-1"],
      ["exception", failure],
      ["reset"],
    ]);
  });

  it("stays silent when switched off, when loading fails and when the client throws", async () => {
    const off = createAnalytics(null);
    off.track("beat_added"); off.identifyAccount("a"); off.forgetAccount(); off.reportError(new Error("x"));

    const failing = vi.fn(async () => { throw new Error("blocked"); });
    const broken = createAnalytics(failing);
    broken.track("beat_added"); broken.track("beat_added");
    await flush();
    expect(failing).toHaveBeenCalledTimes(1);

    const { client } = fakeClient();
    client.capture = () => { throw new Error("send failed"); };
    const throwing = createAnalytics(async () => client);
    throwing.track("beat_added");
    await flush();
  });

  it("is switched off outside the production site", async () => {
    const posted = vi.spyOn(globalThis, "fetch");
    track("landing_viewed");
    await flush();
    expect(posted).not.toHaveBeenCalled();
    posted.mockRestore();
  });

  it("tells the first and the second beat apart, and the rest by size", () => {
    expect([0, 1, 2, 3, 5, 6, 20, 21, 100, 101].map(beatsRange)).toEqual(["0", "1", "2", "3-5", "3-5", "6-20", "6-20", "21-100", "21-100", "100+"]);
  });

  it("a failure is its known code, never its message", () => {
    expect(failureReason({ code: "SIGNUP_CODE_INVALID", message: "me@example.com" })).toBe("SIGNUP_CODE_INVALID");
    for (const error of [new Error("me@example.com"), { code: "me@example.com" }, { code: 23 }, null]) expect(failureReason(error)).toBe("UNKNOWN");
  });

  it("reports the campaign and only the host of the referring page", () => {
    expect(campaignProps("?utm_source=tiktok&utm_campaign=launch&bgPage=3&utm_medium=%20", "https://www.instagram.com/p/abc/?igsh=secret")).toEqual({
      utm_source: "tiktok", utm_campaign: "launch", referrer_host: "www.instagram.com",
    });
    expect(campaignProps("", "")).toEqual({});
    expect(campaignProps("", "not a url")).toEqual({});
  });
});

describe("in-app navigation", () => {
  function click(init: MouseEventInit = {}) {
    const link = document.createElement("a"); link.href = "/signup"; document.body.append(link);
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
    Object.defineProperty(event, "currentTarget", { value: link });
    const routed = vi.fn(); window.addEventListener("popstate", routed, { once: true });
    openInApp(event as unknown as Parameters<typeof openInApp>[0]);
    window.removeEventListener("popstate", routed); link.remove();
    return { event, routed };
  }
  it("changes the route without reloading the page", () => {
    window.history.replaceState(null, "", "/"); window.scrollTo = vi.fn();
    const entries = window.history.length;
    const { event, routed } = click();
    expect(event.defaultPrevented).toBe(true); expect(window.location.pathname).toBe("/signup");
    expect(window.history.length).toBe(entries + 1); expect(routed).toHaveBeenCalledTimes(1);
  });
  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }])("leaves %o to the browser", (init) => {
    window.history.replaceState(null, "", "/");
    const { event, routed } = click(init);
    expect(event.defaultPrevented).toBe(false); expect(window.location.pathname).toBe("/"); expect(routed).not.toHaveBeenCalled();
  });
});
