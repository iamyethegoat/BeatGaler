// @vitest-environment jsdom
// Ola 6 · Cowork on the Web: «Invite to collaborate» (beat, folder, the invite link, who is in), the Inbox invitation (Accept / Decline on the
// grant with its If-Match, a grant that changed meanwhile, one that is gone, Open), the /collab page and the capability switch. Against the
// doubles of /catalog/v1/cowork (tests/helpers/ola6FakeServer.ts) and /social/v1 (tests/helpers/socialFakeApi.ts).
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BeatCard from "../../src/components/BeatCard";
import type { Beat } from "../../src/types";
import { createCatalogCoworkApi } from "../../src/features/library/catalog/catalogCoworkApi";
import { InviteToCollaborate, type InviteSubject } from "../../src/features/social/cowork/InviteToCollaborate";
import { isSharedWithMe } from "../../src/features/social/cowork/useCoworkInvite";
import { CollabPrompt } from "../../src/features/social/cowork/CollabPage";
import { useCoworkOpen, type CoworkOpenRequest } from "../../src/features/social/cowork/coworkOpen";
import { InboxObject } from "../../src/features/social/inbox/InboxObject";
import { socialView } from "../../src/features/social/socialView";
import { grantId, ola6Server, type FakeGrant } from "../helpers/ola6FakeServer";
import { card, createSocialFake, notice, person } from "../helpers/socialFakeApi";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ME = { era: "era-me", epoch: "4" };
const OWNER = { era: "era-owner", epoch: "7" };
const libraries = { "u-me": ME, "u-mika": OWNER };
const coworkOf = (fetchImpl: typeof fetch) => createCatalogCoworkApi({ fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "csrf-1", headers: () => ME });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ""; socialView.closeInbox(); window.history.replaceState(null, "", "/"); });

