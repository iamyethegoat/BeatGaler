// The Gallery's header on a phone. F0: the seam only — the desktop header, until F2 draws the phone's own.
import type { ReactNode } from "react";

export { default as PhoneChrome } from "../design/GALLERY/GalleryChrome";

/** The rows above the grid on a phone (tags, folders, Quick Packs), only at the very top of the Gallery. F2 draws them. */
export function PhoneTopRows(_props: { /** My folders and the ones shared with me: the same cards the desktop grid leads with. */ folders: readonly { id: string; node: ReactNode }[]; packs: ReactNode }) {
  return null;
}
