// Features the approved design shows but the product does not have yet. One switch per feature, all in this table: the
// control is drawn in its place, switched off, with a "Coming soon" note. To turn a feature on, set its switch to false
// and wire its control where it is rendered (each one is marked with the feature's name). A feature the server announces
// (`quickPacks` and `beatLink` with capabilities.sharing, `folders` with capabilities.folders, Edit profile with
// capabilities.profile) keeps its switch: its control is on where its handler is passed.
import type { ReactNode } from "react";
import type { MenuItem } from "../design-system/components";
import "./comingSoon.css";

export const COMING_SOON = {
  people: true,         // Places menu
  profile: true,        // Places menu, account menu and Settings → Account: Edit profile
  inbox: true,          // account menu
  folders: true,        // selection dock and card menus: Add to folder (on with capabilities.folders)
  quickPacks: true,     // selection dock and card menus: Quick Pack (on with capabilities.sharing)
  bulkDownload: true,   // selection dock and the menu of several selected cards: Download
  visibility: true,     // card menu: Make public; beat object and "Edit N beats": Private / Public (and the dot beside a name)
  prices: true,         // beat object: the price of a beat
  beatLink: true,       // beat object: Copy link (on with capabilities.sharing; the card menu shows it only then)
  yearlyBilling: true,  // Settings → Plan: Monthly / Yearly
};
export type SoonFeature = keyof typeof COMING_SOON;
const SOON_NOTE = "Coming soon";

/** A menu entry of a feature: while the feature is off it carries the note and cannot be chosen. */
export const soonItem = (feature: SoonFeature, item: Extract<MenuItem, { kind?: "item" }>): MenuItem =>
  COMING_SOON[feature] ? { ...item, disabled: true, trail: SOON_NOTE } : item;

/** A control of a feature that is still off: the note shows under the pointer. */
export function Soon({ children }: { children: ReactNode }) {
  return <span className="bgs-soon" data-note={SOON_NOTE}>{children}</span>;
}
