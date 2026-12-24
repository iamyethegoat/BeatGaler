// The selection bar: a dock that floats at the bottom while beats are being selected.
import { Button } from "../../../design-system/components";
import type { IconName } from "../../../design-system/components";
import { useState } from "react";
import { COMING_SOON, Soon, soonItem, soonUnless } from "../../comingSoon";
import { PhoneMenuSheet } from "../../phone/PhoneMenuSheet";
import type { SoonFeature } from "../../comingSoon";
import { PACK_BEATS_MIN } from "../../sharing/sharesApi";

export function SelectionDock({ count, status, compact, onSelectAll, onAddToFolder, onQuickPack, onSell, onSend, onEdit, onUpload, onTrash }: {
  onSend?: () => void;
  /** Phone: three actions in sight and the rest under «···»; the count goes up beside the header's «Done». */ compact?: boolean;
  count: number; /** State of the selection on the server; actions need it "active". */ status: string; onSelectAll: () => void;
  /** Present where the server has folders. */ onAddToFolder?: () => void;
  /** Present where the server shares (Quick Packs); absent, the action is "Coming soon". */ onQuickPack?: () => void;
  /** Present where the store is on. */ onSell?: () => void; onEdit: () => void;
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
    const rest: Record<string, (() => void) | undefined> = { all: onSelectAll, sell: onSell, pack: onQuickPack, edit: onEdit };
    return <>
      <div className="bgs-dock-count">{total}</div>
      <div className="bgs-dock" data-compact="" role="toolbar" aria-label="Selection">
        {folder}{send}{action("trash", "Trash", onTrash)}
        <Button variant="bare" size={36} icon="more" label="More" aria-haspopup="menu" onClick={() => setMore(true)} />
      </div>
      {more && <PhoneMenuSheet title={`${count} selected`} onClose={() => setMore(false)} onPick={(id) => rest[id]?.()} items={[
        { id: "all", label: "Select All", icon: "select" },
        ...(onSell ? [{ id: "sell", label: "Sell", icon: "tag" as const, disabled: off() }] : []),
        soonUnless(!packSoon, { id: "pack", label: "Quick Pack", icon: "pack", disabled: off(PACK_BEATS_MIN) }),
        { id: "edit", label: "Edit", icon: "edit", disabled: off() },
        soonItem("bulkDownload", { id: "download", label: "Download", icon: "download" }),
      ]} />}
    </>;
  }
  return (
    <div className="bgs-dock" role="toolbar" aria-label="Selection">
      {total}
      <Button className="bgs-dock-all" variant="ghost" onClick={onSelectAll}>Select All</Button>
      {folder}
      {onSell && action("tag", "Sell", onSell)}
      {action("pack", "Quick Pack", onQuickPack, packSoon, PACK_BEATS_MIN)}
      {send}
      {action("edit", "Edit", onEdit)}
      {onUpload && action("youtube", "Upload to YouTube", onUpload)}
      {action("download", "Download", undefined, "bulkDownload")}
      <hr />
      <Button className="bgs-dock-trash" variant="bare" size={36} icon="trash" disabled={idle} onClick={onTrash}>Move to Trash</Button>
    </div>
  );
}
