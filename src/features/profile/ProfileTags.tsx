// The tags of a public profile in its header: the Gallery's tag row to look at and filter by one, without what only its owner does there
// (exclude, recolour, rename).
import { useRef, type CSSProperties } from "react";
import { Icon } from "../../design-system/components";
import { SYSTEM_TAG_STYLE, systemTagOf } from "../../lib/systemTags";
import { useSidewaysRow } from "../library/shell/useSidewaysRow";

export function ProfileTags({ tags, colors, chosen, onChoose }: {
  tags: readonly string[]; /** By normalised name. */ colors: Readonly<Record<string, string>>; chosen: string | undefined; onChoose: (tag: string | undefined) => void;
}) {
  const row = useRef<HTMLElement>(null), track = useRef<HTMLDivElement>(null);
  const more = useSidewaysRow(row, track, tags.join("|"));
  return <nav ref={row} className="bgs-tags" aria-label="Tags" data-more-left={more.left ? "" : undefined} data-more-right={more.right ? "" : undefined}>
    <div ref={track} className="bgs-tags-track">
      <button type="button" className="bgs-tag" aria-pressed={!chosen} onClick={() => onChoose(undefined)}>All</button>
      {tags.map(tag => {
        const color = colors[tag.trim().toLowerCase()], system = systemTagOf(tag);
        return <button type="button" className="bgs-tag" key={tag} aria-pressed={chosen === tag} data-tinted={color ? "" : undefined} data-system={system ? "" : undefined}
          style={color ? { "--tint": color } as CSSProperties : undefined} onClick={() => onChoose(tag)}>
          {SYSTEM_TAG_STYLE === "icon" && system?.icon && <Icon name={system.icon} />}{system ? system.label : tag}</button>;
      })}
    </div>
  </nav>;
}
