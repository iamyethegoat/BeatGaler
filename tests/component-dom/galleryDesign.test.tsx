// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GalleryChrome from "../../src/features/design/GALLERY/GalleryChrome";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";
import { useTagFilterState } from "../helpers/useTagFilterState";
import { useTagColors, getTagColor } from "../../src/lib/tagColors";
import { selectFilteredAndSortedBeats } from "../../src/features/library/librarySelectors";
import type { Beat } from "../../src/types";

const actions = vi.hoisted(() => ({ settings:vi.fn(), logout:vi.fn(), rename:vi.fn(), upgrade:vi.fn() }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let host:HTMLDivElement; let root:Root;
const beats = [
  {id:"a",name:"Night",bpm:"100",key:"Dm",tags:["Trap"],rating:5},
  {id:"b",name:"Dawn",bpm:"120",key:"Am",tags:["Ambient"],rating:3},
  {id:"c",name:"Day",bpm:"90",key:"Cm",tags:["Trap","Ambient"],rating:4},
] as Beat[];
function Harness({ topPlan = false }: { topPlan?: boolean }) {
  const tags = useTagFilterState(); const colors = useTagColors();
  const [search,setSearch]=useState(""); const [sortBy,setSortBy]=useState<any>("manual"); const [sortOrder,setSortOrder]=useState<"asc"|"desc">("asc"); const [selectMode,setSelectMode]=useState(false);
  const filtered = selectFilteredAndSortedBeats(beats,search,tags.includedTags,tags.excludedTags,sortBy,"any");
  return <div className="bg-design"><GalleryChrome scope={{...tags, tagColors:colors, allTags:["Trap","drill","Ambient"], search,setSearch,sortBy,sortOrder,setSortBy:(sort,order)=>{setSortBy(sort);setSortOrder(order);},selectMode,
    handleTagClick:(tag:string,event:{altKey:boolean})=>tags.toggleTagFilter(tag,event.altKey?"exclude":"include"),
    toggleSelection:()=>setSelectMode(true),finishSelection:()=>setSelectMode(false), displayedBeats:filtered,
    openTagRename:actions.rename,
    account:<AccountMenu onUpgrade={topPlan?undefined:actions.upgrade} onAction={action=>action==="settings"?actions.settings(true):actions.logout()} />}} />
    <output data-results>{filtered.map(beat=>beat.id).join(",")}</output><output data-select>{String(selectMode)}</output></div>;
}
async function click(selector:string, options:MouseEventInit={}) { await act(async()=> {host.querySelector(selector)!.dispatchEvent(new MouseEvent("click",{bubbles:true,...options}));}); }
const button=(label:string)=>Array.from(host.querySelectorAll("button")).find(node=>node.textContent===label);
/** An entry of the menu that is open (sort or account). */
const item=(label:string)=>Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(node=>node.textContent===label);
async function pick(label:string) { await act(async()=>item(label)!.click()); }
async function type(input:HTMLInputElement, value:string) { await act(async()=>{ Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value); input.dispatchEvent(new Event("input",{bubbles:true})); }); }
beforeEach(async()=>{
  sessionStorage.clear(); vi.clearAllMocks();
  vi.stubGlobal("ResizeObserver",class {observe(){} disconnect(){}});
  vi.stubGlobal("matchMedia",()=>({matches:false,addEventListener(){},removeEventListener(){}}));
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
  await act(async()=>root.render(<Harness/>));
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();});
describe("DESIGN controls connected to product state",()=>{
  it("shows the tags in alphabetical order whatever their case, after All",()=>{
    expect(Array.from(host.querySelectorAll(".bgs-tag"),node=>node.textContent)).toEqual(["All","Ambient","drill","Trap"]);
  });
  it("uses real include/exclude filters, pins active tags and preserves ANY inclusion",async()=>{
    await click('[data-label="Trap"]'); expect(host.querySelector("[data-results]")?.textContent).toBe("a,c");
    expect(host.querySelector('[data-label="Trap"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('.bgs-tags-track > :nth-child(2) [data-label]')?.getAttribute("data-label")).toBe("Trap");
    await click('[data-label="Ambient"]'); expect(host.querySelector("[data-results]")?.textContent).toBe("a,b,c");
    await click('[data-label="Ambient"]',{altKey:true}); expect(host.querySelector("[data-results]")?.textContent).toBe("a");
    expect(host.querySelector('[data-label="Ambient"]')?.getAttribute("data-state")).toBe("exclude");
    await click('[data-label="All"]'); expect(host.querySelector("[data-results]")?.textContent).toBe("a,b,c");
  });
  it("wires search, sorting, selection and account actions to existing handlers",async()=>{
    await click('[aria-label="Search beats"]'); await type(host.querySelector<HTMLInputElement>('input[aria-label="Search beats"]')!,"night");
    expect(host.querySelector("[data-results]")?.textContent).toBe("a");
    // The sort menu stays open after a choice and shows it; the button closes it.
    await click('[aria-label="Sort beats"]'); expect(Array.from(host.querySelectorAll('[role="menuitem"]'),node=>node.textContent)).toEqual(["Manual","Name","BPM","Stars"]);
    expect(item("Manual")?.getAttribute("aria-current")).toBe("true"); await pick("Stars");
    expect(item("Stars")?.getAttribute("aria-current")).toBe("true"); expect(item("Manual")?.getAttribute("aria-current")).toBeNull();
    // The current sort carries the direction arrow; choosing it again flips it.
    expect(item("Stars")?.querySelector("em")?.hasAttribute("data-flip")).toBe(false); expect(item("Manual")?.querySelector("em")).toBeNull();
    await pick("Stars"); expect(item("Stars")?.querySelector("em")?.hasAttribute("data-flip")).toBe(true);
    await click('[aria-label="Sort beats"]'); expect(host.querySelector('[role="menu"]')).toBeNull();
    await act(async()=>button("Select")!.click()); expect(host.querySelector("[data-select]")?.textContent).toBe("true");
    await act(async()=>button("Done")!.click()); expect(host.querySelector("[data-select]")?.textContent).toBe("false");
    for(const label of ["Settings","Log out"]) { await click('[aria-label="Account"]'); await pick(label); }
    expect(actions.settings).toHaveBeenCalledWith(true); expect(actions.logout).toHaveBeenCalledOnce();
  });
  it("shows Upgrade beside the account only below the top plan; the account menu has no Upgrade, Add beat, Reload Library or Help & feedback",async()=>{
    // The header's last two controls: Upgrade, then the account button.
    const corner=()=>Array.from(host.querySelectorAll(".bgs-header-row > *")).slice(-2).map(node=>node.textContent||node.querySelector("button")?.getAttribute("aria-label"));
    expect(corner()).toEqual(["Upgrade","Account"]);
    await act(async()=>button("Upgrade")!.click()); expect(actions.upgrade).toHaveBeenCalledOnce(); expect(actions.settings).not.toHaveBeenCalled();
    await click('[aria-label="Account"]'); expect(item("Upgrade")).toBeUndefined(); expect(item("Settings")).toBeTruthy(); await click('[aria-label="Account"]');
    await act(async()=>root.render(<Harness topPlan/>)); expect(button("Upgrade")).toBeUndefined(); await click('[aria-label="Account"]'); expect(item("Upgrade")).toBeUndefined();
    for(const label of ["Add beat","Reload Library","Help & feedback"]) expect(item(label)).toBeUndefined();
    expect(item("Settings")).toBeTruthy();
  });
  it("persists colors through the shared product store and retains rename",async()=>{
    await act(async()=>host.querySelector('[data-label="Trap"]')!.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true})));
    await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Purple"]')!.click());
    expect(getTagColor("TRAP")).toBe("#AF52DE");
    await act(async()=>host.querySelector('[data-label="Trap"]')!.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true})));
    await act(async()=>Array.from(document.querySelectorAll("button")).find(button=>button.textContent==="Rename tag")!.click());
    expect(actions.rename).toHaveBeenCalledWith("Trap");
  });
});
