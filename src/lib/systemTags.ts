// BeatGaler's own tags (owner's decisions, 2026-12-19): «Shared» (the beats friends share with me; a filter, never on a beat) and
// «YouTube» (a real tag on a beat: the Publisher adds it when the beat's video is up, and the owner removes it like any other tag; an
// existing «youtube» tag of the owner's is the same tag). Their colour is fixed and they can't be recoloured or renamed from the tag bar.
//
// The owner's palette also has a green and a red, so a system tag needs to stand apart from a user's tag of that colour. Two ways,
// swapped with SYSTEM_TAG_STYLE alone (pictures of both in the review folder, pend-tags-menu):
//  - "icon": the system's green and YouTube's red, each with its mark before the name in the tag bar (people, the YouTube mark). A user's
//    green tag is only text, so the two never read alike, whatever colours the owner picks. The pick.
//  - "hue": colours outside the owner's palette (cyan, YouTube's own red) and no mark. Cheaper to read, but YouTube's red and the palette's
//    red stay close.
import type { IconName } from "../design-system/components";

export type SystemTagStyle = "icon" | "hue";
export const SYSTEM_TAG_STYLE: SystemTagStyle = "icon";

export interface SystemTag {
  /** The tag's normalised name (lower case), as tag colours and the facets key it. */
  key: string;
  /** How the tag bar writes it. */
  label: string;
  color: string;
  /** The mark before the name, in the "icon" style. */
  icon: IconName | null;
}

const LOOK: Record<SystemTagStyle, Record<"shared" | "youtube", { color: string; icon: IconName | null }>> = {
  icon: { shared: { color: "var(--bg-green)", icon: "people" }, youtube: { color: "#ff3347", icon: "youtube" } },
  hue: { shared: { color: "#4fc3f7", icon: null }, youtube: { color: "#ff0033", icon: null } },
};

/** The fixed «Shared» filter of the tag bar (it is never a tag on a beat). */
export const SHARED_SYSTEM_TAG: SystemTag = { key: "shared", label: "Shared", ...LOOK[SYSTEM_TAG_STYLE].shared };
/** «YouTube»: a beat's tag, with its fixed look. */
export const YOUTUBE_SYSTEM_TAG: SystemTag = { key: "youtube", label: "YouTube", ...LOOK[SYSTEM_TAG_STYLE].youtube };

const ON_BEATS: readonly SystemTag[] = [YOUTUBE_SYSTEM_TAG];
const normal = (tag: string) => tag.trim().toLowerCase();

/** The system tag a beat's tag is, if any («youtube», «YouTube »…). */
export function systemTagOf(tag: string): SystemTag | null {
  const key = normal(tag);
  return ON_BEATS.find((system) => system.key === key) ?? null;
}

/** The fixed colours of the system tags, by normalised name: they win over whatever the owner stored for that name. */
export const SYSTEM_TAG_COLORS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(ON_BEATS.map((tag) => [tag.key, tag.color])));

/** The beat's tags with `system` added once (the stored order kept, the new one last); the same array when it is there already. */
export function withSystemTag(tags: readonly string[], system: SystemTag): readonly string[] {
  return tags.some((tag) => normal(tag) === system.key) ? tags : [...tags, system.label];
}
