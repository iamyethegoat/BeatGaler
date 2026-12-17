/** @vitest-environment jsdom */
// The tags of the beat object are written (approved design): Enter or comma adds, Tab completes with the first suggestion,
// Backspace on an empty text removes the last tag, clicking a tag removes it, and at most six suggestions show.
// "Edit N beats" keeps the three real operations (add / replace / remove) and the rating; it has no BPM or key.
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import Drawer from "../../src/components/Drawer";
import { TagField } from "../../src/components/TagField";
import type { Beat } from "../../src/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });
const mount = (node: React.ReactNode) => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); act(() => root!.render(node)); };

const input = () => host.querySelector('input[aria-label="Tag"]') as HTMLInputElement;
const type = (text: string) => act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text); input().dispatchEvent(new Event("input", { bubbles: true })); });
const press = (key: string) => act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const chosen = () => Array.from(host.querySelectorAll(".bgo-tags-box > button")).map((chip) => chip.textContent);
const ideas = () => Array.from(host.querySelectorAll('[aria-label="Suggested tags"] > button')).map((chip) => chip.textContent);
const button = (label: string) => Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.trim() === label) as HTMLButtonElement;

const LIBRARY = ["trap", "dark", "drill", "detroit", "melodic", "sad", "sampled", "house", "piano"];
function Field({ initial = [] as string[] }) {
  const [tags, setTags] = useState(initial);
  const [text, setText] = useState("");
  return <TagField tags={tags} onChange={setTags} text={text} onText={setText} suggestions={LIBRARY} />;
}

describe("TagField: tags are written", () => {
  it("Enter and comma add the tag in the app's form; an invalid one is refused with its reason", () => {
    mount(<Field />);
    type("  Dark  "); press("Enter"); expect(chosen()).toEqual(["dark"]); expect(input().value).toBe("");
    type("Lo Fi"); press(","); expect(chosen()).toEqual(["dark", "lo fi"]);
    type("dark"); press("Enter"); expect(chosen()).toEqual(["dark", "lo fi"]); // not twice
    type("a/b"); press("Enter"); expect(chosen()).toEqual(["dark", "lo fi"]); expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/^Invalid tag — /);
  });

  it("shows at most six suggestions, never a chosen tag, and the ones that start with the text first", () => {
    mount(<Field initial={["trap"]} />);
    expect(ideas()).toEqual(["dark", "drill", "detroit", "melodic", "sad", "sampled"]);
    type("d"); expect(ideas()).toEqual(["dark", "drill", "detroit", "melodic", "sad", "sampled"]);
    type("sa"); expect(ideas()).toEqual(["sad", "sampled"]);
    type("zz"); expect(ideas()).toEqual([]);
  });

  it("Tab completes with the first suggestion, Backspace on empty removes the last, clicking a tag removes it", () => {
    mount(<Field />);
    type("me"); press("Tab"); expect(chosen()).toEqual(["melodic"]); expect(input().value).toBe("");
    act(() => { (host.querySelector('[aria-label="Suggested tags"] > button') as HTMLButtonElement).click(); }); expect(chosen()).toEqual(["melodic", "trap"]);
    press("Backspace"); expect(chosen()).toEqual(["melodic"]);
    act(() => { (host.querySelector('button[aria-label="Remove melodic"]') as HTMLButtonElement).click(); }); expect(chosen()).toEqual([]);
  });
});

const beat = (id: string, tags: string[]): Beat => ({ id, name: id, folder_path: "", mp3_path: "", wav_path: null, playback_path: "", bpm: "", key: "", needs_resolution: false, tags, rating: 0, image_base64: null, has_wav: false, has_stems: false, has_samples: false, samples_path: null, has_flp: false, has_als: false, stems_path: null, flp_path: null, als_path: null, other_files: [], color: "#111", color2: "#222", has_loop: false, loop_path: null });

