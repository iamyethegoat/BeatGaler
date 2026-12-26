// The selection bar: a dock that floats at the bottom while beats are being selected.
import { Button } from "../../../design-system/components";
import type { IconName } from "../../../design-system/components";
import { useState } from "react";
import { COMING_SOON, Soon, soonUnless } from "../../comingSoon";
import { PhoneMenuSheet } from "../../phone/PhoneMenuSheet";
import type { SoonFeature } from "../../comingSoon";
import { PACK_BEATS_MIN } from "../../sharing/sharesApi";

export function SelectionDock({ count, status, compact, onSelectAll, onAddToFolder, onQuickPack, onPublic, onPrivate, onSell, onSend, onDownload, onEdit, onUpload, onTrash }: {
  onSend?: () => void;
  /** Phone: three actions in sight and the rest under «···»; the count goes up beside the header's «Done». */ compact?: boolean;
  count: number; /** State of the selection on the server; actions need it "active". */ status: string; onSelectAll: () => void;
  /** Present where the server has folders. */ onAddToFolder?: () => void;
  /** Present where the server shares (Quick Packs); absent, the action is "Coming soon". */ onQuickPack?: () => void;
  /** Present where the server has visibility and a selected beat would change. */ onPublic?: () => void; onPrivate?: () => void;
  /** Present where the store is on. */ onSell?: () => void; onDownload: () => void; onEdit: () => void;
  /** Absent where this build has no Publisher. */ onUpload?: () => void; onTrash: () => void;
}) {
  const [more, setMore] = useState(false);
  const idle = count === 0 || status !== "active";
  const off = (min = 1) => idle || count < min;
  const action = (icon: IconName, label: string, onClick?: () => void, feature?: SoonFeature, min?: number) => {
    const soon = feature !== undefined && COMING_SOON[feature];
    const button = <Button variant="bare" size={36} icon={icon} disabled={soon || off(min)} onClick={onClick}>{label}</Button>;
    return soon ? <Soon>{button}</Soon> : button;
  };
  const total = <b data-selection-count={count} data-selection-status={status}>{count} selected</b>;
  const folder = onAddToFolder && action("folder", "Add to folder", onAddToFolder);
  const send = onSend && action("people", "Send to friend", onSend);
  /* A Quick Pack is of two beats or more. */
  const packSoon = onQuickPack ? undefined : "quickPacks";
  if (compact) {
    // The rest, as a sheet. «Upload to YouTube» is left out: the Publisher does not open on a phone.
    const rest: Record<string, (() => void) | undefined> = {
      all: onSelectAll, edit: onEdit, pack: onQuickPack, public: onPublic, private: onPrivate, sell: onSell, download: onDownload,
    };
    return <>
      <div className="bgs-dock-count">{total}</div>
      <div className="bgs-dock" data-compact="" role="toolbar" aria-label="Selection">
        {folder}{send}{action("trash", "Trash", onTrash)}
        <Button variant="bare" size={36} icon="more" label="More" aria-haspopup="menu" onClick={() => setMore(true)} />
      </div>
      {more && <PhoneMenuSheet title={`${count} selected`} onClose={() => setMore(false)} onPick={(id) => rest[id]?.()} items={[
        { id: "all", label: "Select All", icon: "select" },
        { id: "edit", label: "Edit", icon: "edit", disabled: off() },
        soonUnless(!packSoon, { id: "pack", label: "Quick Pack", icon: "pack", disabled: off(PACK_BEATS_MIN) }),
        ...(onPublic ? [{ id: "public", label: "Make public", icon: "globe" as const, disabled: off() }] : []),
        ...(onPrivate ? [{ id: "private", label: "Make private", icon: "lock" as const, disabled: off() }] : []),
        ...(onSell ? [{ id: "sell", label: "Sell", icon: "tag" as const, disabled: off() }] : []),
        { id: "download", label: "Download", icon: "download", disabled: off() },
      ]} />}
    </>;
  }
  // The order of the menus: Edit, the ways to send them, where they live and who sees them, Download, YouTube, and removing them last, apart. Of the
  // two visibilities only one has room here (the card menu has both).
  return (
    <div className="bgs-dock" role="toolbar" aria-label="Selection">
      {total}
      <Button className="bgs-dock-all" variant="ghost" onClick={onSelectAll}>Select All</Button>
      {action("edit", "Edit", onEdit)}
      {send}
      {action("pack", "Quick Pack", onQuickPack, packSoon, PACK_BEATS_MIN)}
      <hr />
      {folder}
      {onPublic ? action("globe", "Make public", onPublic) : onPrivate && action("lock", "Make private", onPrivate)}
      {onSell && action("tag", "Sell", onSell)}
      {action("download", "Download", onDownload)}
      {onUpload && action("youtube", "Upload to YouTube", onUpload)}
      <hr />
      <Button className="bgs-dock-trash" variant="bare" size={36} icon="trash" disabled={idle} onClick={onTrash}>Move to Trash</Button>
    </div>
  );
}
