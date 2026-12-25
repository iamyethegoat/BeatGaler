// Tags are written, as in the approved design: Enter or comma adds, Tab completes with the first suggestion, Backspace on
// an empty text removes the last one, clicking a tag removes it. At most six suggestions show below (the ones matching
// what is typed, or the first ones given); the full list of tags is never shown. Tag rules are the app's (metadataValidation).
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { Icon } from "../design-system/components";
import { cleanTags, normalizeTag, validateTag } from "../lib/metadataValidation";
import { useTagColors } from "../lib/tagColors";
import "./tagField.css";

const MAX_TAGS = 30;
const MAX_IDEAS = 6;

export function TagField({ tags, onChange, text, onText, suggestions = [], autoFocus }: {
  tags: string[]; onChange: (tags: string[]) => void;
  /** The text being typed lives in the owner, so that saving can include a tag that was written but not confirmed. */
  text: string; onText: (text: string) => void;
  suggestions?: readonly string[]; autoFocus?: boolean;
}) {
  const colors = useTagColors();
  const [error, setError] = useState<string | null>(null);

  // Tags that arrive in another shape (capitals, repeated, not allowed) are cleaned once, as the previous editor did.
  useEffect(() => {
    const cleaned = cleanTags(tags);
    const same = cleaned.tags.length === tags.length && cleaned.tags.every((tag, index) => tag === normalizeTag(tags[index] || ""));
    if (!same) onChange(cleaned.tags);
  }, [tags, onChange]);

  const typed = normalizeTag(text);
  const typedCheck = text.trim() ? validateTag(text) : null;
  const typedReason = typedCheck && typedCheck.valid === false ? typedCheck.reason : null;
  const chosen = tags.map(normalizeTag);
  const free = suggestions.map(normalizeTag).filter((tag, index, list) => !!tag && list.indexOf(tag) === index && validateTag(tag).valid && !chosen.includes(tag));
  const ideas = (typed ? [...free.filter((tag) => tag.startsWith(typed)), ...free.filter((tag) => tag.indexOf(typed) > 0)] : free).slice(0, MAX_IDEAS);
  const shownError = typedReason ? `Invalid tag — ${typedReason}` : error;

  const add = (raw: string): boolean => {
    const result = validateTag(raw);
    if (result.valid === false) { setError(`Invalid tag — ${result.reason}`); return false; }
    setError(null);
    if (chosen.includes(result.normalized)) return true;
    if (tags.length >= MAX_TAGS) { setError(`Invalid tag — Maximum ${MAX_TAGS} tags per beat.`); return false; }
    onChange([...chosen.filter(Boolean), result.normalized]);
    return true;
  };
  const addAndClear = (raw: string) => { if (add(raw)) onText(""); };

  return (
    <div className="bgo-tags" data-prevent-enter-save="true">
      <label className="bgo-tags-box" data-invalid={typedReason ? "" : undefined}>
        {tags.map((tag) => {
          const color = colors[normalizeTag(tag)];
          return (
            <button type="button" key={tag} className="bg-chip" aria-label={`Remove ${tag}`} data-tinted={color ? "" : undefined}
              style={color ? { "--tint": color } as CSSProperties : undefined} onClick={() => onChange(tags.filter((item) => item !== tag))}><span>{tag}</span><Icon name="x" /></button>
          );
        })}
        <input value={text} aria-label="Tag" aria-invalid={!!typedReason} autoFocus={autoFocus} placeholder={tags.length ? "" : "Type a tag, press Enter"}
          onChange={(event) => { onText(event.target.value); setError(null); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") { event.preventDefault(); event.stopPropagation(); if (text.trim()) addAndClear(text); }
            else if (event.key === "Tab" && typed && ideas.length) { event.preventDefault(); event.stopPropagation(); addAndClear(ideas[0]); }
            else if (event.key === "Backspace" && !text && tags.length) onChange(tags.slice(0, -1));
          }} />
      </label>
      {ideas.length > 0 && (
        <div className="bgo-tags-ideas" role="group" aria-label="Suggested tags">
          {ideas.map((tag) => <button type="button" key={tag} className="bg-chip" onClick={() => addAndClear(tag)}><span>{tag}</span><Icon name="plus" /></button>)}
        </div>
      )}
      {shownError && <em className="bgo-hint" data-tone="error" role="alert">{shownError}</em>}
    </div>
  );
}
