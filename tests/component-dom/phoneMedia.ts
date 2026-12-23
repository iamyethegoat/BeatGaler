// jsdom has no matchMedia, which is how every other suite stays on the desktop. A phone test asks for one here: it answers the
// phone's rule (src/lib/phone.ts) and «reduce motion», and tells its listeners when the screen changes.
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, vi } from "vitest";
import { PHONE_QUERY } from "../../src/lib/phone";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** Motion is off unless asked for: a layer that closes leaves no moving copy behind for the next query to find. */
export function stubPhoneMedia({ phone = true, motion = false }: { phone?: boolean; motion?: boolean } = {}) {
  const matches: Record<string, boolean> = { [PHONE_QUERY]: phone, [REDUCED_MOTION]: !motion };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return matches[query] ?? false; },
    addEventListener: (_type: string, listener: () => void) => { if (query === PHONE_QUERY) listeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
  }));
  return { /** The screen becomes (or stops being) a phone's; wrap in `act` when React is listening. */
    setPhone(value: boolean) { matches[PHONE_QUERY] = value; for (const listener of [...listeners]) listener(); } };
}

/** One step of a finger: `pointerdown`, `pointermove`, `pointerup` or `pointercancel` at a place and a time (ms). */
export function finger(type: string, target: EventTarget, x: number, y: number, at = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(event, { timeStamp: { value: at }, pointerId: { value: 1 } });
  target.dispatchEvent(event);
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mounted = new Set<() => void>();
afterEach(() => { for (const unmount of [...mounted]) unmount(); });

/** Renders into the page; `unmount` takes it away as its owner would (and so does the end of the test). */
export function mount(node: ReactNode) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (next: ReactNode) => act(() => root.render(next));
  const unmount = () => { mounted.delete(unmount); act(() => root.unmount()); host.remove(); };
  mounted.add(unmount);
  show(node);
  return { host, show, unmount };
}
