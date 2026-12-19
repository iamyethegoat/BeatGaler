// Ola 8: the owner's buttons on their own public page (owner, 19-dic: «a button to customize or edit the profile»). The page is not the
// Gallery and has neither editor, so the button goes to the Gallery and asks it to open one there, once. Kept in this tab only.
export type ProfileIntent = "customize" | "edit";
const KEY = "bg-profile-intent";

export function requestProfileIntent(intent: ProfileIntent, storage: Pick<Storage, "setItem"> | null = safeSession()): void {
  try { storage?.setItem(KEY, intent); } catch { /* private mode: the Gallery simply opens */ }
}
/** The intent left by the profile page, taken once. */
export function takeProfileIntent(storage: Pick<Storage, "getItem" | "removeItem"> | null = safeSession()): ProfileIntent | null {
  try {
    const value = storage?.getItem(KEY) ?? null;
    if (value !== null) storage?.removeItem(KEY);
    return value === "customize" || value === "edit" ? value : null;
  } catch { return null; }
}
function safeSession(): Storage | null {
  try { return typeof window === "undefined" ? null : window.sessionStorage; } catch { return null; }
}
