// Features the approved design shows but the product does not have yet. One switch per feature, all in this table: the
// control is drawn in its place, switched off, with a "Coming soon" note. To turn a feature on, set its switch to false
// and wire its control where it is rendered (each one is marked with the feature's name).
import type { ReactNode } from "react";
import type { MenuItem } from "../design-system/components";
import "./comingSoon.css";

export const COMING_SOON = {
  profile: true,        // Places menu, account menu, Settings → Account: Edit profile and the People card: View gallery
  folders: true,        // selection dock and card menus: Add to folder
  quickPacks: true,     // selection dock and card menus: Quick Pack
  bulkDownload: true,   // selection dock and the menu of several selected cards: Download
  visibility: true,     // card menu: Make public; beat object and "Edit N beats": Private / Public (and the dot beside a name)
  prices: true,         // beat object: the price of a beat
  beatLink: true,       // beat object: Copy link
  yearlyBilling: true,  // Settings → Plan: Monthly / Yearly
};
export type SoonFeature = keyof typeof COMING_SOON;
const SOON_NOTE = "Coming soon";

type Item = Extract<MenuItem, { kind?: "item" }>;
/** A menu entry of a built feature that Galer Cloud may still have off (People and the Inbox: friends): it shows like one coming soon
 *  until `on`. */
export const soonUnless = (on: boolean, item: Item): MenuItem => (on ? item : { ...item, disabled: true, trail: SOON_NOTE });
/** A menu entry of a feature: while the feature is off it carries the note and cannot be chosen. */
export const soonItem = (feature: SoonFeature, item: Item): MenuItem => soonUnless(!COMING_SOON[feature], item);

/** A control of a feature that is still off: the note shows under the pointer. */
export function Soon({ children }: { children: ReactNode }) {
  return <span className="bgs-soon" data-note={SOON_NOTE}>{children}</span>;
}
