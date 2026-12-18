// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppealObject, ModerationNotice } from "../../src/features/moderation/ModerationNotice";
import ReportPage, { readReportTarget } from "../../src/features/moderation/ReportPage";
import { ReportObject } from "../../src/features/moderation/ReportObject";
import { createReportApi, type ModerationHold } from "../../src/features/moderation/reportApi";
import { useOwnerModeration } from "../../src/features/moderation/useOwnerModeration";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";
import { InboxObject } from "../../src/features/social/inbox/InboxObject";
import { socialView, useSocialView } from "../../src/features/social/socialView";
import type { Beat } from "../../src/types";

const target = { kind: "BEAT", doorToken: "opaque-visitor-token-1", beatId: "001" } as const;
const subject = { title: "Haze", note: "by mika · 96 BPM" };
const reportId = "rp-00000000-0000-0000-0000-000000000001";
const appeal = { appealId: "ma-00000000-0000-0000-0000-000000000001", state: "OPEN" } as const;
const hold: ModerationHold = {
  holdId: "mh-1", targetKind: "BEAT", targetId: target.beatId, reportId, reason: "COPYRIGHT",
  since: "2026-12-14T00:00:00Z", appealUntil: new Date(Date.now() + 86_400_000).toISOString(), appeal: null,
};
const reply = (status: number, data: object) => new Response(JSON.stringify(data), { status });
const refused = (status: number, code: string) => reply(status, { code, detail: {} });
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network"); }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); act(() => socialView.closeInbox()); host.remove(); vi.unstubAllGlobals(); });

const mount = (child: React.ReactNode) => act(() => root.render(child));
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === label)!;
const click = async (node: HTMLElement) => { await act(async () => node.click()); };
function fill(label: string, value: string) {
  const control = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), "value")!.set!.call(control, value);
  act(() => control.dispatchEvent(new Event("input", { bubbles: true })));
}
function apiWith(fetchImpl: typeof fetch) {
  return createReportApi({ fetchImpl, baseUrl: () => "https://catalog.invalid", token: () => null, csrf: () => "csrf",
    headers: () => ({ era: "era-one", epoch: "1" }) });
}

describe("visitor reports", () => {
  it("routes anonymous visitors to login without sending a report", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const onLogin = vi.fn();
    mount(<ReportObject api={apiWith(fetch)} signedIn={false} target={target} subject={subject} onLogin={onLogin} onClose={vi.fn()} />);
    expect(host.querySelector('[aria-label="Log in to report"]')).not.toBeNull();
    await click(button("Continue with email"));
    expect(onLogin).toHaveBeenCalledWith("email");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires an explicit sworn declaration and sends only metadata with the target in the body", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(reply(201, { reportId, state: "OPEN" }));
    mount(<ReportObject api={apiWith(fetch)} signedIn target={target} subject={subject} onLogin={vi.fn()} onClose={vi.fn()} />);
    expect(button("Submit").disabled).toBe(true);
    await click(host.querySelector('[role="switch"]')!);
    fill("Link 1", "http://example.invalid/license");
    await click(button("Submit"));
    expect(fetch).not.toHaveBeenCalled();
    fill("Link 1", "https://example.invalid/license");
    fill("Details", "My original recording");
    await click(button("Submit"));
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://catalog.invalid/catalog/v1/public/reports");
    expect(init?.headers).toMatchObject({ "X-BeatGaler-CSRF": "csrf", "Idempotency-Key": expect.any(String) });
    expect(JSON.parse(String(init?.body))).toEqual({ target, reason: "COPYRIGHT", details: "My original recording",
      evidence: [{ url: "https://example.invalid/license" }], sworn: true });
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Thanks. We'll review it.");
  });

  it("keeps the same key when a report is retried and handles verification and rate limiting", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(refused(403, "EMAIL_NOT_VERIFIED"))
      .mockResolvedValueOnce(refused(429, "REPORT_RATE_LIMITED"));
    mount(<ReportObject api={apiWith(fetch)} signedIn target={{ kind: "PROFILE", handle: "mika" }} subject={subject} onLogin={vi.fn()} onClose={vi.fn()} />);
    await click(button("Spam"));
    await click(button("Submit"));
    expect(host.querySelector('[aria-label="Verify your email to report"]')).not.toBeNull();
    await click(button("Try again"));
    await click(button("Submit"));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("report limit");
    expect(fetch.mock.calls[0][1]?.headers).toEqual(fetch.mock.calls[1][1]?.headers);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({ reason: "SPAM", evidence: [], sworn: false });
  });
});

describe("report page (/report)", () => {
  it("reads the target from the fragment only", () => {
    expect(readReportTarget("#door=opaque%20token&beat=001")).toEqual({ kind: "BEAT", doorToken: "opaque token", beatId: "001" });
    expect(readReportTarget("#door=only")).toBeNull();
    expect(readReportTarget("")).toBeNull();
  });
  it("mounts the report object for the fragment (anonymous: asks to log in)", async () => {
    window.history.replaceState(null, "", "/report#door=opaque-visitor-token-1&beat=001");
    mount(<ReportPage />);
    expect(host.querySelector('[aria-label="Log in to report"]')).not.toBeNull();
    window.history.replaceState(null, "", "/");
  });
});

