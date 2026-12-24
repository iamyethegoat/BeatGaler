// One rule decides «phone»: a narrow screen, or a touch screen lying on its side (an iPhone in landscape). An iPad and a computer
// are never one. The figure lives here alone: the styles read `:root[data-phone]`, React reads `usePhone()`.
import { useSyncExternalStore } from "react";

export const PHONE_QUERY = "(max-width: 600px), (pointer: coarse) and (max-height: 500px)";

const SWITCH = "beatgaler:phone-ui";
/** Until the phone presentation is finished (F7) it shows only in development, or on a device that asked for it: any address
 *  with `?phone-ui=1` turns it on there and `?phone-ui=0` off, and the address is left clean. */
const PHONE_UI = (() => {
  try {
    const url = new URL(location.href), asked = url.searchParams.get("phone-ui");
    if (asked !== null) {
      if (asked === "1") localStorage.setItem(SWITCH, "1"); else localStorage.removeItem(SWITCH);
      url.searchParams.delete("phone-ui");
      history.replaceState(history.state, "", url);
    }
    return localStorage.getItem(SWITCH) === "1";
  } catch { return false; }
})() || import.meta.env.DEV;

const media = () => typeof matchMedia === "function" ? matchMedia(PHONE_QUERY) : null;
/** The screen is a phone's, whatever the switch says: for what a phone cannot do (the Publisher). */
export const isPhone = () => Boolean(media()?.matches);
const shown = () => PHONE_UI && isPhone();
const subscribe = (changed: () => void) => {
  const list = media();
  list?.addEventListener?.("change", changed); // Safari 13 has the list without this
  return () => list?.removeEventListener?.("change", changed);
};
/** The same, for the code outside React. */
export const isPhoneShown = shown;
/** The phone presentation is on: the one question every component asks. */
export const usePhone = () => useSyncExternalStore(subscribe, shown, () => false);

if (typeof document !== "undefined") {
  const mark = () => { document.documentElement.toggleAttribute("data-phone", shown()); };
  subscribe(mark);
  mark();
}
