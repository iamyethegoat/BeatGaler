import { memo } from "react";
import { Chip } from "../../../design-system/components";
import { cardTags } from "./beatCardTags";
import "./beatCard.css"; // every card has this row, with a player (BeatCard) or without (PublicBeatGrid)

/** The tag row of a card (the Gallery's and a public profile's): the names that fit and a dot for each colour that did not, which the shared
 *  tag peek (BeatTagPeek) reveals by name. `colors`: by normalised name (lib/tagColors). */
export const BeatTagRow = memo(function BeatTagRow({ tags, colors }: { tags: readonly string[]; colors: Readonly<Record<string, string>> }) {
  const shown: Record<string, string> = {};
  for (const tag of tags) { const color = colors[tag.trim().toLowerCase()]; if (color) shown[tag] = color; }
  const { names, dots, hidden } = cardTags(tags, shown);
  return <div className="bg-card-tags" data-beat-tag-trigger data-hidden-tags={JSON.stringify(hidden)}
    data-hidden-colors={JSON.stringify(shown)} tabIndex={hidden.length ? 0 : undefined}
    aria-label={hidden.length ? `Additional tags: ${hidden.join(", ")}` : undefined}>
    {names.map(tag => <Chip small key={tag} color={shown[tag]}>{tag.toLowerCase()}</Chip>)}
    {dots.map(color => <i className="bg-tagdot" key={color} style={{ background: color }} />)}
  </div>;
});
