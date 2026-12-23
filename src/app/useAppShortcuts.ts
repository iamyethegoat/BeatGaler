import { useEffect } from "react";
import type { MutableRefObject } from "react";
import { phoneLayerOpen } from "../design-system/phoneLayers";

type AppShortcutsOptions = {
  togglePauseRef: MutableRefObject<() => void>;
  clearSelection: () => void;
  setDrawer: (value: null) => void;
  setShowAdd: (value: boolean) => void;
  setShowSettings: (value: boolean) => void;
  closeQueue: () => void;
  setShowUpload: (value: null) => void;
};

/** Where Space has its own meaning whatever put the focus there: something being written, a list, an open menu or dialog. */
const SPACE_OWNERS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"], [role="dialog"], dialog';
/** What Space presses when the keyboard put the focus on it. */
const PRESSABLE = 'button, a[href], summary, [role="button"]';

/**
 * Escape closes what is open; Space plays or pauses. Space belongs to playback unless the focus is somewhere it has its
 * own meaning (SPACE_OWNERS) or on a control reached with Tab or the arrows, which Space presses as usual.
 * A control that only has the focus because it was clicked lets go of it at the next key (Space, Shift for a range…):
 * the browser would draw its focus ring from that key on, and Space would press it again.
 */
export function useAppShortcuts(options: AppShortcutsOptions) {
  useEffect(() => {
    let focusByKeyboard = false;
    // The keyup of a Space taken for playback is taken too: some browsers press a button on keyup.
    let spaceTaken = false;
    const pointer = () => { focusByKeyboard = false; };
    const handler = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (e.key === "Escape") {
        (document.activeElement as HTMLElement | null)?.blur();
        window.getSelection()?.removeAllRanges();
        // Phone: with a sheet or a page open, Escape closes the one in front, alone (phoneLayers.ts).
        if (!phoneLayerOpen()) {
          options.clearSelection();
          options.setDrawer(null);
          options.setShowAdd(false);
          options.setShowSettings(false);
          options.closeQueue();
          options.setShowUpload(null);
        }
      }
      if (e.key === "Tab" || e.key.startsWith("Arrow")) focusByKeyboard = true;
      const owned = Boolean(target?.closest(SPACE_OWNERS));
      const pressable = target?.closest<HTMLElement>(PRESSABLE) ?? null;
      // Enter keeps pressing the control that has the focus, as everywhere.
      if (!owned && !focusByKeyboard && e.key !== "Enter") pressable?.blur();
      if (e.key !== " ") return;
      if (owned || (focusByKeyboard && pressable)) { spaceTaken = false; return; }
      e.preventDefault();
      spaceTaken = true;
      if (!e.repeat) options.togglePauseRef.current();
    };
    const release = (e: KeyboardEvent) => {
      if (e.key !== " " || !spaceTaken) return;
      spaceTaken = false;
      e.preventDefault();
    };
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("keydown", handler);
    window.addEventListener("keyup", release);
    return () => {
      window.removeEventListener("pointerdown", pointer, true);
      window.removeEventListener("keydown", handler);
      window.removeEventListener("keyup", release);
    };
  }, []);
}
