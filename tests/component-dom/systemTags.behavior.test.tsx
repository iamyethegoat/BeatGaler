// @vitest-environment jsdom
// BeatGaler's own tags (owner's decisions, 2026-12-19): «YouTube» is a real tag on a beat with a fixed colour and mark; the owner's
// palette can't repaint it and the tag bar puts it first, without the colour menu. The Publisher adds it once a video is up.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TagNavigation from "../../src/features/design/GALLERY/TagNavigation";
import { setTagColor, useTagColors } from "../../src/lib/tagColors";
import { YOUTUBE_SYSTEM_TAG, systemTagOf, withSystemTag } from "../../src/lib/systemTags";
import { tagAsPublished, type PublishedTagPort } from "../../src/features/publishing/publishedTag";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => { installDomPolyfills(); host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; localStorage.clear(); });

/** The colours as whoever paints a tag gets them. */
function shownColors() {
  let colors: ReturnType<typeof useTagColors> = {};
  const Reader = () => { colors = useTagColors(); return null; };
  act(() => root!.render(<Reader />));
  return colors;
}

describe("system tags", () => {
  it("«youtube» of any case is the YouTube tag; added once, at the end, keeping the stored order", () => {
    expect(systemTagOf(" YouTube ")?.key).toBe("youtube");
    expect(systemTagOf("youtuber")).toBeNull();
    const tags = ["trap", "dark"];
    expect(withSystemTag(tags, YOUTUBE_SYSTEM_TAG)).toEqual(["trap", "dark", "YouTube"]);
    const already = ["youtube", "trap"];
    expect(withSystemTag(already, YOUTUBE_SYSTEM_TAG)).toBe(already);
  });

  it("its colour is fixed: the palette neither repaints nor clears it, and other tags keep theirs", () => {
    setTagColor("YouTube", "#34C759");
    setTagColor("youtube", null);
    expect(shownColors().youtube).toBe(YOUTUBE_SYSTEM_TAG.color);
    setTagColor("dark", "#FF3B30");
    expect(shownColors().dark).toBe("#FF3B30");
    expect(JSON.parse(localStorage.getItem("beatvault:tag-colors:v1")!)).toEqual({ dark: "#FF3B30" });
  });

  it("the tag bar draws it first, with its name and mark, and offers no colour menu; it still filters", () => {
    const onCycleTag = vi.fn();
    act(() => root!.render(<TagNavigation tags={["dark", "youtube", "afro"]} filters={{ dark: "include" }} onCycleTag={onCycleTag} onClear={() => {}}
      tagColors={{ youtube: YOUTUBE_SYSTEM_TAG.color }} onRename={() => {}} />));
    const labels = [...host.querySelectorAll(".bgs-tag")].map((b) => b.textContent);
    expect(labels).toEqual(["All", "YouTube", "dark", "afro"]);
    const yt = host.querySelector<HTMLButtonElement>('.bgs-tag[data-system]')!;
    expect(yt.querySelector("svg.bg-icon")).not.toBeNull();
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => { yt.dispatchEvent(menu); });
    expect(menu.defaultPrevented).toBe(true);
    expect(document.querySelector(".bgs-tag-menu")).toBeNull();
    act(() => yt.click());
    expect(onCycleTag).toHaveBeenCalledWith("youtube", false);
  });
});

describe("the Publisher's YouTube tag", () => {
  const port = (beat: { tags: string[]; version: string }, outcomes: Array<"ok" | "conflict" | "error">) => {
    const calls: unknown[] = [];
    const api: PublishedTagPort = {
      getBeat: async () => ({ ...beat, tags: [...beat.tags] }),
      patchBeat: async (input) => {
        calls.push(input);
        const status = outcomes.shift() ?? "error";
        return status === "ok" ? { status, beat: null, revision: "1", noop: false, operationId: "o", replay: false }
          : status === "conflict" ? { status, currentVersion: "8", expectedVersion: input.expectedVersion, error: new Error("conflict") as never }
          : { status, error: new Error("down") };
      },
    };
    return { api, calls };
  };

  it("adds YouTube with the beat's version; leaves a beat that has it alone", async () => {
    const { api, calls } = port({ tags: ["dark"], version: "7" }, ["ok"]);
    expect(await tagAsPublished(api, "b1")).toBe(true);
    expect(calls).toEqual([{ beatId: "b1", expectedVersion: "7", patch: { tags: ["dark", "YouTube"] } }]);
    const has = port({ tags: ["youtube"], version: "7" }, []);
    expect(await tagAsPublished(has.api, "b1")).toBe(true);
    expect(has.calls).toEqual([]);
  });

  it("a conflict is tried once more on the beat as it is now; then it gives up quietly", async () => {
    const once = port({ tags: [], version: "7" }, ["conflict", "ok"]);
    expect(await tagAsPublished(once.api, "b1")).toBe(true);
    expect(once.calls).toHaveLength(2);
    const never = port({ tags: [], version: "7" }, ["conflict", "conflict", "ok"]);
    expect(await tagAsPublished(never.api, "b1")).toBe(false);
    expect(never.calls).toHaveLength(2);
    const down = port({ tags: [], version: "7" }, ["error"]);
    expect(await tagAsPublished(down.api, "b1")).toBe(false);
    expect(down.calls).toHaveLength(1);
  });
});
