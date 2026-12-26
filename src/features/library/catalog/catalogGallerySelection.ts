// What the Gallery does with the selection, on the interaction store: marks and «Select all», the edit and the trash of several beats,
// the tag's rename window, and the notice each one leaves.
import type { BulkChange } from "../../../components/drawer/drawerSave";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
import type { Beat } from "../../../types";
import type { BulkState, CatalogInteractionStore, InteractionQuery, RenameState } from "./catalogInteractionStore";

/** The window that renames a tag everywhere (its new name → how many beats → rename): its props, or null while closed. */
export function renameView(
  store: Pick<CatalogInteractionStore, "setRenameTarget" | "previewRename" | "backRename" | "closeRename">,
  rename: RenameState | null, confirm: () => void,
) {
  return rename && {
    rename: { oldTag: rename.from, newTag: rename.to, stage: rename.stage === "name" ? "name" as const : "confirm" as const },
    busy: rename.stage === "running", error: rename.error,
    affectedCount: (rename.preview?.countActive ?? 0) + (rename.preview?.countTrash ?? 0),
    onNewTagChange: store.setRenameTarget, onContinue: () => { void store.previewRename(); }, onBack: store.backRename,
    onCancel: store.closeRename, onConfirm: confirm,
  };
}

/** Resultado de una operación en lote: bloqueada o a medias es un error; completa, un éxito. */
function bulkNotice(action: string, { status, error, report }: BulkState): Notice | null {
  if (status === "BLOCKED") return error ? errorNotice(error) : null;
  const text = `${action}: ${report.confirmed}/${report.total} confirmed${report.completed ? "" : ` (${status.toLowerCase()})`}.`;
  return report.completed ? successNotice(text) : errorNotice(text);
}

export function createGallerySelection({ store: interactionStore, query, ordinalOf, residentIds, setSelectMode, setNotice, refreshAfterMutation }: {
  store: Pick<CatalogInteractionStore, "toggle" | "getSnapshot" | "clearSelection" | "selectAll" | "startBulk" | "confirmRename" | "closeRename">;
  query: InteractionQuery;
  ordinalOf(beatId: string): number | undefined;
  /** The cards on screen: after a Shift range their marks are read again from the server. */
  residentIds?: () => string[];
  setSelectMode(value: boolean): void;
  setNotice(value: Notice | null): void;
  refreshAfterMutation(): void;
}) {
  function toggleSelection(beat: Beat | null, shiftKey: boolean) {
    if (!beat) { setSelectMode(true); return; }
    void interactionStore.toggle(beat.id, { shiftKey, ordinal: ordinalOf(beat.id) ?? null, query, residentIds }).catch(() => {});
  }
  function toggleSelectAll() {
    const { status, defaultSelected } = interactionStore.getSnapshot().selection;
    if (status === "active" && defaultSelected) void interactionStore.clearSelection();
    else void interactionStore.selectAll(query).catch(() => {});
  }
  function clearSelection() { void interactionStore.clearSelection(); }
  function finishSelection() { setSelectMode(false); void interactionStore.clearSelection(); }
  /** Se cumple cuando el servidor acepta el cambio (la ventana ya puede cerrarse) y falla si no lo acepta (lo escrito sigue en ella). */
  function applyBulkUpdate({ rating, tagsOp, privacy }: BulkChange): Promise<void> {
    const patch = rating === undefined ? {} : { rating };
    const sharing = privacy && { privacy };
    const action = !privacy || tagsOp || rating !== undefined ? "Bulk edit" : privacy === "PUBLIC" ? "Made public" : "Made private";
    return new Promise((resolve, reject) => {
      let accepted = false;
      const onAccepted = () => { accepted = true; resolve(); };
      void interactionStore.startBulk("BULK_PATCH", patch, tagsOp, sharing, onAccepted).then((r) => {
        const report = bulkNotice(action, r);
        setNotice(sharing && r.report.notExecuted > 0 && report
          ? errorNotice(report.text + " Beats in folders and saved copies keep their visibility.")
          : report);
        setSelectMode(false);
        refreshAfterMutation();
      }).catch((e) => { if (accepted) setNotice(errorNotice(String(e?.message ?? e))); else reject(e); });
    });
  }
  function handleRemoveBulk() {
    void interactionStore.startBulk("BULK_TRASH").then((r) => {
      setNotice(bulkNotice("Moved to trash", r));
      setSelectMode(false);
      refreshAfterMutation();
    }).catch((e) => setNotice(errorNotice(String(e?.message ?? e))));
  }

  function confirmTagRename() {
    void interactionStore.confirmRename().then((final) => {
      if (final?.report.completed) {
        setNotice(successNotice(`Tag renamed: ${final.report.confirmed} beats.`));
        interactionStore.closeRename();
      } else if (final) {
        const failure = interactionStore.getSnapshot().rename?.error;
        setNotice(failure ? errorNotice(failure) : null);
      }
      refreshAfterMutation();
    });
  }

  return { toggleSelection, toggleSelectAll, clearSelection, finishSelection, applyBulkUpdate, handleRemoveBulk, confirmTagRename };
}
