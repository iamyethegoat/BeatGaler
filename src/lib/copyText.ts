// Copying to the clipboard, and saying it.
import { errorNotice, successNotice, type Notice } from "./notice";

/** Whether `text` is now in the clipboard: false when the browser refuses or has none. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/** Copies a link and says how it went. */
export async function copyLink(url: string, notify: (notice: Notice) => void): Promise<void> {
  notify(await copyText(url) ? successNotice("Link copied") : errorNotice("Couldn't copy the link."));
}
