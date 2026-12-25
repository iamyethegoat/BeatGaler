// «Visual»: what the video of the active beat is made from, its own cover or an image chosen for it, and how it looks.
import { useRef } from "react";
import type { PublisherViewBeat } from "./publisherParts";
import { Icon } from "./PublisherV3Controls";
import type { PublishPlan } from "./usePublishPlan";

export function VisualStep({ beat, plan, expanded, onExpand }: {
  beat: PublisherViewBeat; plan: PublishPlan; /** The big preview is open. */ expanded: boolean; onExpand: () => void;
}) {
  const { active, images, setImage } = plan;
  const input = useRef<HTMLInputElement>(null);
  const chooseImage = () => input.current?.click();
  const visual = plan.visual(active);
  return <div className="pv3-visual-grid">
    <div className="pv3-source-options">
      <span className="pv3-label">Video source</span>
      <button type="button" className="pv3-source-option" aria-pressed={!images[active] && beat.hasCover} disabled={!beat.hasCover}
        onClick={() => setImage(active, null)}>
        <span className="pv3-radio" />
        <span className="pv3-source-label">{beat.hasCover ? "Original artwork" : "No original artwork"}</span>
        <span className="pv3-source-chevron" />
      </button>
      <button type="button" className="pv3-source-option" aria-pressed={!!images[active]} onClick={chooseImage}>
        <span className="pv3-radio" />
        <span className="pv3-source-label">Custom image</span>
        <span className="pv3-source-chevron"><Icon name="chevron" size={14} /></span>
      </button>
      <input ref={input} type="file" accept="image/*" hidden onChange={e => {
        const chosen = e.target.files?.[0];
        e.target.value = "";
        if (chosen) setImage(active, chosen);
      }} />
    </div>
    <div className={"pv3-preview " + (expanded ? "pv3-preview-big" : "")}>
      {visual ? <>
        <img src={visual} alt={"Visual for " + beat.title} />
        <button type="button" className="pv3-preview-expand" aria-label="Expand preview" onClick={onExpand}><Icon name="expand" size={16} /></button>
      </> : <div className="pv3-preview-empty">
        <Icon name="image" size={20} />
        <strong>This beat has no cover</strong>
        <span>Choose an image to make its video.</span>
        <button type="button" onClick={chooseImage}>Choose image</button>
      </div>}
    </div>
  </div>;
}
