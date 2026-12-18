// @vitest-environment jsdom
// La página de un enlace no se queda en negro si una parte falla al pintarse (visto en iPhone al sonar): sin respaldo, solo esa parte
// desaparece y el resto sigue; con respaldo, se ve el error para poder contarlo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShareErrorBoundary } from "../../src/share/ShareErrorBoundary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

function Broken(): never { throw new Error("playbar failed"); }

it("a failing part disappears and the rest of the page stays", () => {
  act(() => root.render(<main><h1>Kairo</h1><ShareErrorBoundary><Broken /></ShareErrorBoundary></main>));
  expect(host.querySelector("h1")?.textContent).toBe("Kairo");
});

it("the page fallback shows the error instead of a blank screen", () => {
  act(() => root.render(<ShareErrorBoundary fallback={(error) => <p role="alert">{error}</p>}><Broken /></ShareErrorBoundary>));
  expect(host.querySelector("[role=alert]")?.textContent).toBe("playbar failed");
});
