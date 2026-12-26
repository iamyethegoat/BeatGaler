// Ola 8: «Create profile» (owner, 19-dic, DISENO-OLA8 §§16-22). A large solid window. Everything is kept as it happens: leaving halfway (its X,
// or the browser closed) brings you back to the same step with the same picture.
//  1. A wall of BeatGaler pictures sliding slowly, and «Create profile».
//  2. The wheel: backgrounds and silhouettes pass under the marker and slow down for a good while; at the very end it is not predictable
//     (it passes one and comes back, or stops short and creeps on). A soft click for each picture, and one when it stops.
//  3. Your picture alone, with confetti in the 48 colours (chimes and fireworks, quiet).
//  4. The Beta Hat alone and large, «Put it on» («Mirror In», quiet). Then, the same way, each piece the account already had before
//     (owner, 19-dic: not a fixed order; e.g. the headphones of its first beat), with «Put it on» or «Not now» (PieceReveal).
//  5. Your Line (the 80-letter line of «My profile»); your @ is the one the account already has.
//  6. The editor, with «Go to profile».
// The real picture is drawn by the server (POST /me/start) while the wheel turns; the wheel only ends on it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Button, Close, Field } from "../../design-system/components";
import { ProfileLook } from "./ProfileLook";
import { LookEditor } from "./LookEditor";
import { playLookSound, prepareLookSounds } from "./lookSounds";
import { PieceReveal, revealGroups, unlockedText, type RevealGroup } from "./PieceReveal";
import { isLooksError, type LookLayer, type LooksApi, type LooksMe, type LooksPalette, type OwnedPiece } from "./looksApi";
import "../../design-system/tokens.css";
import "../../design-system/system.css";
import "../../components/objects.css";
import "./looks.css";

export type FlowStep = "wall" | "roll" | "reveal" | "pieces" | "line" | "editor";
const LINE_MAX = 80;
const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Seeded random, so a wall or a wheel is the same while it is on screen. */
function random(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 100000) / 100000; };
}
const colorLayers = (background: string, silhouette: string): LookLayer[] => [
  { slot: "BACKGROUND", itemId: "bg", asset: { kind: "COLOR", color: background } },
  { slot: "SILHOUETTE", itemId: "sil", asset: { kind: "COLOR", color: silhouette } },
];

/** Example pictures for the wall: random tones, a piece now and then. Never a real account. */
export function wallPictures(palette: LooksPalette, count: number, seed: number): LookLayer[][] {
  const next = random(seed);
  const tones = palette.tones.length ? palette.tones : [{ tone: "x", background: "#FF6666", silhouette: "#003366" }];
  const pieces = palette.pieces.filter((piece) => piece.asset.kind === "SVG");
  return Array.from({ length: count }, () => {
    const bg = tones[Math.floor(next() * tones.length)];
    let sil = tones[Math.floor(next() * tones.length)];
    if (sil.tone === bg.tone) sil = tones[(tones.indexOf(sil) + 7) % tones.length];
    const layers = colorLayers(bg.background, sil.silhouette);
    if (pieces.length && next() < 0.45) {
      const piece = pieces[Math.floor(next() * pieces.length)];
      layers.push({ slot: piece.slot, itemId: piece.id, asset: piece.asset });
    }
    return layers;
  });
}

function Wall({ palette }: { palette: LooksPalette }) {
  const rows = useMemo(() => Array.from({ length: 7 }, (_, row) => wallPictures(palette, 16, 977 + row * 131)), [palette]);
  return (
    <div className="bgl-wall" aria-hidden="true">
      {rows.map((pictures, row) => (
        <div className="bgl-wall-row" key={row} data-dir={row % 2 ? "right" : "left"} style={{ "--speed": `${70 + row * 7}s` } as CSSProperties}>
          {[...pictures, ...pictures].map((layers, index) => <ProfileLook key={index} layers={layers} size={100} />)}
        </div>
      ))}
    </div>
  );
}

// ---------- the wheel ----------
const CELL = 232;
const SPIN_MS = 4700;
const PAUSE_MS = 380;
const SETTLE_MS = 900;
/** Where the wheel ends before it settles: past the result (shows the next one, sometimes) or short of it. */
export function rollPlan(seed: number): { lead: number; miss: number } {
  const next = random(seed);
  const lead = 26 + Math.floor(next() * 6);
  const miss = next() < 0.5 ? 0.3 + next() * 0.42 : -(0.32 + next() * 0.12);
  return { lead, miss };
}
/** Cell position (in cells) at time t, ms. */
export function rollPosition(t: number, { lead, miss }: { lead: number; miss: number }): number {
  if (t <= SPIN_MS) return (lead + miss) * (1 - (1 - t / SPIN_MS) ** 4);
  if (t <= SPIN_MS + PAUSE_MS) return lead + miss;
  const u = Math.min(1, (t - SPIN_MS - PAUSE_MS) / SETTLE_MS);
  const ease = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
  return lead + miss * (1 - ease);
}
export const ROLL_TOTAL_MS = SPIN_MS + PAUSE_MS + SETTLE_MS;

