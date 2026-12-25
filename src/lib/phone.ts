// One rule decides «phone»: a narrow screen, or a touch screen lying on its side (an iPhone in landscape). An iPad and a computer
// are never one. The rule lives here alone: the styles read `:root[data-phone]`, React reads `usePhone()`.
import { useSyncExternalStore } from "react";
import { SCREENS } from "../design-system/screens";

export const PHONE_QUERY = `(max-width: ${SCREENS.phone}px), (pointer: coarse) and (max-height: 500px)`;

const media = () => typeof matchMedia === "function" ? matchMedia(PHONE_QUERY) : null;
/** Whether the screen is a phone's now: for the code outside React. */
export const isPhone = () => Boolean(media()?.matches);
const subscribe = (changed: () => void) => {
  const list = media();
  list?.addEventListener?.("change", changed); // Safari 13 has the list without this
  return () => list?.removeEventListener?.("change", changed);
};
/** The screen is a phone's: the one question every component asks. */
export const usePhone = () => useSyncExternalStore(subscribe, isPhone, () => false);

if (typeof document !== "undefined") {
  const mark = () => { document.documentElement.toggleAttribute("data-phone", isPhone()); };
  subscribe(mark);
  mark();
}
