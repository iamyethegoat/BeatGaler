// The menu of a beat's card, wherever the card is (the Gallery, a public profile): the same one from its «···», a right click or, on a phone,
// holding the card.
import { createPortal } from "react-dom";
import { Menu, type MenuItem } from "../design-system/components";
import { useOnlyMenu } from "../design-system/useDismiss";
import { PhoneHoldMenu } from "../features/phone/PhoneHoldMenu";
import "../features/design/shared/beatCard.css";

const MENU_WIDTH = 240;
const menuHeight = (items: readonly MenuItem[]) => 16 + items.reduce((sum, item) => sum + (item.kind === "separator" ? 9 : 44), 0);

/** Called right before a card opens ITS menu: only one card menu is ever open. */
export const closeCardMenus = () => { window.dispatchEvent(new Event("beatcard:close-menus")); };

/** The system's Menu at a point of the screen. It closes on a click or right click elsewhere, Escape, any scroll (its card moves away), or when
 *  another card opens its menu; a choice is `onPick`'s to close. On a phone the same menu is PhoneHoldMenu's: over a veil (a tap on it closes),
 *  under the card that was held or its «···». */
export function CardMenu({ x, y, keyboard, label, items, onPick, onClose, phone }: { x: number; y: number; /** Opened with the keyboard: the first entry takes the focus. */ keyboard: boolean; label: string;
  items: readonly MenuItem[]; onPick: (id: string) => void; onClose: () => void;
  phone?: { /** The card (held: it lifts at x, y) or its «···». */ from: HTMLElement; lift: boolean } }) {
  // Under the phone's veil nothing scrolls but the menu.
  useOnlyMenu(onClose, { veiled: Boolean(phone), scroll: true });

  if (phone) return <PhoneHoldMenu from={phone.from} point={phone.lift ? { x, y } : null} onClose={onClose}><Menu label={label} items={items} onPick={onPick} /></PhoneHoldMenu>;
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - menuHeight(items) - 8));
  return createPortal(
    <div className="bg-root bg-card-menu" style={{ left, top }} onClick={e => e.stopPropagation()}>
      <Menu pop autoFocus={keyboard} label={label} items={items} onPick={onPick} />
    </div>,
    document.body,
  );
}
