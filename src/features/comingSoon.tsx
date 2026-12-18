// Features the approved design shows but the product does not have yet. One switch per feature, all in this table: the
// control is drawn in its place, switched off, with a "Coming soon" note. To turn a feature on, set its switch to false
// and wire its control where it is rendered (each one is marked with the feature's name). A feature the server announces
// (Quick Packs and beat links) keeps its switch while its control depends on the handler.
import type { ReactNode } from "react";
import type { MenuItem } from "../design-system/components";
import "./comingSoon.css";

export const COMING_SOON = {
  quickPacks: true,     // selection dock and card menus: Quick Pack (on with capabilities.sharing)
  bulkDownload: true,   // selection dock and the menu of several selected cards: Download
  prices: true,         // beat object: the price of a beat
  beatLink: true,       // beat object: Copy link (on with capabilities.sharing; the card menu shows it only then)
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

/** A control of a feature that is still off. Interactive controls can open the note explicitly. */
export function Soon({ children, open }: { children: ReactNode; open?: boolean }) {
  return <span className="bgs-soon" data-note={open === undefined ? SOON_NOTE : undefined}>{children}{open && <span className="bgs-soon-note" role="status">{SOON_NOTE}</span>}</span>;
}