describe("Edit N beats", () => {
  const open = (onWebSave = vi.fn(async () => {})) => {
    const onClose = vi.fn(); const selected = [beat("a", ["shared", "one"]), beat("b", ["shared", "two"])];
    mount(<Drawer beat={selected[0]} mode="edit" selectedBeats={selected} selectedCount={2} tagSuggestions={LIBRARY} onClose={onClose} onReleaseAudio={() => {}} onWebSave={onWebSave} />);
    return { onWebSave, onClose };
  };

  it("edits tags and rating, not BPM or key; the object is named and visibility is absent without the server capability", () => {
    open();
    expect(host.querySelector("h2")?.textContent).toBe("Edit 2 beats");
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby")).toBe(host.querySelector("h2")?.id);
    expect(host.querySelector('input[inputmode="decimal"]')).toBeNull();
    expect(host.querySelectorAll('[data-star-filled="true"]')).toHaveLength(0); expect(host.querySelectorAll("[data-star-filled]")).toHaveLength(5); // rating: "Keep"
    expect(host.querySelector('[role="group"][aria-label="Visibility"]')).toBeNull(); // W3: no capability, no row (not a "Coming soon" one)
    expect(button("Save").disabled).toBe(true); // nothing to apply yet
  });

  it("with the visibility capability, the bulk row offers Keep and sends the privacy with the save", async () => {
    const onWebSave = vi.fn(async () => {}); const selected = [beat("a", []), beat("b", [])];
    mount(<Drawer beat={selected[0]} mode="edit" selectedBeats={selected} selectedCount={2} tagSuggestions={LIBRARY} bulkVisibility onClose={() => {}} onReleaseAudio={() => {}} onWebSave={onWebSave} />);
    const group = host.querySelector('[role="group"][aria-label="Visibility"]')!;
    expect(group.closest("[inert]")).toBeNull();
    expect(button("Save").disabled).toBe(true);
    act(() => { (Array.from(group.querySelectorAll("button, [role=radio]")).find((n) => n.textContent === "Private") as HTMLElement).click(); });
    expect(button("Save").disabled).toBe(false);
    await act(async () => { button("Save").click(); });
    expect(onWebSave).toHaveBeenCalledWith(expect.objectContaining({ kind: "bulk", options: { privacy: "PRIVATE" } }));
  });

  it("saves the written tags with the chosen operation, including a tag that was typed but not confirmed", async () => {
    const { onWebSave, onClose } = open();
    act(() => { button("Replace").click(); });
    type("Dark"); press("Enter"); type("Drill");
    await act(async () => { button("Save").click(); });
    expect(onWebSave).toHaveBeenCalledWith({ kind: "bulk", updates: { tags: ["dark", "drill"] }, options: { tagsMode: "replace" } });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("rating: kept by default; chosen, it is saved alone or with the tags, and Keep takes it back", async () => {
    const { onWebSave } = open();
    const star = (n: number) => act(() => { (host.querySelectorAll("[data-star-filled]")[n - 1] as HTMLButtonElement).click(); });
    star(4); expect(host.querySelectorAll('[data-star-filled="true"]')).toHaveLength(4); expect(button("Save").disabled).toBe(false);
    act(() => { (Array.from(host.querySelectorAll("button.bg-btn")).find((item) => item.textContent === "Keep") as HTMLButtonElement).click(); }); expect(host.querySelectorAll('[data-star-filled="true"]')).toHaveLength(0); expect(button("Save").disabled).toBe(true);
    star(3);
    await act(async () => { button("Save").click(); });
    expect(onWebSave).toHaveBeenLastCalledWith({ kind: "bulk", updates: { rating: 3 }, options: undefined });
  });

  it("Replace with no tags clears the tags of the selected beats, after asking", async () => {
    const { onWebSave, onClose } = open();
    const answer = async (label: string) => { await act(async () => { (Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent === label) as HTMLButtonElement).click(); }); };
    act(() => { button("Replace").click(); }); expect(button("Save").disabled).toBe(false);
    await act(async () => { button("Save").click(); });
    expect(document.body.textContent).toContain("Remove all tags from 2 beats?"); expect(onWebSave).not.toHaveBeenCalled();
    await answer("Cancel"); expect(onWebSave).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
    await act(async () => { button("Save").click(); }); await answer("Remove tags");
    expect(onWebSave).toHaveBeenCalledWith({ kind: "bulk", updates: { tags: [] }, options: { tagsMode: "replace" } });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("removing suggests the tags every selected beat has", async () => {
    const { onWebSave } = open();
    act(() => { button("Remove").click(); });
    expect(ideas()).toEqual(["shared"]);
    act(() => { button("shared").click(); });
    await act(async () => { button("Save").click(); });
    expect(onWebSave).toHaveBeenCalledWith({ kind: "bulk", updates: { tags: ["shared"] }, options: { tagsMode: "remove" } });
  });

  it("a failed save stays open with the error", async () => {
    const { onClose } = open(vi.fn(async () => { throw new Error("The library changed"); }));
    type("dark"); press("Enter");
    await act(async () => { button("Save").click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The library changed"); expect(onClose).not.toHaveBeenCalled();
  });
});
