// The selection bar: a dock that floats at the bottom while beats are being selected.
import { Button } from "../../../design-system/components";
import type { IconName } from "../../../design-system/components";
import { COMING_SOON, Soon } from "../../comingSoon";
import type { SoonFeature } from "../../comingSoon";
import { PACK_BEATS_MIN } from "../../sharing/sharesApi";

export function SelectionDock({ count, status, onSelectAll, onAddToFolder, onQuickPack, onSend, onEdit, onUpload, onTrash }: {
  onSend?: () => void;
  /** Phone: three actions in sight and the rest under «···» (F2). */ compact?: boolean;
  count: number; /** State of the selection on the server; actions need it "active". */ status: string; onSelectAll: () => void;
  /** Present where the server has folders. */ onAddToFolder?: () => void;
  /** Present where the server shares (Quick Packs); absent, the action is "Coming soon". */ onQuickPack?: () => void; onEdit: () => void;
  /** Absent where this build has no Publisher. */ onUpload?: () => void; onTrash: () => void;
}) {
  const idle = count === 0 || status !== "active";
  const action = (icon: IconName, label: string, onClick?: () => void, feature?: SoonFeature, min = 1) => {
    const soon = feature !== undefined && COMING_SOON[feature];
    const button = <Button variant="bare" size={36} icon={icon} disabled={soon || idle || count < min} onClick={onClick}>{label}</Button>;
    return soon ? <Soon>{button}</Soon> : button;
  };
  return (
    <div className="bgs-dock" role="toolbar" aria-label="Selection">
      <b data-selection-count={count} data-selection-status={status}>{count} selected</b>
      <Button className="bgs-dock-all" variant="ghost" onClick={onSelectAll}>Select All</Button>
      {onAddToFolder && action("folder", "Add to folder", onAddToFolder)}
      {/* A Quick Pack is of two beats or more. */}
      {action("pack", "Quick Pack", onQuickPack, onQuickPack ? undefined : "quickPacks", PACK_BEATS_MIN)}
      {onSend && action("people", "Send to friend", onSend)}
      {action("edit", "Edit", onEdit)}
      {onUpload && action("youtube", "Upload to YouTube", onUpload)}
      {action("download", "Download", undefined, "bulkDownload")}
      <hr />
      <Button className="bgs-dock-trash" variant="bare" size={36} icon="trash" disabled={idle} onClick={onTrash}>Move to Trash</Button>
    </div>
  );
}
