// Ola 8: the picture editor (DISENO-OLA8 §14, approved «A»): the picture large on the left, as the cover in Edit (Ola 6); on the
// right one tab per layer, only the layers the account has pieces for; the row «Yours» slides sideways with a soft edge; «Unlock»
// shows, with a lock, what a goal gives and how far along it is. Touching a piece changes the picture at once.
// Two places use it: «My profile» (its pieces, kept by that window's one Save) and the last step of «Create profile» (LookEditor,
// with «Go to profile»).
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import { Button, Icon } from "../../design-system/components";
import { ProfileLook } from "./ProfileLook";
import { isLooksError, previewLayers, REQUIRED, TAB_OF, type InviteState, type LookLayer, type LookPiece, type LooksApi, type LooksMe, type LookSlot, type LookTab, type LockedGoal, type OwnedPiece } from "./looksApi";
import { SlideRow } from "./SlideRow";

const TABS: readonly { value: LookTab; label: string }[] = [
  { value: "BACKGROUND", label: "Background" }, { value: "SILHOUETTE", label: "Silhouette" }, { value: "HEAD", label: "Head" },
  { value: "HAT", label: "Hat" }, { value: "ACCESSORY", label: "Accessories" }, { value: "EXTRA", label: "Extras" },
];
const ACCESSORY_SLOTS: readonly LookSlot[] = ["NECK", "EYES", "EARS"];
const ACCESSORY_MAX = 2;
const NEUTRAL = "#2C2C30";
const WHITE = "#F3F3F3";
const INK = "#16161A";

/** A piece alone over a plain silhouette (owner, 19-dic): nothing else the account wears. Light pieces sit on a dark silhouette. */
export function pieceLayers(piece: LookPiece): LookLayer[] {
  const light = /-light$/.test(piece.id);
  const bg: LookLayer = { slot: "BACKGROUND", itemId: "neutral", asset: { kind: "COLOR", color: NEUTRAL } };
  const sil: LookLayer = { slot: "SILHOUETTE", itemId: "plain", asset: { kind: "COLOR", color: light ? INK : WHITE } };
  if (piece.slot === "BACKGROUND") return [{ slot: "BACKGROUND", itemId: piece.id, asset: piece.asset }, sil];
  if (piece.slot === "SILHOUETTE") return [bg, { slot: "SILHOUETTE", itemId: piece.id, asset: piece.asset }];
  return previewLayers([bg, sil], { [piece.slot]: piece });
}

/** What a goal asks, in a few words. */
export function goalText(goal: Pick<LockedGoal, "metric" | "target">): string {
  if (goal.metric === "BEATS_UPLOADED") return goal.target === 1 ? "Upload your first beat" : `Upload ${goal.target} beats`;
  if (goal.metric === "INVITES_MONTH" || goal.metric === "INVITES_JOINED") return goal.target === 1 ? "Invite 1 friend this month" : `Invite ${goal.target} friends this month`;
  if (goal.metric === "INVITES_PAID") return goal.target === 1 ? "A friend you invite gets a plan" : `${goal.target} friends you invite get a plan`;
  return "Keep using BeatGaler";
}
function Thumb({ piece, on, isNew, onPick }: { piece: LookPiece | null; on: boolean; isNew?: boolean; onPick: () => void }) {
  return (
    <button type="button" className="bgl-thumb" aria-pressed={on} aria-label={piece ? piece.name : "None"} title={piece ? piece.name : "None"} onClick={onPick}>
      {piece ? <ProfileLook layers={pieceLayers(piece)} size={88} /> : <span className="bgl-thumb-none"><Icon name="x" /></span>}
      {isNew && <i className="bgl-new" aria-label="New" />}
    </button>
  );
}

/** A locked goal as a card («Create profile»), or as a short row (`row`: «My profile»). */
export function Goal({ goal, row }: { goal: LockedGoal; row?: boolean }) {
  const piece = goal.items[0];
  const progress = Math.min(goal.progress, goal.target);
  return (
    <div className={row ? "bgl-goal bgl-goal-row" : "bgl-goal"}>
      <span className="bgl-goal-face">{piece && <ProfileLook layers={pieceLayers(piece)} size={48} />}<i><Icon name="lock" /></i></span>
      <b>{[...new Set(goal.items.map((item) => item.name.replace(/\s*\([^)]*\)$/, "")))].join(" · ")}</b>
      <small>{goalText(goal)}</small>
      <span className="bgl-goal-bar" style={{ "--p": progress / goal.target } as CSSProperties}><i /></span>
      <em>{progress}/{goal.target}</em>
    </div>
  );
}

