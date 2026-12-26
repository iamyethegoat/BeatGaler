// @vitest-environment jsdom
// The Inbox, the header's entry and People, on the /social/v1 manifest's double.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ api: null as unknown }));
vi.mock("../../src/features/social/socialApi", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/features/social/socialApi")>();
  return { ...real, socialApi: () => holder.api };
});

import { inboxRow, inboxRows } from "../../src/features/social/inbox/inboxRows";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createCatalogCopies, createSaveCopyAction } from "../../src/features/library/catalog/catalogCopies";
import { SendToFriend } from "../../src/features/social/send/SendToFriend.tsx";
import type { Beat } from "../../src/types";
import { InboxObject } from "../../src/features/social/inbox/InboxObject";
import { AccountMenu, PlacesMenu } from "../../src/features/library/shell/HeaderMenus";
import { PeoplePlace } from "../../src/features/social/people/PeoplePlace";
import { setOwnerLooksSource } from "../../src/features/looks/ownerLooks";
import { inboxSummary } from "../../src/features/social/inboxSummary";
import { socialView } from "../../src/features/social/socialView";
import { card, createSocialFake, notice, person } from "../helpers/socialFakeApi";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const NOW = Date.parse("2026-12-18T10:00:00.000Z");

let fake: ReturnType<typeof createSocialFake>;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fake = createSocialFake();
  holder.api = fake.api;
  host = document.createElement("div"); document.body.appendChild(host);
  root = createRoot(host);
  // ResizeObserver (the sphere) is not in jsdom.
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} disconnect() {} };
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => { act(() => root.unmount()); host.remove(); socialView.closeInbox(); socialView.go("gallery"); });

