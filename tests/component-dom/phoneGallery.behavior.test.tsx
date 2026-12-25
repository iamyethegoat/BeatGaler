// @vitest-environment jsdom
// F2: the Gallery's header on a phone (☰ · search · account; «Done» while selecting; the field and Back while searching), the rows
// above the grid, the account's picture that opens the profile, and the selection bar with three actions and «···».
import { act, useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { PeoplePlace, type GalleryChromeScope } from "../../src/features/design/GALLERY/GalleryChrome";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";
import { SelectionDock } from "../../src/features/library/shell/SelectionDock";
import { PhoneChrome, PhoneTopRows } from "../../src/features/phone/PhoneChrome";
import { socialView } from "../../src/features/social/socialView";
import { mount, stubPhoneMedia } from "./phoneMedia";

vi.mock("../../src/features/social/inboxSummary", () => ({ useInboxSummary: () => ({ status: "on", unread: 0 }), inboxSummary: () => ({ setInboxOpen() {} }) }));
vi.mock("../../src/features/social/inbox/InboxLayer", () => ({ InboxLayer: () => null }));
vi.mock("../../src/features/social/people/PeoplePlace", () => ({ PeoplePlace: () => "People is open" }));

beforeAll(() => PeoplePlace.preload()); // la trae la Gallery en reposo
afterEach(() => { vi.unstubAllGlobals(); act(() => socialView.go("gallery")); });

const noop = () => undefined;
const labelled = (label: string, within: ParentNode = document) => within.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const named = (name: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === name) ?? null;
const names = (within: ParentNode) => [...within.querySelectorAll("button")].map((button) => button.textContent?.trim() || button.getAttribute("aria-label"));
const tap = (node: HTMLElement | null) => act(() => node!.click());
function type(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The phone's header over a page with its rows, as CatalogAppShell mounts them; the search text lives in the page. */
function gallery(over: Partial<GalleryChromeScope> = {}) {
  stubPhoneMedia();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); // the Tag Bar watches its own width
  const spies = { setSearch: vi.fn(), finishSelection: vi.fn(), onBack: vi.fn() };
  function Page() {
    const [search, setSearch] = useState(over.search ?? "");
    const scope = { includedTags: new Set<string>(), excludedTags: new Set<string>(), allTags: ["dark", "trap"], tagColors: {}, handleTagClick: noop, clearTagFilters: noop, openTagRename: noop,
      sortBy: "manual", sortOrder: "asc", setSortBy: noop, selectMode: false, finishSelection: spies.finishSelection, toggleSelection: noop, displayedBeats: [],
      account: <button type="button">Me</button>, ...over, search, setSearch: (text: string) => { spies.setSearch(text); setSearch(text); } } as GalleryChromeScope;
    return <div>
      <PhoneChrome scope={scope} />
      <div data-library-scroll="true">
        <PhoneTopRows folders={[{ id: "f1", node: <b>Late nights</b> }, { id: "shared-folder:g1", node: <b>From a friend</b> }]} packs={<p>Quick Packs</p>} />
      </div>
    </div>;
  }
  const view = mount(<Page />);
  return { ...view, ...spies, header: view.host.querySelector<HTMLElement>("header")!, rows: view.host.querySelector<HTMLElement>("[data-library-scroll]")! };
}

it("cabecera: ☰, ordenar, buscar y la cuenta; los tags, las carpetas y los Quick Packs van en las filas de arriba de la página", () => {
  const { header, rows } = gallery();
  expect(names(header)).toEqual(["Sections", "Sort beats", "Search beats", "Me"]);
  expect(named("trap", header)).toBeNull();
  expect(named("trap", rows)).not.toBeNull();
  expect([...rows.querySelectorAll("[data-folder-card]")].map((card) => [card.getAttribute("data-folder-card"), card.textContent])).toEqual([["f1", "Late nights"], ["shared-folder:g1", "From a friend"]]);
  expect(rows.textContent).toContain("Quick Packs");
});

it("ordenar abre el menú de la computadora: elegir otro orden lo pide ascendente y repetir el actual lo invierte", () => {
  const setSortBy = vi.fn();
  const { header } = gallery({ sortBy: "name", sortOrder: "asc", setSortBy });
  tap(labelled("Sort beats", header));
  const item = (name: string) => [...header.querySelectorAll<HTMLElement>("[role^='menuitem']")].find((entry) => entry.textContent?.trim() === name)!;
  tap(item("BPM"));
  tap(item("Name"));
  expect(setSortBy.mock.calls).toEqual([["bpm", "asc"], ["name", "desc"]]);
});

it("☰ abre Library y People, sin Packs ni una tienda que no existe como lugar; People lleva a People y cierra la hoja", () => {
  const { host } = gallery();
  tap(labelled("Sections"));
  const menu = document.querySelector<HTMLElement>('[role="dialog"] [role="menu"]')!;
  expect([...menu.querySelectorAll("button")].map((item) => item.firstChild?.nextSibling?.textContent)).toEqual(["Library", "People"]);
  tap([...menu.querySelectorAll<HTMLElement>("button")][1]);
  expect(host.textContent).toContain("People is open");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("buscar: el campo ocupa la cabecera, lo escrito es la búsqueda real y la página pasa a lista; Back la limpia y sale", () => {
  const { header, setSearch } = gallery();
  tap(labelled("Search beats"));
  const field = header.querySelector<HTMLInputElement>("input")!;
  expect(document.activeElement).toBe(field);
  expect(document.documentElement.hasAttribute("data-phone-search")).toBe(true);
  expect(labelled("Sections", header)).toBeNull();
  type(field, "drive");
  expect(setSearch).toHaveBeenLastCalledWith("drive");
  expect(field.value).toBe("drive");
  tap(labelled("Back", header));
  expect(setSearch).toHaveBeenLastCalledWith("");
  expect(document.documentElement.hasAttribute("data-phone-search")).toBe(false);
  expect(names(header)).toEqual(["Sections", "Sort beats", "Search beats", "Me"]);
});

it("una búsqueda que ya venía puesta abre el buscador", () => {
  const { header, unmount } = gallery({ search: "velvet" });
  expect(header.querySelector("input")!.value).toBe("velvet");
  unmount();
  expect(document.documentElement.hasAttribute("data-phone-search")).toBe(false);
});

it("seleccionando solo queda «Done», que termina la selección; en una carpeta abierta ☰ es Back", () => {
  const selecting = gallery({ selectMode: true });
  expect(names(selecting.header)).toEqual(["Done"]);
  tap(named("Done", selecting.header));
  expect(selecting.finishSelection).toHaveBeenCalledTimes(1);
  selecting.unmount();
  const folder = gallery({ onBack: vi.fn() });
  expect(names(folder.header)).toEqual(["Back", "Sort beats", "Search beats", "Me"]);
});

it("la foto de la cuenta abre el perfil: sin menú y sin «Upgrade»; el punto de no leídos sigue", () => {
  const onOpen = vi.fn();
  const { host } = mount(<AccountMenu onOpen={onOpen} onUpgrade={noop} moderationUnread={2} onAction={noop} />);
  expect(names(host)).toEqual(["Account"]);
  tap(labelled("Account", host));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="menu"]')).toBeNull();
  expect(labelled("Unread notices", host)).not.toBeNull();
});

it("barra de selección compacta: carpeta, enviar y papelera a la vista; el resto bajo «···», sin YouTube", () => {
  const act1 = { onAddToFolder: vi.fn(), onSend: vi.fn(), onTrash: vi.fn(), onSelectAll: vi.fn(), onEdit: vi.fn(), onQuickPack: vi.fn(), onUpload: vi.fn() };
  const { host } = mount(<SelectionDock compact count={2} status="active" {...act1} />);
  const bar = host.querySelector<HTMLElement>('[role="toolbar"]')!;
  expect(names(bar)).toEqual(["Add to folder", "Send to friend", "Trash", "More"]);
  expect(host.querySelector("[data-selection-count]")!.textContent).toBe("2 selected");
  tap(named("Trash", bar));
  expect(act1.onTrash).toHaveBeenCalledTimes(1);
  tap(labelled("More", bar));
  const menu = document.querySelector<HTMLElement>('[role="dialog"] [role="menu"]')!;
  expect([...menu.querySelectorAll("button")].map((item) => item.firstChild?.nextSibling?.textContent)).toEqual(["Select All", "Quick Pack", "Edit", "Download"]);
  tap(named("Edit", menu));
  expect(act1.onEdit).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(act1.onUpload).not.toHaveBeenCalled();
});

it("barra compacta sin selección activa: las acciones esperan, «Select All» no", () => {
  const onSelectAll = vi.fn();
  const { host } = mount(<SelectionDock compact count={0} status="active" onAddToFolder={noop} onSelectAll={onSelectAll} onEdit={noop} onTrash={noop} />);
  expect(named("Add to folder", host)!.disabled).toBe(true);
  expect(named("Trash", host)!.disabled).toBe(true);
  tap(labelled("More", host));
  expect(named("Edit")!.disabled).toBe(true);
  tap(named("Select All"));
  expect(onSelectAll).toHaveBeenCalledTimes(1);
});