/** The pieces being tried on before they are kept: what the picture would be, and the one save of what changed. */
export function useLookDraft({ api, me, onSaved, onStale }: {
  api: LooksApi; me: LooksMe; onSaved: (next: Pick<LooksMe, "version" | "layers" | "equipped">) => void; onStale: () => void;
}) {
  const [draft, setDraft] = useState<Partial<Record<LookSlot, LookPiece | null>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const wearing = useCallback((slot: LookSlot): string | null => (slot in draft ? draft[slot]?.id ?? null : me.equipped[slot] ?? null), [draft, me.equipped]);
  const layers = useMemo(() => previewLayers(me.layers, draft), [me.layers, draft]);
  const changed = Object.entries(draft).some(([slot, piece]) => (piece?.id ?? null) !== (me.equipped[slot as LookSlot] ?? null));
  // The dot of new pieces goes out once the editor has been seen.
  useEffect(() => { if (me.newCount > 0) void api.seen().catch(() => undefined); }, [api, me.newCount]);

  const pick = (slot: LookSlot, piece: LookPiece | null) => {
    setProblem(null);
    if (piece && ACCESSORY_SLOTS.includes(slot) && !wearing(slot)) {
      const worn = ACCESSORY_SLOTS.filter((s) => wearing(s)).length;
      if (worn >= ACCESSORY_MAX) { setProblem(`Up to ${ACCESSORY_MAX} accessories at a time.`); return; }
    }
    setDraft((now) => ({ ...now, [slot]: piece }));
  };
  /** Keeps what changed; false when it could not (the problem says why). */
  const save = async (): Promise<boolean> => {
    if (!changed) return true;
    const changes = Object.fromEntries(Object.entries(draft).map(([slot, piece]) => [slot, piece?.id ?? null]));
    setProblem(null);
    try {
      const next = await api.equip(me.version, changes);
      setDraft({});
      onSaved(next);
      return true;
    } catch (error) {
      if (isLooksError(error, "LOOK_VERSION_CONFLICT")) { onStale(); setProblem("Your picture changed somewhere else. Try again."); }
      else setProblem("Couldn't save. Try again.");
      return false;
    }
  };
  return { layers, changed, problem, clearProblem: () => setProblem(null), wearing, pick, save };
}
export type LookDraft = ReturnType<typeof useLookDraft>;

/** The layer tabs, «Yours» and «Unlock» (`goals`: the locked goals to show there, all of them by default; `rows`: as short rows). */
export function LookPieces({ me, draft, goals = me.locked, rows }: { me: LooksMe; draft: LookDraft; goals?: readonly LockedGoal[]; rows?: boolean }) {
  const owned = me.items;
  const tabs = useMemo(() => TABS.filter((tab) => owned.some((item) => TAB_OF[item.slot] === tab.value)), [owned]);
  const [tab, setTab] = useState<LookTab>(tabs[0]?.value ?? "BACKGROUND");
  const { wearing, pick } = draft;
  const inTab = owned.filter((item) => TAB_OF[item.slot] === tab);
  const single = tab !== "ACCESSORY" && tab !== "EXTRA";
  const optional = single && !REQUIRED.includes(tab as LookSlot);
  return (<>
    {tabs.length > 1 && <SlideRow label="Layers" rowKey="tabs" className="bgl-tabs">
      {tabs.map((option) => <button type="button" key={option.value} className="bgl-tab" aria-pressed={option.value === tab}
        onClick={() => { setTab(option.value); draft.clearProblem(); }}>{option.label}</button>)}
    </SlideRow>}
    <span className="bgo-label bgl-label">Yours</span>
    <SlideRow label="Yours" rowKey={tab}>
      {optional && <Thumb piece={null} on={!wearing(tab as LookSlot)} onPick={() => pick(tab as LookSlot, null)} />}
      {inTab.map((item: OwnedPiece) => {
        const on = wearing(item.slot) === item.id;
        return <Thumb key={item.id} piece={item} on={on} isNew={item.isNew}
          onPick={() => (single ? pick(item.slot, item) : pick(item.slot, on ? null : item))} />;
      })}
    </SlideRow>
    {goals.length > 0 && <>
      <span className="bgo-label bgl-label">Unlock</span>
      <SlideRow label="Unlock" rowKey="unlock">{goals.map((goal) => <Goal key={goal.milestoneId} goal={goal} row={rows} />)}</SlideRow>
    </>}
  </>);
}

/** The last step of «Create profile»: the picture, its pieces and «Go to profile», which keeps them and finishes. */
export function LookEditor({ api, me, handle, line, onSaved, onFinished, onStale }: {
  api: LooksApi; me: LooksMe; handle: string | null; line?: string | null;
  onSaved: (next: Pick<LooksMe, "version" | "layers" | "equipped">) => void; onFinished: () => void; onStale: () => void;
}) {
  const draft = useLookDraft({ api, me, onSaved, onStale });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const done = async () => {
    setBusy(true); setProblem(null);
    try {
      if (!(await draft.save())) return;
      try { await api.finish(); onFinished(); } catch { setProblem("Couldn't finish. Try again."); }
    } finally { setBusy(false); }
  };
  const shown = draft.problem ?? problem;
  return (
    <div className="bgl-editor">
      <div className="bgl-editor-left">
        <ProfileLook layers={draft.layers} size={380} label="Your picture" className="bgl-editor-look" />
        {handle && <b className="bgl-editor-name">@{handle}</b>}
        {line && <small className="bgl-editor-line">{line}</small>}
      </div>
      <div className="bgl-editor-right">
        <LookPieces me={me} draft={draft} />
        {shown && <p className="bgo-error" role="alert">{shown}</p>}
        <div className="bgo-foot"><Button variant="primary" size={48} disabled={busy} onClick={() => { void done(); }}>Go to profile</Button></div>
      </div>
    </div>
  );
}
