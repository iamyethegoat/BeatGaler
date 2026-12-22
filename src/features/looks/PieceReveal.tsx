// Ola 8: the screen of a piece you just got, the same everywhere (owner, 19-dic): in «Create profile» after the Beta Hat, for each piece
// the account already had (the headphones of its first beat, a gift…), and over the Gallery whenever a piece is unlocked later (a goal,
// the month's piece). The piece floats alone and large over your picture, with its name and why you got it; «Put it on» wears it.
// Pieces given together (the headphones light and dark) are one screen with a choice between them.
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../design-system/components";
import { ProfileLook } from "./ProfileLook";
import { playLookSound } from "./lookSounds";
import { scopeIds, usePiece } from "./lookAssets";
import { headPaint, previewLayers, type LookLayer, type LookPiece, type OwnedPiece } from "./looksApi";
import "./looks.css";

/** Where each kind of piece sits in the 1024 frame, so it shows large and centred on its own. */
const FRAME: Partial<Record<LookPiece["slot"], string>> = {
  HAT: "215 -50 500 500", HEAD: "212 148 600 600", EARS: "212 148 600 600", EYES: "262 248 500 500", NECK: "212 500 600 600",
};
const FULL = "0 0 1024 1024";
/** Pieces of the start (the draw) and the welcome need no screen of their own, beyond the Beta Hat's own step. */
const QUIET_SOURCES = new Set(["STARTER", "WELCOME"]);
const plainName = (name: string) => name.replace(/\s*\([^)]*\)$/, "");

/** Why you have it, in a few words. */
export function unlockedText(piece: Pick<OwnedPiece, "source" | "unlockedBy">): string {
  const by = piece.unlockedBy;
  const friends = (n: number) => (n === 1 ? "1 friend" : `${n} friends`);
  if (piece.source === "WELCOME") return "For the first ones.";
  if (by?.metric === "BEATS_UPLOADED") return by.target === 1 ? "For uploading your first beat." : `For uploading ${by.target} beats.`;
  if (by?.metric === "INVITES_MONTH") return `For inviting ${friends(by.target)} this month.`;
  if (by?.metric === "INVITES_JOINED") return `For inviting ${friends(by.target)}.`;
  if (by?.metric === "INVITES_PAID") return by.target === 1 ? "A friend you invited got a plan." : `${by.target} friends you invited got a plan.`;
  if (piece.source === "SEASON" || by?.metric === "SEASON") return "This month's piece.";
  if (piece.source === "GIFT") return "A gift from BeatGaler.";
  if (piece.source === "CODE") return "From your code.";
  return "New for your picture.";
}

export interface RevealGroup { key: string; title: string; note: string; pieces: OwnedPiece[] }

/** The screens to show for these pieces, oldest first: one per piece, or one per set given together for the same reason and place.
 *  `only` picks which pieces count (new ones over the Gallery; everything the account already has in «Create profile»). */
export function revealGroups(items: readonly OwnedPiece[], only: (item: OwnedPiece) => boolean): RevealGroup[] {
  const groups = new Map<string, RevealGroup>();
  const sorted = items.filter((item) => !QUIET_SOURCES.has(item.source) && only(item))
    .sort((a, b) => a.grantedAt.localeCompare(b.grantedAt) || a.id.localeCompare(b.id));
  for (const item of sorted) {
    const reason = item.unlockedBy ? `${item.unlockedBy.metric}:${item.unlockedBy.target}` : item.id;
    const key = `${item.source}:${reason}:${item.slot}:${plainName(item.name)}`;
    const group = groups.get(key);
    if (group) group.pieces.push(item);
    else groups.set(key, { key, title: plainName(item.name), note: unlockedText(item), pieces: [item] });
  }
  return [...groups.values()];
}

/** The piece alone, drawn from its file in its own frame; a piece that takes the head's colour takes the account's. */
function PieceAlone({ piece, layers }: { piece: LookPiece; layers: readonly LookLayer[] }) {
  const svg = piece.asset.kind === "SVG" ? piece.asset.src : null;
  const markup = usePiece(svg);
  if (!svg) return <ProfileLook layers={previewLayers([], { [piece.slot]: piece })} size={300} className="bgl-reveal-alone" />;
  return (
    <svg className="bgl-reveal-alone" viewBox={FRAME[piece.slot] ?? FULL} aria-hidden="true">
      {markup && <g color={headPaint(layers)} dangerouslySetInnerHTML={{ __html: scopeIds(markup, `alone-${piece.id}`) }} />}
    </svg>
  );
}

const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function PieceReveal({ group, layers, onPutOn, onDone, onSkip }: {
  group: RevealGroup;
  /** The account's picture now. */ layers: readonly LookLayer[];
  /** Wears the chosen piece → an error message, or null. Absent: it is already on (the Beta Hat of «Create profile»), «Put it on» only
   *  shows it on you. */ onPutOn?: (piece: OwnedPiece) => Promise<string | null>;
  /** After «Put it on» has shown the piece on you. */ onDone: () => void;
  /** «Not now»; without it there is only «Put it on». */ onSkip?: () => void;
}) {
  const [choice, setChoice] = useState(group.pieces[0]);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { setChoice(group.pieces[0]); setOn(false); setProblem(null); playLookSound("reveal"); }, [group]);
  const under = useMemo(() => previewLayers(layers, { [choice.slot]: null }), [layers, choice]);
  const withIt = useMemo(() => previewLayers(layers, { [choice.slot]: choice }), [layers, choice]);
  const putOn = async () => {
    setBusy(true); setProblem(null);
    const error = onPutOn ? await onPutOn(choice) : null;
    setBusy(false);
    if (error) { setProblem(error); return; }
    setOn(true);
    window.setTimeout(onDone, reducedMotion() ? 0 : 650);
  };
  return (
    <div className="bgl-flow-center bgl-reveal">
      <div className="bgl-reveal-stage" data-on={on ? "" : undefined}>
        <ProfileLook layers={on ? withIt : under} size={300} className="bgl-reveal-under" />
        <PieceAlone piece={choice} layers={layers} />
        <i className="bgl-sparkle" style={{ left: "18%", top: "14%" }} /><i className="bgl-sparkle" style={{ right: "16%", top: "30%" }} /><i className="bgl-sparkle" style={{ left: "26%", bottom: "20%" }} />
      </div>
      <b className="bgl-reveal-title">{group.title}</b>
      <small className="bgl-reveal-note">{group.note}</small>
      {group.pieces.length > 1 && <div className="bgl-reveal-choices" role="group" aria-label="Choose one">
        {group.pieces.map((item) => <button type="button" key={item.id} className="bgl-thumb" aria-pressed={item.id === choice.id} aria-label={item.name} title={item.name}
          disabled={on} onClick={() => setChoice(item)}><ProfileLook layers={previewLayers(under, { [item.slot]: item })} size={64} /></button>)}
      </div>}
      {problem && <p className="bgo-error" role="alert">{problem}</p>}
      <div className="bgl-reveal-actions">
        {onSkip && <Button size={48} disabled={busy || on} onClick={onSkip}>Not now</Button>}
        <Button variant="primary" size={48} disabled={busy || on} onClick={() => { void putOn(); }}>Put it on</Button>
      </div>
    </div>
  );
}