const flush = async () => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const render = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); await flush(); };
const button = (label: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
const click = async (element: Element | null | undefined) => { if (!element) throw new Error("nothing to click"); await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const rowWith = (text: string) => Array.from(document.querySelectorAll<HTMLElement>(".bg-row")).find((row) => row.textContent?.includes(text));
const text = () => document.body.textContent ?? "";

const BEAT: InviteSubject = { kind: "BEAT", id: "b-haze", name: "Haze", image: null, note: "84 BPM · A" };
const FOLDER: InviteSubject = { kind: "FOLDER", id: "fo-night", name: "Night shift", image: null, note: "Folder · 21 beats" };
const mine = (n: number, patch: Partial<FakeGrant>): FakeGrant => ({ grantId: grantId(n), ownerId: "u-me", guestId: null, state: "PENDING", version: 1, target: "FOLDER", targetId: "fo-night", name: "Night shift", beatIds: [], ...patch });

function invite(subject: InviteSubject, grants: FakeGrant[] = [], friends = ["mika", "sol.wav", "nine", "okto"]) {
  const server = ola6Server(undefined, { viewerId: "u-me", libraries, grants, friends: friends.map((f) => `u-${f}`) });
  const social = createSocialFake();
  social.state.people = friends.map((f) => person(f, "FRIEND"));
  const notify = vi.fn(), onClose = vi.fn(), writeText = vi.fn(async () => {});
  const node = <InviteToCollaborate api={coworkOf(server.fetchImpl)} subject={subject} social={social.api} notify={notify} onClose={onClose} writeText={writeText} />;
  return { server, notify, onClose, writeText, node };
}

describe("Invite to collaborate", () => {
  it("a beat: pick a friend, see what they will be able to do, invite them with the signed-in library's context and a key", async () => {
    const t = invite(BEAT);
    await render(t.node);
    expect(text()).toContain("Your friend will be able to");
    expect(text()).toContain("Replace the audio, WAV, project and cover");
    expect(text()).not.toContain("every beat you add to this folder later");
    expect(button("Invite")?.disabled).toBe(true);
    await click(rowWith("mika"));
    expect(text()).toContain("mika will be able to");
    await click(button("Invite mika"));
    const sent = t.server.calls.find((c) => c.path === "/cowork/invites")!;
    expect(sent.body).toEqual({ friendId: "u-mika", beatId: "b-haze" });
    expect(sent.headers).toMatchObject({ "x-catalog-era": "era-me", "x-catalog-epoch": "4", "x-beatgaler-csrf": "csrf-1" });
    expect(sent.headers["idempotency-key"]).toBeTruthy();
    expect(t.notify).toHaveBeenCalledWith({ tone: "success", text: "Invitation sent to mika" });
    expect(t.onClose).toHaveBeenCalled();
  });

  it("an invitation refused (no longer friends) says so and keeps the window", async () => {
    const t = invite(BEAT);
    await render(t.node);
    t.server.state.friends = ["u-sol.wav"];
    await click(rowWith("mika"));
    await click(button("Invite mika"));
    expect(document.querySelector("[role=alert]")?.textContent).toBe("You can only invite current friends.");
    expect(t.onClose).not.toHaveBeenCalled();
  });

  it("a folder: says it reaches beats added later and lists who is in; Remove revokes and Cancel cancels, each with its If-Match", async () => {
    const t = invite(FOLDER, [mine(1, { guestId: "u-nine", state: "ACTIVE", version: 2 }), mine(2, { guestId: "u-okto" }), mine(3, { guestId: "u-mika", targetId: "fo-other", name: "Other" })]);
    await render(t.node);
    expect(text()).toContain("All of it on every beat you add to this folder later");
    expect(rowWith("nine")?.textContent).toContain("Collaborating");
    expect(rowWith("okto")?.textContent).toContain("Invited · waiting for an answer");
    expect(rowWith("mika")?.textContent).not.toContain("Collaborating"); // a grant on another folder
    await click(rowWith("nine")!.querySelector("button"));
    const revoke = t.server.calls.find((c) => c.path === `/cowork/${grantId(1)}/revoke`)!;
    expect(revoke.headers).toMatchObject({ "if-match": '"2"', "x-catalog-era": "era-me" });
    expect(t.notify).toHaveBeenCalledWith({ tone: "success", text: "nine no longer has access" });
    expect(rowWith("nine")?.querySelector("button")).toBeFalsy();
    await click(rowWith("okto")!.querySelector("button"));
    expect(t.server.calls.find((c) => c.path === `/cowork/${grantId(2)}/cancel`)?.headers["if-match"]).toBe('"1"');
    expect(t.notify).toHaveBeenCalledWith({ tone: "success", text: "Invitation cancelled" });
    expect(rowWith("okto")?.textContent).not.toContain("waiting");
  });

  it("Remove on a grant that changed meanwhile says so and reads it again", async () => {
    const grants = [mine(1, { guestId: "u-nine", state: "ACTIVE", version: 2 })];
    const t = invite(FOLDER, grants);
    await render(t.node);
    grants[0].version = 3;
    await click(rowWith("nine")!.querySelector("button"));
    expect(document.querySelector("[role=alert]")?.textContent).toBe("This changed meanwhile. Try again.");
    await click(rowWith("nine")!.querySelector("button"));
    expect(t.server.calls.filter((c) => c.path.endsWith("/revoke")).map((c) => c.headers["if-match"])).toEqual(['"2"', '"3"']);
  });

  it("Copy invite link copies the one-time /collab link; the open link is listed and can be cancelled", async () => {
    const t = invite(BEAT);
    await render(t.node);
    expect(text()).toContain("One person · 7 days · you become friends");
    await click(button("Copy"));
    expect(t.server.calls.find((c) => c.path === "/cowork/links")?.body).toEqual({ beatId: "b-haze" });
    expect(t.writeText).toHaveBeenCalledWith(`${window.location.origin}/collab#tok-1`);
    expect(t.notify).toHaveBeenCalledWith({ tone: "success", text: "Invite link copied" });
    expect(rowWith("Not used yet")).toBeTruthy();
    await click(rowWith("Not used yet")!.querySelector("button"));
    expect(t.server.calls.some((c) => c.path === `/cowork/${grantId(1)}/cancel`)).toBe(true);
    expect(t.notify).toHaveBeenCalledWith({ tone: "success", text: "Invite link cancelled" });
    expect(rowWith("Not used yet")).toBeFalsy();
  });
});

describe("the menus", () => {
  beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
  afterEach(() => { vi.restoreAllMocks(); });
  const beat = (patch: Partial<Beat> = {}) => ({ id: "b-1", name: "Haze", bpm: "84", key: "A", tags: [], rating: 0, ...patch }) as unknown as Beat;
  const noop = () => {};
  const menuOf = async (props: { beat: Beat; onInvite?: (beat: Beat) => void }) => {
    await render(<BeatCard {...props} playing={false} selected={false} selectedCount={0} selectMode={false} onPlay={noop} onDetail={noop} onEdit={noop}
      onDelete={noop} onAddToQueue={noop} onCloudFiles={noop} onBulkEdit={noop} onBulkDelete={noop} onToggleSelect={noop} />);
    await click(button(`More options for ${props.beat.name}`));
    return Array.from(document.querySelectorAll(".bg-card-menu button")).map((b) => b.textContent?.trim());
  };

  it("my beat has «Invite to collaborate» (it opens the window for that beat); a saved copy and the capability off do not", async () => {
    const onInvite = vi.fn();
    expect(await menuOf({ beat: beat(), onInvite })).toContain("Invite to collaborate");
    await click(button("Invite to collaborate"));
    expect(onInvite).toHaveBeenCalledWith(expect.objectContaining({ id: "b-1" }));
    act(() => root.unmount()); document.body.innerHTML = ""; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    expect(await menuOf({ beat: beat({ copy: { savedAt: "2026-12-01" } } as Partial<Beat>), onInvite })).not.toContain("Invite to collaborate");
    act(() => root.unmount()); document.body.innerHTML = ""; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    expect(await menuOf({ beat: beat() })).not.toContain("Invite to collaborate");
  });

  it("a beat a friend shares with me is not mine to share", () => {
    expect(isSharedWithMe({ id: "b", owner: { userId: "u-mika" } })).toBe(true);
    expect(isSharedWithMe({ id: "b", owner: null })).toBe(false);
    expect(isSharedWithMe({ id: "b" })).toBe(false);
  });
});

describe("Inbox invitations", () => {
  const invitation = (seq = 7, target: "BEAT" | "FOLDER" = "BEAT", name = "Haze") =>
    notice(seq, "COWORK_INVITE", { actor: card("mika"), subject: { grantId: grantId(1), target, name }, actions: ["ACCEPT", "DECLINE"] });
  const received = (patch: Partial<FakeGrant> = {}): FakeGrant => ({ grantId: grantId(1), ownerId: "u-mika", guestId: "u-me", state: "PENDING", version: 1, target: "BEAT", targetId: "b-haze", name: "Haze", beatIds: ["b-haze"], ...patch });
  function inbox(grants: FakeGrant[], { cowork = true, wrap }: { cowork?: boolean; wrap?: (inner: typeof fetch) => typeof fetch } = {}) {
    const social = createSocialFake();
    social.state.inbox = [invitation()];
    const server = ola6Server(undefined, { viewerId: "u-me", libraries, grants });
    const onClose = vi.fn();
    const onCoworkAccepted = vi.fn();
    const node = <InboxObject api={social.api} cowork={cowork ? coworkOf(wrap ? wrap(server.fetchImpl) : server.fetchImpl) : null} onClose={onClose} onCoworkAccepted={onCoworkAccepted} />;
    return { social, server, onClose, onCoworkAccepted, node };
  }

  it("shows who invited me to what; Accept answers the grant with the owner's context and its If-Match; Open goes to the Gallery", async () => {
    const t = inbox([received()]);
    await render(t.node);
    expect(rowWith("invited you to")?.textContent).toContain("mika invited you to Haze");
    expect(rowWith("invited you to")?.textContent).toContain("Collaborate on this beat · edit and download");
    await click(button("Accept"));
    const accept = t.server.calls.find((c) => c.path === `/cowork/${grantId(1)}/accept`)!;
    expect(accept.headers).toMatchObject({ "if-match": '"1"', "x-catalog-era": "era-owner", "x-catalog-epoch": "7" });
    expect(accept.headers["idempotency-key"]).toBeTruthy();
    expect(rowWith("collaborating")?.textContent).toContain("You're collaborating on Haze");
    expect(rowWith("collaborating")?.textContent).toContain("With mika · In your gallery");
    expect(text()).toContain("Added to your gallery");
    expect(t.onCoworkAccepted).toHaveBeenCalledTimes(1); // the Gallery asks again now, without Open or a reload
    expect(text()).not.toContain("Shared with me");
    const opened: CoworkOpenRequest[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent<CoworkOpenRequest>).detail);
    window.addEventListener("beatgaler:cowork-open", listen);
    socialView.go("people");
    await click(button("Open"));
    window.removeEventListener("beatgaler:cowork-open", listen);
    expect(opened).toEqual([{ grantId: grantId(1), target: "BEAT", targetId: "b-haze", name: "Haze" }]);
    expect(socialView.get().place).toBe("gallery");
    expect(t.onClose).toHaveBeenCalled();
  });

  it("Decline closes the grant and the invitation leaves", async () => {
    const t = inbox([received()]);
    await render(t.node);
    await click(button("Decline"));
    expect(t.server.calls.find((c) => c.path === `/cowork/${grantId(1)}/decline`)?.headers["if-match"]).toBe('"1"');
    expect(rowWith("invited you to")).toBeFalsy();
    expect(t.onCoworkAccepted).not.toHaveBeenCalled();
  });

  it("a grant that changed meanwhile (409) is read again and answered once more with its new version", async () => {
    const grants = [received()];
    let bumped = false;
    const t = inbox(grants, { wrap: (inner) => (async (input, init) => {
      if (!bumped && String(input).endsWith("/accept")) { bumped = true; grants[0].version = 2; }
      return inner(input, init);
    }) as typeof fetch });
    await render(t.node);
    await click(button("Accept"));
    expect(t.server.calls.filter((c) => c.path.endsWith("/accept")).map((c) => c.headers["if-match"])).toEqual(['"1"', '"2"']);
    expect(rowWith("collaborating")?.textContent).toContain("You're collaborating on Haze");
  });

  it("an invitation that was cancelled or expired is no longer available", async () => {
    const t = inbox([received({ state: "CLOSED" })]);
    await render(t.node);
    await click(button("Accept"));
    expect(t.server.calls.some((c) => c.path.endsWith("/accept"))).toBe(false);
    expect(rowWith("invited you to")?.textContent).toContain("No longer available");
  });

  it("without the cowork capability the invitation is not shown", async () => {
    const t = inbox([received()], { cowork: false });
    await render(t.node);
    expect(rowWith("invited you to")).toBeFalsy();
    expect(text()).toContain("Nothing new");
  });
});

describe("the /collab page", () => {
  const link = (patch: Partial<FakeGrant> = {}): FakeGrant => ({ grantId: grantId(4), ownerId: "u-mika", guestId: null, state: "PENDING", version: 1, target: "FOLDER", targetId: "fo-tape", name: "Tape room", beatIds: [], token: "tok-good", ...patch });
  const page = async (grants: FakeGrant[], token: string, friends: string[] = []) => {
    const server = ola6Server(undefined, { viewerId: "u-me", libraries, grants, friends });
    const go = vi.fn();
    await render(<CollabPrompt api={coworkOf(server.fetchImpl)} token={token} go={go} />);
    return { server, go };
  };

  it("shows whose, what and what you can do; Accept sends the token in the body with the owner's context and lands in the Gallery", async () => {
    const t = await page([link()], "tok-good");
    expect(text()).toContain("mika invited you to Tape room");
    expect(text()).toContain("All of it on every beat you add to this folder later");
    expect(text()).toContain("Accepting makes you and mika friends");
    await click(button("Accept"));
    const accept = t.server.calls.find((c) => c.path === "/cowork/links/accept")!;
    expect(accept.body).toEqual({ token: "tok-good" });
    expect(accept.headers).toMatchObject({ "x-catalog-era": "era-owner", "x-catalog-epoch": "7" });
    expect(t.server.calls.every((c) => !c.query.includes("tok-good"))).toBe(true);
    expect(t.go).toHaveBeenCalledWith(`/gallery#cowork=${grantId(4)}`);
  });

  it("already friends: it doesn't say accepting makes us friends", async () => {
    await page([link()], "tok-good", ["u-mika"]);
    expect(text()).toContain("mika invited you to Tape room");
    expect(text()).not.toContain("makes you and mika friends");
    expect(text()).toContain("It stays in mika's library and shows up in your gallery.");
  });

  it("an unknown, used or expired link and an empty one are the same neutral state", async () => {
    await page([link()], "tok-other");
    expect(document.querySelector(".bg-object-title")?.textContent).toBe("This link isn't available");
    act(() => root.unmount()); document.body.innerHTML = ""; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    await page([link({ state: "ACTIVE", guestId: "u-someone" })], "tok-good");
    expect(document.querySelector(".bg-object-title")?.textContent).toBe("This link isn't available");
    act(() => root.unmount()); document.body.innerHTML = ""; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    const empty = await page([link()], "");
    expect(document.querySelector(".bg-object-title")?.textContent).toBe("This link isn't available");
    expect(empty.server.calls).toHaveLength(0);
  });

  it("a link I already accepted opens the item in the Gallery", async () => {
    const t = await page([link({ state: "ACTIVE", guestId: "u-me" })], "tok-good");
    await click(button("Open in your gallery"));
    expect(t.server.calls.some((c) => c.path === "/cowork/links/accept")).toBe(false);
    expect(t.go).toHaveBeenCalledWith(`/gallery#cowork=${grantId(4)}`);
  });
});

describe("Open in the Gallery", () => {
  function Probe({ seen }: { seen: CoworkOpenRequest[] }) { useCoworkOpen((request) => seen.push(request)); return null; }
  it("the Gallery reads #cowork= once (and removes it), then hears each Open", async () => {
    window.history.replaceState(null, "", `/gallery?bgPage=2#cowork=${grantId(9)}`);
    const seen: CoworkOpenRequest[] = [];
    await render(<Probe seen={seen} />);
    expect(seen).toEqual([{ grantId: grantId(9), target: null, targetId: null, name: null }]);
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("?bgPage=2");
  });
});