function Wheel({ palette, result, onDone }: { palette: LooksPalette; result: LookLayer[] | null; onDone: () => void }) {
  const plan = useMemo(() => rollPlan(Date.now()), []);
  const cells = useMemo(() => {
    const pictures = wallPictures({ ...palette, pieces: [] }, plan.lead + 4, plan.lead * 7919 + 13);
    return pictures;
  }, [palette, plan]);
  const strip = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const [finalLayers, setFinalLayers] = useState<LookLayer[] | null>(null);
  // The result goes in its cell as soon as the server answers (always long before the wheel gets there); the hat comes later.
  useEffect(() => { if (result) setFinalLayers(result.filter((layer) => layer.slot === "BACKGROUND" || layer.slot === "SILHOUETTE")); }, [result]);
  const finished = useRef(false);
  const started = useRef<number | null>(null);
  useEffect(() => {
    if (!result) return;
    if (reducedMotion()) { if (strip.current) strip.current.style.transform = `translateX(${-plan.lead * CELL}px)`; const timer = window.setTimeout(() => done.current(), 600); return () => window.clearTimeout(timer); }
    let frame = 0; let last = -1;
    const tick = (now: number) => {
      if (started.current === null) started.current = now;
      const t = now - started.current;
      const pos = rollPosition(t, plan);
      if (strip.current) strip.current.style.transform = `translateX(${-pos * CELL}px)`;
      const under = Math.round(pos);
      if (under !== last) { if (last >= 0) playLookSound("click"); last = under; }
      if (t >= ROLL_TOTAL_MS) {
        if (!finished.current) { finished.current = true; playLookSound("click"); window.setTimeout(() => done.current(), 450); }
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [result, plan]);
  return (
    <div className="bgl-wheel" aria-label="Choosing your picture" role="img">
      <i className="bgl-wheel-mark" aria-hidden="true" />
      <div className="bgl-wheel-strip" ref={strip}>
        {cells.map((layers, index) => (
          <div className="bgl-wheel-cell" key={index}><ProfileLook layers={index === plan.lead && finalLayers ? finalLayers : layers} size={200} /></div>
        ))}
      </div>
    </div>
  );
}

// ---------- confetti: flat paper in the 48 colours, up and then down ----------
function Confetti({ colors, seed }: { colors: readonly string[]; seed: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx || reducedMotion()) return;
    const next = random(seed);
    const { width, height } = el.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    el.width = width * ratio; el.height = height * ratio; ctx.scale(ratio, ratio);
    const bits = Array.from({ length: 190 }, () => ({
      x: width / 2 + (next() - 0.5) * 260, y: height * 0.62, vx: (next() - 0.5) * 9, vy: -(9 + next() * 9),
      w: 6 + next() * 7, h: 9 + next() * 9, turn: next() * Math.PI, spin: (next() - 0.5) * 0.3, sway: next() * Math.PI * 2,
      color: colors.length ? colors[Math.floor(next() * colors.length)] : "#fff",
    }));
    let frame = 0; let previous = performance.now(); const start = previous;
    const draw = (now: number) => {
      const dt = Math.min(2.5, (now - previous) / 16.7); previous = now;
      ctx.clearRect(0, 0, width, height);
      for (const b of bits) {
        b.vy += 0.32 * dt; b.vx *= 0.99; b.x += (b.vx + Math.sin(b.sway + now / 260) * 0.8) * dt; b.y += Math.min(b.vy, 4.2) * dt; b.turn += b.spin * dt;
        ctx.save(); ctx.translate(b.x, b.y); ctx.rotate(b.turn); ctx.scale(1, Math.cos(now / 180 + b.sway));
        ctx.fillStyle = b.color; ctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h); ctx.restore();
      }
      if (now - start < 4200) frame = requestAnimationFrame(draw); else ctx.clearRect(0, 0, width, height);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [colors, seed]);
  return <canvas ref={canvas} className="bgl-confetti" aria-hidden="true" />;
}

export function CreateProfileFlow({ api, me, initialStep, handle, line, palette, saveLine, onLooks, onFinished, onClose }: {
  api: LooksApi; me: LooksMe | null; initialStep: FlowStep; handle: string | null; line: string | null; palette: LooksPalette;
  /** Writes the Line (and makes the public profile with the account's @ the first time). → the @, or an error message. */
  saveLine: (line: string) => Promise<{ handle: string } | { error: string }>;
  onLooks: (me: LooksMe) => void; onFinished: () => void; onClose: () => void;
}) {
  const [step, setStep] = useState<FlowStep>(initialStep);
  const [result, setResult] = useState<LookLayer[] | null>(me?.created ? me.layers : null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState(line ?? "");
  const [busy, setBusy] = useState(false);
  const [shownHandle, setShownHandle] = useState(handle);
  const [pieceAt, setPieceAt] = useState(0);
  const colors = useMemo(() => palette.tones.flatMap((tone) => [tone.background]), [palette]);
  // What the account has besides its draw, in the order it got it: the welcome pieces first (already on), then the rest (owner, 19-dic).
  // Read once, as soon as the picture exists, so wearing a piece does not reshuffle the steps.
  const [pieces, setPieces] = useState<{ group: RevealGroup; worn: boolean }[]>([]);
  const piecesRead = useRef(false);
  useEffect(() => {
    if (piecesRead.current || !me?.created) return;
    piecesRead.current = true;
    const welcome = me.items.filter((item) => item.source === "WELCOME").map((item) => ({ group: { key: item.id, title: item.name, note: unlockedText(item), pieces: [item] }, worn: true }));
    setPieces([...welcome, ...revealGroups(me.items, () => true).map((group) => ({ group, worn: false }))]);
  }, [me]);
  const withoutWelcome = useMemo(() => (result ?? []).filter((layer) => !pieces.some((p) => p.worn && p.group.pieces.some((item) => item.id === layer.itemId))), [result, pieces]);

  const begin = useCallback(() => {
    prepareLookSounds();
    setProblem(null);
    setStep("roll");
    api.start().then((next) => { onLooks(next); setResult(next.layers); }, () => { setStep("wall"); setProblem("Couldn't create your picture. Try again."); });
  }, [api, onLooks]);
  const rolled = useCallback(() => { setStep("reveal"); playLookSound("chimes"); playLookSound("fireworks"); }, []);
  useEffect(() => {
    if (step !== "reveal") return;
    const timer = window.setTimeout(() => setStep(pieces.length ? "pieces" : "line"), reducedMotion() ? 1200 : 3000);
    return () => window.clearTimeout(timer);
  }, [step, pieces.length]);
  const nextPiece = () => { if (pieceAt + 1 < pieces.length) setPieceAt(pieceAt + 1); else setStep("line"); };
  const wear = async (item: OwnedPiece): Promise<string | null> => {
    if (!me) return "Couldn't put it on. Try again.";
    try {
      const next = await api.equip(me.version, { [item.slot]: item.id });
      onLooks({ ...me, ...next });
      setResult(next.layers);
      return null;
    } catch (error) {
      if (isLooksError(error, "INPUT_INVALID")) return "Up to 2 accessories at a time.";
      if (isLooksError(error, "LOOK_VERSION_CONFLICT")) { void api.me().then(onLooks, () => undefined); return "Your picture changed somewhere else. Try again."; }
      return "Couldn't put it on. Try again.";
    }
  };
  const submitLine = async () => {
    setBusy(true); setProblem(null);
    try {
      const saved = await saveLine(text.trim());
      if ("error" in saved) { setProblem(saved.error); return; }
      setShownHandle(saved.handle);
      setStep("editor");
    } finally { setBusy(false); }
  };

  const look = result ?? [];
  return createPortal(
    <div className="bg-root bg-design bgl-flow-layer">
      <div className="bgl-flow" role="dialog" aria-modal="true" aria-label="Create profile" data-step={step}>
        {step !== "roll" && step !== "reveal" && <Close className="bgl-flow-close" onClick={onClose} />}
        {step === "wall" && <>
          <Wall palette={palette} />
          <div className="bgl-flow-center">
            <Button variant="primary" size={48} className="bgl-flow-go" onClick={begin}>Create profile</Button>
            {problem && <p className="bgo-error" role="alert">{problem}</p>}
          </div>
        </>}
        {step === "roll" && <div className="bgl-flow-center"><Wheel palette={palette} result={result} onDone={rolled} /></div>}
        {step === "reveal" && <div className="bgl-flow-center">
          <Confetti colors={colors} seed={look.length * 31 + 7} />
          <ProfileLook layers={withoutWelcome} size={380} label="Your picture" className="bgl-pop" />
        </div>}
        {step === "pieces" && pieces[pieceAt] && <PieceReveal group={pieces[pieceAt].group} layers={look}
          onPutOn={pieces[pieceAt].worn ? undefined : wear} onDone={nextPiece} onSkip={pieces[pieceAt].worn ? undefined : nextPiece} />}
        {step === "line" && <div className="bgl-flow-center bgl-line-step">
          <ProfileLook layers={look} size={240} label="Your picture" />
          {shownHandle && <b className="bgl-editor-name">@{shownHandle}</b>}
          <div className="bgl-line-field">
            <span className="bgo-label">Line</span>
            <Field label="Line" value={text} onChange={setText} placeholder="What you do, where" maxLength={LINE_MAX} style={{ width: "100%" }}
              onKeyDown={(event) => { if (event.key === "Enter" && !busy) void submitLine(); }} />
          </div>
          {problem && <p className="bgo-error" role="alert">{problem}</p>}
          <Button variant="primary" size={48} disabled={busy} onClick={() => { void submitLine(); }}>Continue</Button>
        </div>}
        {step === "editor" && me && <div className="bgl-flow-editor">
          <LookEditor api={api} me={me} handle={shownHandle} line={text.trim() || null} onStale={() => { void api.me().then(onLooks, () => undefined); }}
            onSaved={(next) => onLooks({ ...me, ...next })} onFinished={onFinished} />
        </div>}
      </div>
    </div>,
    document.body,
  );
}
