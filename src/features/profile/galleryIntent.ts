// What your own public page asks of the Gallery: «My profile» and Edit on a beat. The page is not the Gallery and has neither window, so the
// button goes to the Gallery and asks it to open there, once. Kept in this tab only.
const PROFILE = "bg-my-profile", EDIT = "bg-edit-beat";

export const requestMyProfile = () => ask(PROFILE, "1");
/** Whether the page asked for «My profile»; taken once. */
export const takeMyProfileRequest = () => take(PROFILE) !== null;
export const requestBeatEdit = (beatId: string) => ask(EDIT, beatId);
/** The beat the page asked to edit; taken once. */
export const takeBeatEditRequest = () => take(EDIT);

function ask(key: string, value: string): void {
  try { window.sessionStorage.setItem(key, value); } catch { /* private mode: the Gallery simply opens */ }
}
function take(key: string): string | null {
  try {
    const asked = window.sessionStorage.getItem(key);
    if (asked !== null) window.sessionStorage.removeItem(key);
    return asked;
  } catch { return null; }
}
