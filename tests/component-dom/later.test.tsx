// @vitest-environment jsdom
// Una sola forma de cargar algo tarde: sin hueco si ya está, y con aviso y reintento si no se pudo traer.
import { act, Component, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { later, preloadWhenIdle } from "../../src/components/later";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

class ErrorScreen extends Component<{ children: ReactNode }> {
  state = { message: "" };
  static getDerivedStateFromError(error: Error) { return { message: `Error screen: ${error.message}` }; }
  render() { return this.state.message || this.props.children; }
}
const Window = ({ name }: { name: string }) => <h1>{name}</h1>;
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label)!;
const press = (label: string) => act(async () => { button(label).click(); });

it("a preloaded piece is drawn at once, and is fetched only once", async () => {
  const load = vi.fn(async () => Window);
  const Piece = later(load);
  await Piece.preload();
  act(() => root.render(<><Piece name="Settings" /><Piece name="Edit" /></>));
  expect(host.textContent).toBe("SettingsEdit");
  expect(load).toHaveBeenCalledTimes(1);
});

it("shows what waits for it until it arrives", async () => {
  let arrive!: (piece: typeof Window) => void;
  const Piece = later(() => new Promise<typeof Window>((done) => { arrive = done; }), { waiting: <main aria-busy="true" /> });
  act(() => root.render(<Piece name="Gallery" />));
  expect(host.querySelector("main")).not.toBeNull();
  await act(async () => arrive(Window));
  expect(host.innerHTML).toBe("<h1>Gallery</h1>");
});

it("a piece that arrives just after the page is drawn, before React has asked for it, is drawn too", async () => {
  let arrive!: (piece: typeof Window) => void;
  const Piece = later(() => new Promise<typeof Window>((done) => { arrive = done; }));
  void Piece.preload();
  // A drawing longer than React's 5 ms slice, and no `act`: the effects run in a later turn than the drawing, as on a real page.
  const Neighbour = () => { useLayoutEffect(() => { arrive(Window); const start = performance.now(); while (performance.now() - start < 20); }, []); return null; };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root.render(<><Piece name="Settings" /><Neighbour /></>);
  await vi.waitFor(() => expect(host.innerHTML).toBe("<h1>Settings</h1>"));
  vi.unstubAllGlobals();
});

it("a piece that can't be fetched says so and can be tried again", async () => {
  const load = vi.fn(async () => Window).mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
  const Piece = later(load);
  await act(async () => root.render(<Piece name="Settings" />));
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Check your connection and try again.");
  await press("Try again");
  expect(host.innerHTML).toBe("<h1>Settings</h1>");
});

it("closing the notice closes the window it stands for; the next click tries again", async () => {
  const Piece = later(vi.fn(async () => Window).mockRejectedValueOnce(new Error("offline")));
  const onClose = vi.fn();
  await act(async () => root.render(<Piece name="Settings" onClose={onClose} />));
  await press("Dismiss notice");
  expect(onClose).toHaveBeenCalledTimes(1);
  act(() => root.render(null));
  await act(async () => root.render(<Piece name="Settings" onClose={onClose} />));
  expect(host.innerHTML).toBe("<h1>Settings</h1>");
});

it("failing twice, what is offered is to start the page over", async () => {
  const Piece = later(vi.fn(async (): Promise<typeof Window> => { throw new Error("gone"); }));
  await act(async () => root.render(<Piece name="Settings" />));
  await press("Try again");
  expect(button("Reload")).toBeTruthy();
  expect(button("Try again")).toBeUndefined();
});

it("a decorative piece is not missed; a whole page goes to the page's own error screen", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = async (): Promise<typeof Window> => { throw new Error("gone"); };
  const Decoration = later(broken, { decorative: true });
  await act(async () => root.render(<Decoration name="Ring" />));
  expect(host.innerHTML).toBe("");
  const Page = later(broken, { page: true });
  await act(async () => root.render(<ErrorScreen><Page name="Gallery" /></ErrorScreen>));
  expect(host.textContent).toBe("Error screen: gone");
});

it("brings the pieces one after another once the page is quiet, and stops when asked", async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  const piece = (name: string) => ({ preload: async () => { order.push(name); } });
  preloadWhenIdle([piece("Edit"), piece("Settings")]);
  expect(order).toEqual([]);
  await vi.runAllTimersAsync();
  expect(order).toEqual(["Edit", "Settings"]);
  preloadWhenIdle([piece("Inbox")])();
  await vi.runAllTimersAsync();
  expect(order).toEqual(["Edit", "Settings"]);
});