const flush = async () => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const render = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); await flush(); };
const buttons = (label: string) => Array.from(document.querySelectorAll("button")).filter((button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label);
const click = async (element: Element | undefined) => { if (!element) throw new Error("nothing to click"); await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const rowTitles = () => Array.from(host.querySelectorAll(".bg-row-text > b")).map((title) => title.textContent);

describe("inboxRows", () => {
  it("one row per known kind; a kind the Web does not know is left out", () => {
    const rows = inboxRows([
      notice(9, "FRIEND_REQUEST", { subject: { requestId: "r1" }, actions: ["ACCEPT", "DECLINE"], updatedAt: "2026-12-16T10:00:00.000Z" }),
      notice(8, "FRIEND_ACCEPTED", { actor: card("okto"), unread: false, updatedAt: "2026-12-18T07:00:00.000Z" }),
      notice(7, "COWORK_INVITE"),
      notice(6, "COPY_SAVED", { actor: null, count: 3, subject: { beatId: "b1", name: "Haze", actors: [card("sol.wav")] } }),
      notice(5, "COPY_SAVED", { actor: null, count: 2, subject: { beatId: "b2", name: "Kairo", actors: [] } }),
      notice(4, "PACK_ACTIVITY", { actor: null, count: 10, subject: { doorId: "d", packName: "Dark pack", opens: 6, downloads: 4, actors: [card("nine")] } }),
      notice(3, "PACK_ACTIVITY", { actor: null, count: 2, subject: { doorId: "d", packName: "Dark pack", opens: 2, downloads: 0 } }),
      notice(2, "BEAT_RECEIVED", { subject: { ownerId: "u-mika", doorId: "d2", beats: [{ beatId: "b", name: "Haze", bpm: 104, key: "Gm" }], beatCount: 1 }, actions: ["PLAY"] }),
    ], NOW);
    expect(rows.map((row) => row.seq)).toEqual([9, 8, 6, 5, 4, 3, 2]);
    expect(rows[0]).toMatchObject({ title: [{ bold: "mika" }, " sent you a friend request"], actions: ["ACCEPT", "DECLINE"], requestId: "r1", meta: "2d", unread: true });
    expect(rows[1]).toMatchObject({ title: [{ bold: "okto" }, " accepted your friend request"], actions: [], meta: "3h", unread: false });
    expect(rows[2].title).toEqual([{ bold: "sol.wav" }, " and 2 others", " saved a copy of ", { bold: "Haze" }]);
    expect(rows[3]).toMatchObject({ actor: null, title: ["2 people", " saved a copy of ", { bold: "Kairo" }] });
    expect(rows[4]).toMatchObject({ title: [{ bold: "nine" }, " opened your Quick Pack"], note: "Dark pack · 6 opens · 4 downloads" });
    expect(rows[5]).toMatchObject({ title: ["Someone", " opened your Quick Pack"], note: "Dark pack · 2 opens" });
    expect(rows[6]).toMatchObject({ title: [{ bold: "mika" }, " sent you a beat"], note: "Haze · 104 BPM · Gm", actions: [] });
  });

  it("a friend request without its actor or its request is not shown", () => {
    expect(inboxRow(notice(1, "FRIEND_REQUEST", { subject: {} }), NOW)).toBeNull();
    expect(inboxRow(notice(2, "FRIEND_ACCEPTED", { actor: null }), NOW)).toBeNull();
  });
});

describe("Inbox", () => {
  const mount = async (onClose = vi.fn(), onChanged = vi.fn()) => { await render(<InboxObject api={fake.api} onClose={onClose} onChanged={onChanged} now={() => NOW} />); return { onClose, onChanged }; };

  it("fits few notices and keeps scrolling available; empty, it says so", async () => {
    await mount();
    const list = host.querySelector<HTMLElement>(".bg-list")!;
    expect(list.style.height).toBe("");
    expect(list.style.maxHeight).toBe("352px");
    expect(list.style.overflowY).toBe("auto");
    expect(rowTitles()).toEqual(["Nothing new"]);
  });

  it("the X removes a notice at once and puts it back if Galer Cloud refuses", async () => {
    fake.state.inbox = [notice(3, "FRIEND_ACCEPTED", { actor: card("okto") }), notice(2, "FRIEND_ACCEPTED", { actor: card("lune") })];
    await mount();
    fake.state.fail.set("DELETE /inbox/:seq", { status: 503, code: "UNAVAILABLE" });
    await click(buttons("Remove")[0]);
    expect(rowTitles()).toEqual(["okto accepted your friend request", "lune accepted your friend request"]);
    expect(document.querySelector("[role=alert]")?.textContent).toContain("Something went wrong");
    await click(buttons("Remove")[0]);
    expect(rowTitles()).toEqual(["lune accepted your friend request"]);
    expect(fake.callsTo("DELETE", "/inbox/3")).toHaveLength(2);
  });

  it("Accept answers the request with an idempotency key; the notice leaves; closing marks read up to the newest shown", async () => {
    fake.state.inbox = [notice(5, "FRIEND_REQUEST", { subject: { requestId: "r-5" }, actions: ["ACCEPT", "DECLINE"] }), notice(4, "FRIEND_ACCEPTED", { actor: card("okto"), unread: false })];
    const { onChanged } = await mount();
    expect(host.querySelectorAll(".bg-row-dot")).toHaveLength(1);
    await click(buttons("Accept")[0]);
    const [accept] = fake.callsTo("POST", "/friends/requests/r-5/accept");
    expect(accept.headers["idempotency-key"]).toBeTruthy();
    expect(rowTitles()).toEqual(["okto accepted your friend request"]);
    expect(onChanged).toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(host);
    await flush();
    expect(fake.callsTo("POST", "/inbox/read").map((call) => call.body)).toEqual([{ throughSeq: 5 }]);
  });

  it("Decline that fails brings the request back", async () => {
    fake.state.inbox = [notice(5, "FRIEND_REQUEST", { subject: { requestId: "r-5" }, actions: ["ACCEPT", "DECLINE"] })];
    await mount();
    fake.state.fail.set("POST /friends/requests/:id/decline", { status: 503, code: "UNAVAILABLE" });
    await click(buttons("Decline")[0]);
    expect(rowTitles()).toEqual(["mika sent you a friend request"]);
  });

  it("nothing unread shown: closing does not mark anything", async () => {
    fake.state.inbox = [notice(4, "FRIEND_ACCEPTED", { unread: false })];
    await mount();
    act(() => root.unmount());
    root = createRoot(host);
    await flush();
    expect(fake.callsTo("POST", "/inbox/read")).toHaveLength(0);
  });

  it("downloads and saves a received beat, keeps Play, and opens an existing copy", async () => {
    const received = (seq: number, actions: string[]) => notice(seq, "BEAT_RECEIVED", {
      subject: { beats: [{ beatId: `b${seq}`, name: `Beat ${seq}`, bpm: "140", key: "Gm" }], beatCount: 1 }, actions,
    });
    fake.state.inbox = [
      received(4, ["PLAY", "SAVE"]),
      received(1, ["PLAY", "SAVE"]),
    ];
    const saveCopy = vi.fn(async ({ beatId }: { beatId: string }) => {
      if (beatId === "b1") throw new CatalogApiError(409, "ALREADY_SAVED", "already saved", { beatId: "old-copy" });
      return { beatId: "new-copy", replay: false, slots: ["MASTER"], copy: { sourceOwnerId: "u-mika", sourceBeatId: beatId, savedAt: "2026-12-17" } };
    });
    const openCopy = vi.fn(), setNotice = vi.fn(), refresh = vi.fn(), onClose = vi.fn();
    const onSaveCopy = createSaveCopyAction({ copies: createCatalogCopies({ commands: { saveCopy } }), openCopy, setNotice, refresh });
    const acquire = vi.fn();
    const audio = [0xff, 0xfb, 0x90, 0x00, 1, 2, 3];
    const cover = [0x89, 0x50, 0x4e, 0x47, 9];
    const file = vi.fn(async (_owner: string, beatId: string, slot: string) => {
      if (slot === "ARTWORK") return { blob: new Blob([new Uint8Array(cover)], { type: "image/png" }), mime: "image/png" };
      const mime = beatId === "b1" ? "audio/wav" : "audio/mpeg";
      return { blob: new Blob([new Uint8Array(audio)], { type: mime }), mime };
    });
    const saved: Blob[] = [];
    const urls = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = vi.fn((blob: Blob) => { saved.push(blob); return `blob:saved-${saved.length}`; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      await render(<InboxObject api={fake.api} onClose={onClose} onSaveCopy={onSaveCopy} acquire={acquire} file={file} />);
      expect(buttons("Play")).toHaveLength(2);
      expect(buttons("Save a copy")).toHaveLength(2);
      await click(buttons("Download Beat 4")[0]);
      // The same download as a shared link: the MP3 and its cover, never stems or project.
      expect(file.mock.calls.map(([owner, beat, slot]) => [owner, beat, slot])).toEqual([["u-mika", "b4", "MASTER"], ["u-mika", "b4", "ARTWORK"]]);
      expect(acquire).not.toHaveBeenCalled();
      expect(save.mock.instances[0]).toMatchObject({ href: "blob:saved-1", download: "Beat 4.mp3" });
      const bytes = new Uint8Array(await readBlobAsArrayBuffer(saved[0]));
      const text = Array.from(bytes).filter((c) => c > 0 && c < 0xfe).map((c) => String.fromCharCode(c)).join(""); // UTF-16 text frames read as plain text
      expect(text.startsWith("ID3")).toBe(true);
      for (const frame of ["TIT2", "TPE1", "TBPM", "TKEY", "APIC"]) expect(text).toContain(frame);
      for (const value of ["Beat 4", "mika", "140", "Gm", "image/png"]) expect(text).toContain(value);
      expect(text).toContain(String.fromCharCode(...cover)); // the cover itself
      expect(Array.from(bytes.slice(-audio.length))).toEqual(audio); // the audio untouched after the tag
      await click(buttons("Download Beat 1")[0]);
      expect(save.mock.instances[1]).toMatchObject({ download: "Beat 1.wav" }); // the extension follows the file's type
      expect(Array.from(new Uint8Array(await readBlobAsArrayBuffer(saved[1])))).toEqual(audio); // ID3 is for MP3 only
      expect(file.mock.calls.every(([, , slot]) => slot === "MASTER" || slot === "ARTWORK")).toBe(true);
    } finally { save.mockRestore(); URL.createObjectURL = urls.create; URL.revokeObjectURL = urls.revoke; }
    await click(buttons("Save a copy")[0]);
    expect(saveCopy).toHaveBeenCalledWith({ ownerId: "u-mika", beatId: "b4" }, expect.any(String));
    expect(buttons("Saved")[0].disabled).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
    await click(buttons("Save a copy")[0]);
    expect(openCopy).toHaveBeenCalledWith("old-copy");
    expect(onClose).toHaveBeenCalledOnce();

    fake.state.inbox[0] = { ...fake.state.inbox[0], saved: true };
    act(() => root.unmount());
    root = createRoot(host);
    await render(<InboxObject api={fake.api} onClose={onClose} onSaveCopy={onSaveCopy} acquire={vi.fn()} />);
    expect(buttons("Play")).toHaveLength(2);
    expect(buttons("Save a copy")).toHaveLength(1);
    expect(buttons("Saved")[0].disabled).toBe(true);
  });
});

describe("header and People", () => {
  const menuItems = () => Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => `${item.textContent}${(item as HTMLButtonElement).disabled ? " (off)" : ""}`);

  it("friends off in Galer Cloud: People and Inbox stay Coming soon and there is no dot", async () => {
    fake.state.off = true;
    await render(<><PlacesMenu /><AccountMenu onAction={() => {}} /></>);
    await click(buttons("Account")[0]);
    expect(menuItems()).toContain("InboxComing soon (off)");
    expect(host.querySelector(".bgs-account-dot")).toBeNull();
    await click(buttons("Places")[0]);
    expect(menuItems()).toContain("PeopleComing soon (off)");
  });

  it("friends off but moderation notices on: the same Inbox entry opens, and the Inbox shows only those rows without asking for social notices", async () => {
    fake.state.off = true;
    await render(<AccountMenu notices onAction={() => {}} />);
    await click(buttons("Account")[0]);
    expect(menuItems()).toContain("Inbox");
    await click(buttons("Inbox")[0]);
    expect(socialView.get().inbox).toBe(true);
    const inbox = vi.fn(fake.api.inbox);
    await render(<InboxObject api={{ ...fake.api, inbox }} social={false} notices={[<p key="n">A beat is hidden from others</p>]} onClose={vi.fn()} />);
    expect(host.textContent).toContain("A beat is hidden from others");
    expect(host.textContent).not.toContain("Nothing new");
    expect(inbox).not.toHaveBeenCalled();
  });

  it("the dot comes with unread notices and goes when they are read; the Inbox entry opens the Inbox", async () => {
    fake.state.summary = { unread: 2, pendingRequests: 1, version: 7 };
    await render(<AccountMenu onAction={() => {}} />);
    expect(host.querySelector(".bgs-account-dot")).not.toBeNull();
    await click(buttons("Account")[0]);
    expect(menuItems()).toContain("Inbox2");
    await click(buttons("Inbox2")[0]);
    expect(socialView.get().inbox).toBe(true);
    fake.state.summary = { unread: 0, pendingRequests: 1, version: 8 };
    await act(async () => { inboxSummary().refresh(); });
    await flush();
    expect(host.querySelector(".bgs-account-dot")).toBeNull();
  });

  it("People: each person wears their own picture (the plain silhouette until they make one), with name, number and line", async () => {
    const mika = person("mika"), nine = person("nine");
    Object.assign(mika.user, { line: "Producer", number: 0 });
    fake.state.people = [mika, nine];
    setOwnerLooksSource({ users: async () => ({ "u-mika": { layers: [{ slot: "BACKGROUND", itemId: "red", asset: { kind: "COLOR", color: "#ff0000" } }] } }) });
    await render(<PeoplePlace header={null} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    const orb = (name: string) => host.querySelector(`[data-person="${name}"]`)!;
    expect(orb("mika").querySelector('.bgl-look rect[fill="#ff0000"]')).not.toBeNull();
    expect(orb("mika").textContent).toBe("mika #0Producer");
    expect(orb("nine").querySelector(".bgl-look[data-empty]")).not.toBeNull();
    expect(orb("nine").textContent).toBe("nine");
    await click(orb("mika"));
    expect(document.querySelector(".bgs-person")!.textContent).toContain("mika #0Producer");
    setOwnerLooksSource(null);
  });

  it("two people turn too: the ring moves by itself", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
    fake.state.people = [person("mika"), person("nine")];
    await render(<PeoplePlace header={null} />);
    const place = () => host.querySelector<HTMLElement>('[data-person="mika"]')!.style.getPropertyValue("--orb-scale");
    const before = place();
    for (let t = 1; t <= 30; t += 1) act(() => frames.splice(0).forEach((run) => run(t * 50)));
    expect(place()).not.toBe(before);
    vi.unstubAllGlobals();
  });

  it("People: Everyone / Friends, search from two letters, Requests opens the Inbox", async () => {
    fake.state.summary = { unread: 0, pendingRequests: 2, version: 9 };
    fake.state.people = [person("mika", "FRIEND"), person("sol.wav"), person("nine")];
    await render(<PeoplePlace header={null} />);
    expect(Array.from(host.querySelectorAll(".lab-people-orb")).map((orb) => orb.getAttribute("data-person"))).toEqual(["mika", "sol.wav", "nine"]);
    await click(buttons("Friends")[0]);
    expect(fake.callsTo("GET", "/people").at(-1)?.query.get("filter")).toBe("friends");
    expect(Array.from(host.querySelectorAll(".lab-people-orb")).map((orb) => orb.getAttribute("data-person"))).toEqual(["mika"]);
    await click(buttons("Everyone")[0]);
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!;
    const type = async (text: string) => {
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
      await flush();
    };
    await type("s");
    expect(fake.callsTo("GET", "/people").every((call) => !call.query.has("q"))).toBe(true);
    expect(Array.from(host.querySelectorAll(".lab-people-orb")).map((orb) => orb.getAttribute("data-person"))).toEqual(["sol.wav"]);
    await type("so");
    expect(fake.callsTo("GET", "/people").at(-1)?.query.get("q")).toBe("so");
    await type("unmatched");
    expect(host.querySelector(".lab-people-orb")).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("No people found");
    const requests = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Requests"));
    expect(requests?.textContent).toBe("Requests2");
    await click(requests);
    expect(socialView.get().inbox).toBe(true);
  });

  it("the card: Add friend → Requested (and back), the sphere stops while it is open; no Follow anywhere", async () => {
    fake.state.people = [person("sol.wav")];
    await render(<PeoplePlace header={null} />);
    const sphere = () => host.querySelector(".lab-people-sphere")!;
    expect(sphere().getAttribute("data-paused")).toBe("false");
    await click(host.querySelector('[data-person="sol.wav"]')!);
    expect(sphere().getAttribute("data-paused")).toBe("true");
    expect(document.querySelector(".bgs-person h2")?.textContent).toBe("sol.wav");
    expect(document.querySelector(".bgs-person a")?.getAttribute("href")).toBe("/sol.wav");
    expect(document.body.textContent).not.toMatch(/Follow/);
    await click(buttons("Add friend")[0]);
    expect(fake.callsTo("POST", "/friends/requests")[0].body).toEqual({ userId: "u-sol.wav" });
    expect(buttons("Requested")).toHaveLength(1);
    await click(buttons("Requested")[0]);
    expect(fake.callsTo("POST", "/friends/requests/r-u-sol.wav/cancel")).toHaveLength(1);
    expect(buttons("Add friend")).toHaveLength(1);
    await click(buttons("Close").at(-1));
    expect(sphere().getAttribute("data-paused")).toBe("false");
  });

  it("links a friend in Friends only when the public handle belongs to that friend", async () => {
    const friend = person("mika", "FRIEND");
    fake.state.people = [friend];
    const api = { ...fake.api, people: vi.fn(fake.api.people) };
    api.people.mockImplementationOnce(async () => ({ items: [], next: null }));
    await render(<PeoplePlace header={null} api={api} />);
    await click(buttons("Friends")[0]);
    api.people.mockResolvedValueOnce({ items: [{ ...friend, user: card("mika", "other-user") }], next: null });
    await click(host.querySelector('[data-person="mika"]')!);
    expect(document.querySelector(".bgs-person a")).toBeNull();
    await click(buttons("Close").at(-1));
    await click(host.querySelector('[data-person="mika"]')!);
    expect(document.querySelector(".bgs-person a")?.getAttribute("href")).toBe("/mika");
  });

  it("a request from them is accepted on the card", async () => {
    fake.state.people = [person("lune", "INCOMING")];
    fake.state.relationships.set("u-lune", { relationship: "INCOMING", requestId: "r-9" });
    await render(<PeoplePlace header={null} />);
    await click(host.querySelector('[data-person="lune"]')!);
    await click(buttons("Accept request")[0]);
    expect(fake.callsTo("POST", "/friends/requests/r-9/accept")).toHaveLength(1);
    expect(buttons("Add friend")).toHaveLength(0);
    expect(buttons("Accept request")).toHaveLength(0);
  });
});

describe("Send to friend", () => {
  it("sends just the selected beat and recipient", async () => {
    fake.state.people = [person("nine", "FRIEND")];
    const send = vi.fn().mockResolvedValue({});
    const beat = { id: "b", name: "Haze", bpm: "84", key: "A" } as Beat;
    await render(<SendToFriend beats={[beat]} send={send} onClose={vi.fn()} onSent={vi.fn()} />);
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(0);
    await click(Array.from(host.querySelectorAll(".bg-row-text b")).find(el => el.textContent === "nine"));
    await click(buttons("Send to 1 friend")[0]);
    expect(send.mock.calls[0][0]).toEqual({ beatIds: ["b"], toUserIds: ["u-nine"] });
  });

  it("lists only friends, translates errors and retries with the same key", async () => {
    fake.state.people = [person("nine", "FRIEND"), person("stranger"), person("waiting", "OUTGOING")];
    const send = vi.fn().mockRejectedValueOnce(new CatalogApiError(409, "NOT_FRIENDS", "internal")).mockResolvedValue({});
    const done = vi.fn();
    await render(<SendToFriend beats={[{ id: "b", name: "Haze", bpm: "84", key: "A" } as Beat]} send={send} onClose={vi.fn()} onSent={done} />);
    expect(rowTitles()).toContain("nine");
    expect(rowTitles()).not.toContain("stranger");
    expect(rowTitles()).not.toContain("waiting");
    await click(Array.from(host.querySelectorAll(".bg-row-text b")).find(el => el.textContent === "nine"));
    await click(buttons("Send to 1 friend")[0]);
    expect(host.textContent).toContain("only send beats to current friends");
    expect(host.textContent).not.toContain("NOT_FRIENDS");
    await click(buttons("Send to 1 friend")[0]);
    expect(send.mock.calls[0][0]).toEqual({ beatIds: ["b"], toUserIds: ["u-nine"] });
    expect(send.mock.calls[0][1]).toBeTruthy();
    expect(send.mock.calls[1][1]).toBe(send.mock.calls[0][1]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("offers removal after a denied Play", async () => {
    fake.state.inbox = [notice(9, "BEAT_RECEIVED", { actions: ["PLAY"], subject: { beats: [{ beatId: "b", name: "Haze" }] } })];
    const acquire = vi.fn().mockRejectedValue(new CatalogApiError(404, "NOT_FOUND", "hidden"));
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    try {
      await render(<InboxObject api={fake.api} acquire={acquire} onClose={vi.fn()} />);
      await click(buttons("Play")[0]);
      expect(acquire).toHaveBeenCalledWith("u-mika", "b", expect.any(AbortSignal));
      expect(host.textContent).toContain("No longer available");
      await click(buttons("Remove").find(button => button.textContent === "Remove"));
      expect(host.textContent).not.toContain("Haze");
    } finally { pause.mockRestore(); }
  });
});
