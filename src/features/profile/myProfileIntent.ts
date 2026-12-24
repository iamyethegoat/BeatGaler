// «My profile» pressed on your own public page. The page is not the Gallery and has no window of its own, so the button goes to the
// Gallery and asks it to open «My profile» there, once. Kept in this tab only.
const KEY = "bg-my-profile";

export function requestMyProfile(storage: Pick<Storage, "setItem"> | null = safeSession()): void {
  try { storage?.setItem(KEY, "1"); } catch { /* private mode: the Gallery simply opens */ }
}
/** Whether the profile page asked for «My profile»; taken once. */
export function takeMyProfileRequest(storage: Pick<Storage, "getItem" | "removeItem"> | null = safeSession()): boolean {
  try {
    const asked = storage?.getItem(KEY) != null;
    if (asked) storage?.removeItem(KEY);
    return asked;
  } catch { return false; }
}
function safeSession(): Storage | null {
  try { return typeof window === "undefined" ? null : window.sessionStorage; } catch { return null; }
}