describe("owner moderation", () => {
  it("counts a hold in Account until opening the Inbox and retries a failed notices read", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reply(200, { holds: [hold] }))
      .mockResolvedValueOnce(reply(503, {}))
      .mockResolvedValueOnce(reply(200, { holds: [hold] }))
      .mockResolvedValueOnce(reply(200, { holds: [hold, { ...hold, holdId: "mh-2", targetKind: "PROFILE" }] }));
    const api = apiWith(fetch);
    const getBeat = vi.fn(async () => subject);
    function Page() {
      const moderation = useOwnerModeration({ api, getBeat });
      const { inbox } = useSocialView();
      return <>
        <AccountMenu canUpgrade={false} notices={Boolean(moderation.inboxNotices)} moderationUnread={moderation.unread} onAction={vi.fn()} />
        {inbox && <InboxObject social={false} notices={moderation.inboxNotices} onClose={socialView.closeInbox} />}
      </>;
    }
    await act(async () => root.render(<Page />));
    const dot = () => host.querySelector('[aria-label="Unread notices"]');
    expect(dot()).not.toBeNull();
    await click(host.querySelector('[aria-label="Account"]')!);
    const inboxItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith("Inbox"))!;
    expect(inboxItem.textContent).toContain("1");
    await click(inboxItem);
    expect(host.textContent).toContain("Notices unavailable");
    await click(button("Try again"));
    expect(host.textContent).toContain("Haze is hidden from others");
    expect(host.textContent).not.toContain("Notices unavailable");
    expect(dot()).toBeNull();
    await act(async () => socialView.closeInbox());
    expect(dot()).not.toBeNull();
  });

  it("shows the owner's dated notice, opens an appeal from Inbox and records the response", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      init?.method === "GET" ? reply(200, { holds: [hold] }) : reply(201, appeal));
    const api = apiWith(fetch);
    const getBeat = vi.fn(async () => subject);
    const beat = { id: target.beatId, name: subject.title } as Beat;
    function Page() {
      const moderation = useOwnerModeration({ api, beat, getBeat });
      const { inbox } = useSocialView();
      // The one Inbox (the social object), here without friends: it shows the moderation rows the hook hands it.
      return <><section>{moderation.beatNotice}</section><button onClick={socialView.openInbox}>Open Inbox</button>
        {inbox && <InboxObject social={false} notices={moderation.inboxNotices} onClose={socialView.closeInbox} />}{moderation.layer}</>;
    }
    await act(async () => root.render(<Page />));
    expect(host.textContent).toContain("Hidden after a copyright report · Dec 14 · Only you can see and play it");
    expect(host.textContent).toContain("You can appeal until");
    await click(button("Open Inbox"));
    const inbox = host.querySelector('[aria-label="Inbox"]')!;
    expect(inbox.textContent).toContain("Haze is hidden from others");
    expect(inbox.querySelector('[aria-label="Unread"]')).not.toBeNull();
    await click(inbox.querySelectorAll("button")[1]);
    fill("Your answer", "My license");
    fill("Link", "https://example.invalid/license");
    await click(button("Send appeal"));
    const [url, init] = fetch.mock.calls.find(([, request]) => request?.method === "POST")!;
    expect(url).toBe(`https://catalog.invalid/catalog/v1/moderation/reports/${reportId}/appeal`);
    expect(init?.headers).toMatchObject({ "X-Catalog-Era": "era-one", "X-Catalog-Epoch": "1", "Idempotency-Key": expect.any(String) });
    expect(JSON.parse(String(init?.body))).toEqual({ statement: "My license", evidence: [{ url: "https://example.invalid/license" }] });
    // The appeal took the Inbox's place and gave it back.
    expect(host.querySelector('[aria-label="Appeal"]')).toBeNull();
    expect(host.querySelector('[aria-label="Inbox"]')?.textContent).toContain("Appeal sent");
    expect(button("Appeal")).toBeUndefined();
  });

  it.each([
    ["APPEAL_EXISTS", "already has an appeal"],
    ["APPEAL_WINDOW_CLOSED", "appeal window has closed"],
  ])("handles %s without resubmitting", async (code, message) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(refused(409, code));
    mount(<AppealObject api={apiWith(fetch)} hold={hold} subject={subject} onClose={vi.fn()} onResult={vi.fn()} />);
    fill("Your answer", "Evidence");
    await click(button("Send appeal"));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(button("Send appeal").disabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not offer an appeal after the deadline", () => {
    mount(<ModerationNotice hold={{ ...hold, appealUntil: "2020-01-01T00:00:00Z" }} onAppeal={vi.fn()} />);
    expect(button("Appeal")).toBeUndefined();
    expect(host.textContent).toContain("The appeal window has closed");
  });
});
