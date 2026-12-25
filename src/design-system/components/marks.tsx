// The small marks of a beat: its tags, who can see it, its stars and its key.
import type { CSSProperties, ReactNode } from "react";

/** A tag with a colour takes a light tint of it. */
export const Chip = ({ children, small, color }: { children: ReactNode; small?: boolean; color?: string }) => (
  <span className="bg-chip" data-size={small ? 20 : undefined} data-tinted={color ? "" : undefined}
    style={color ? { "--tint": color } as CSSProperties : undefined}>{children}</span>
);

export type Visibility = "private" | "shared" | "public";
/** Green = public. Yellow = other people can see it (cowork, Quick Pack). Private beats carry no dot. */
export const Dot = ({ tone }: { tone: Visibility }) => (
  <i className="bg-dot" data-tone={tone} role="img" aria-label={tone === "public" ? "Public" : tone === "shared" ? "Shared" : "Private"} />
);

const STAR_PATH = "M12 3.2l2.7 5.6 6.1.8-4.4 4.3 1.1 6.1L12 17.1 6.5 20l1.1-6.1-4.4-4.3 6.1-.8z";
/** The five stars. With `onRate` each star is a button (same look): a click gives that many stars, a click on the current one clears them. */
export function Stars({ value, onRate }: { value: number; onRate?: (stars: number) => void }) {
  const full = Math.max(0, Math.min(5, Math.round(value)));
  const star = (index: number) => (
    <svg key={index} viewBox="0 0 24 24" data-off={index >= full ? "" : undefined} aria-hidden="true"><path d={STAR_PATH} /></svg>
  );
  if (!onRate) return <span className="bg-stars" role="img" aria-label={`${full} of 5 stars`}>{[0, 1, 2, 3, 4].map(star)}</span>;
  return <span className="bg-stars" role="group" aria-label={`Your rating: ${full} of 5 stars`}>{[0, 1, 2, 3, 4].map((index) => (
    <button key={index} type="button" aria-pressed={index < full}
      aria-label={index + 1 === full ? `Clear your ${full}-star rating` : `Rate ${index + 1} of 5 stars`}
      onClick={(event) => { event.stopPropagation(); onRate(index + 1 === full ? 0 : index + 1); }}>{star(index)}</button>))}</span>;
}

/* Tags of a card never get cut: the ones that fit show their name, the rest become a dot — of the tag's colour if it has one. */
let ruler: CanvasRenderingContext2D | null | undefined;
const textWidth = (text: string) => {
  if (ruler === undefined) {
    ruler = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    if (ruler) ruler.font = "500 11px 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif";
  }
  return Math.ceil(ruler ? ruler.measureText(text).width : text.length * 6.2);
};
const NEUTRAL_DOT = "var(--bg-text-off)";
export function packTags(tags: readonly string[], colors: Readonly<Record<string, string>>, width = 150): { names: string[]; dots: string[] } {
  for (let named = tags.length; named >= 0; named--) {
    // One dot per colour: several hidden tags without colour share a single grey dot.
    const names = tags.slice(0, named), dots = [...new Set(tags.slice(named).map((tag) => colors[tag] ?? NEUTRAL_DOT))];
    // Chip: text + 16 of padding. Dot: 6. Gap: 5.
    const used = names.reduce((sum, tag) => sum + textWidth(tag.toLowerCase()) + 17, 0) + dots.length * 6 + Math.max(0, names.length + dots.length - 1) * 5;
    if (used <= width) return { names: [...names], dots };
  }
  return { names: [], dots: [] };
}
/** "D minor" → "Dm", "G major" → "G". */
export const shortKey = (key: string) => key.replace(/\s*minor$/i, "m").replace(/\s*major$/i, "");
/** What a beat's row says under its name: «120 BPM · Dm», only the parts it has. */
export const beatNote = ({ bpm, key }: { bpm?: string | number | null; key?: string | null }) =>
  [bpm ? `${bpm} BPM` : "", key ? shortKey(key) : ""].filter(Boolean).join(" · ");
