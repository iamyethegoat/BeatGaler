import ReactDOM from "react-dom";
import { Button, GlassObject, List } from "../../../design-system/components";
import { ObjectLayer } from "../../../components/ObjectLayer";

type Props = {
  rename: { oldTag: string; newTag: string; stage: "name" | "confirm" };
  busy: boolean;
  error: string | null;
  affectedCount: number;
  onNewTagChange: (value: string) => void;
  onContinue: () => void;
  onBack: () => void;
  onCancel: () => void;
  onConfirm: () => void;
};

export default function TagRenameDialog({
  rename, busy, error, affectedCount,
  onNewTagChange, onContinue, onBack, onCancel, onConfirm,
}: Props) {
  const normalizedOld = rename.oldTag.trim().toLowerCase();
  const normalizedNew = rename.newTag.trim().toLowerCase();

  const canContinue = Boolean(normalizedNew) && normalizedNew !== normalizedOld;
  const errorLine = error && <p className="bgo-error" role="alert">{error}</p>;

  return ReactDOM.createPortal(
    <ObjectLayer kind="rename" onClose={onCancel} dismissable={!busy}>
      <GlassObject size="small" title="Rename tag globally">
        {rename.stage === "name" ? (
          <>
            <p className="bgo-text">The original metadata order will be preserved; only the matching tag name changes.</p>
            <span className="bg-field bgo-field">
              <input autoFocus aria-label="New tag name" value={rename.newTag} onChange={event => onNewTagChange(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && canContinue) onContinue(); }} />
            </span>
            {errorLine}
            <div className="bgo-foot">
              <Button onClick={onCancel}>Cancel</Button>
              <Button variant="primary" disabled={!canContinue} onClick={onContinue}>Continue</Button>
            </div>
          </>
        ) : (
          <>
            <List>
              <div className="bgo-block">
                <p><b>{normalizedOld}</b> → <b>{normalizedNew}</b></p>
                <p>{affectedCount === 1 ? "1 beat" : `${affectedCount} beats`} will change, those in the trash included.</p>
              </div>
            </List>
            <p className="bgo-text">Once it starts, it finishes even if you close Beat Galer.</p>
            {errorLine}
            <div className="bgo-foot">
              <Button disabled={busy} onClick={onBack}>Back</Button>
              <Button variant="confirm" disabled={busy || affectedCount === 0} onClick={onConfirm}>{busy ? "Renaming…" : "Rename everywhere"}</Button>
            </div>
          </>
        )}
      </GlassObject>
    </ObjectLayer>, document.body
  );
}
