// The notice shown while a file is dragged over the gallery, away from any beat: dropping it there adds a new beat.
import { Icon } from "../../../design-system/components";
import "./dropHint.css";

export function CatalogDropHint({ bottom, onBeats }: { bottom: number; /** Whether dropping on a beat does something too. */ onBeats: boolean }) {
  return (
    <div className="bg-root bgo-drop" data-testid="catalog-drop-overlay" aria-hidden style={{ bottom }}>
      <Icon name="plus" />
      <div><b>Drop here to add it as a new beat</b>{onBeats && <small>Or drop it on a beat to add it to that beat.</small>}</div>
    </div>
  );
}
