// Ola 8: the picture editor (DISENO-OLA8 §14, approved «A»): the picture large on the left, as the cover in Edit (Ola 6); on the
// right one tab per layer, only the layers the account has pieces for; the row «Yours» slides sideways with a soft edge; «Unlock»
// shows, with a lock, what a goal gives and how far along it is; and the invite link. Touching a piece changes the picture at once.
// It is the last step of «Create profile» too, with «Go to profile» in place of Save (no X: everything is already kept).
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Button, Icon } from "../../design-system/components";
import { ProfileLook } from "./ProfileLook";
import { isLooksError, previewLayers, REQUIRED, TAB_OF, type InviteState, type LookLayer, type LookPiece, type LooksApi, type LooksMe, type LookSlot, type LookTab, type LockedGoal, type OwnedPiece } from "./looksApi";
import { inviteAddress } from "./inviteLink";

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
/** When an invite counts (owner, 19-dic): the friend verifies their email and uploads 5 beats. */
export function inviteRule(invite: Pick<InviteState, "qualify">): string {
  const beats = invite.qualify?.beats ?? 5;
  return `A friend counts once they verify their email and upload ${beats} ${beats === 1 ? "beat" : "beats"}.`;
}
const resetDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A row that slides sideways (finger, wheel, drag), its edges fading where there is more — the uploader's row (publisher-v3 .pv3-flow-row). */
export function SlideRow({ label, children, rowKey, className }: { label: string; children: ReactNode; rowKey?: string; className?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });
  const measure = () => {
    const el = host.current;
    if (!el) return;
    const left = el.scrollLeft > 1, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setFade((now) => (now.left === left && now.right === right ? now : { left, right }));
  };
  useEffect(() => {
    measure();
    const el = host.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rowKey]);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  return (
    <div ref={host} className={className ? `bgl-row ${className}` : "bgl-row"} role="group" aria-label={label} data-fade-left={fade.left || undefined} data-fade-right={fade.right || undefined} key={rowKey}
      onScroll={measure}
      onWheel={(event) => { const el = host.current; if (el && Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) el.scrollLeft += event.deltaY; }}
      onPointerDown={(event) => { if (event.pointerType === "mouse" && host.current) drag.current = { x: event.clientX, left: host.current.scrollLeft, moved: false }; }}
      onPointerMove={(event) => {
        const d = drag.current; const el = host.current;
        if (!d || !el || !(event.buttons & 1)) return;
        if (Math.abs(event.clientX - d.x) > 4) d.moved = true;
        el.scrollLeft = d.left - (event.clientX - d.x);
      }}
      onPointerUp={() => { window.setTimeout(() => { drag.current = null; }, 0); }}
      onClickCapture={(event) => { if (drag.current?.moved) { event.stopPropagation(); event.preventDefault(); } }}>
      {children}
    </div>
  );
}

function Thumb({ piece, on, isNew, onPick }: { piece: LookPiece | null; on: boolean; isNew?: boolean; onPick: () => void }) {
  return (
    <button type="button" className="bgl-thumb" aria-pressed={on} aria-label={piece ? piece.name : "None"} title={piece ? piece.name : "None"} onClick={onPick}>
      {piece ? <ProfileLook layers={pieceLayers(piece)} size={88} /> : <span className="bgl-thumb-none"><Icon name="x" /></span>}
      {isNew && <i className="bgl-new" aria-label="New" />}
    </button>
  );
}

function Goal({ goal }: { goal: LockedGoal }) {
  const piece = goal.items[0];
  const progress = Math.min(goal.progress, goal.target);
  return (
    <div className="bgl-goal">
      <span className="bgl-goal-face">{piece && <ProfileLook layers={pieceLayers(piece)} size={48} />}<i><Icon name="lock" /></i></span>
      <b>{[...new Set(goal.items.map((item) => item.name.replace(/\s*\([^)]*\)$/, "")))].join(" · ")}</b>
      <small>{goalText(goal)}</small>
      <span className="bgl-goal-bar" style={{ "--p": progress / goal.target } as CSSProperties}><i /></span>
      <em>{progress}/{goal.target}</em>
    </div>
  );
}

export function InviteRow({ me, onCopied }: { me: LooksMe; onCopied?: () => void }) {
  const [copied, setCopied] = useState(false);
  const invite = me.invite;
  useEffect(() => { if (!copied) return; const timer = window.setTimeout(() => setCopied(false), 1800); return () => window.clearTimeout(timer); }, [copied]);
  if (!invite?.handle) return null;
  const address = inviteAddress(invite.handle);
  const copy = () => {
    void navigator.clipboard?.writeText(`https://${address}`).then(() => { setCopied(true); onCopied?.(); }, () => setCopied(false));
  };
  return (
    <div className="bgl-invite">
      <span className="bgl-invite-icon"><Icon name="gift" /></span>
      <div><b>Invite friends</b><small>{address}</small>
        <small>{[`${invite.joinedThisMonth} this month`, invite.pending ? `${invite.pending} on the way` : null, `starts again ${resetDay(invite.resetsAt)}`].filter(Boolean).join(" · ")}</small>
        <small className="bgl-invite-rule">{inviteRule(invite)}</small></div>
      <Button size={36} onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
    </div>
  );
}

export function LookEditor({ api, me, handle, line, finish, onSaved, onFinished, onStale, onCopied }: {
  api: LooksApi; me: LooksMe; handle: string | null; line?: string | null;
  /** The last step of «Create profile»: «Go to profile» instead of Save. */ finish?: boolean;
  onSaved: (next: Pick<LooksMe, "version" | "layers" | "equipped">) => void; onFinished?: () => void; onStale: () => void; onCopied?: () => void;
}) {
  const owned = me.items;
  const tabs = useMemo(() => TABS.filter((tab) => owned.some((item) => TAB_OF[item.slot] === tab.value)), [owned]);
  const [tab, setTab] = useState<LookTab>(tabs[0]?.value ?? "BACKGROUND");
  const [draft, setDraft] = useState<Partial<Record<LookSlot, LookPiece | null>>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const byId = useMemo(() => new Map(owned.map((item) => [item.id, item])), [owned]);
  const wearing = (slot: LookSlot): string | null => (slot in draft ? draft[slot]?.id ?? null : me.equipped[slot] ?? null);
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
  const inTab = owned.filter((item) => TAB_OF[item.slot] === tab);
  const single = tab !== "ACCESSORY" && tab !== "EXTRA";
  const optional = single && !REQUIRED.includes(tab as LookSlot);

  const save = async (): Promise<boolean> => {
    if (!changed) return true;
    const changes = Object.fromEntries(Object.entries(draft).map(([slot, piece]) => [slot, piece?.id ?? null]));
    setBusy(true); setProblem(null);
    try {
      const next = await api.equip(me.version, changes);
      setDraft({});
      onSaved(next);
      return true;
    } catch (error) {
      if (isLooksError(error, "LOOK_VERSION_CONFLICT")) { onStale(); setProblem("Your picture changed somewhere else. Try again."); }
      else setProblem("Couldn't save. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const done = async () => {
    if (!(await save())) return;
    setBusy(true);
    try { await api.finish(); onFinished?.(); }
    catch { setProblem("Couldn't finish. Try again."); }
    finally { setBusy(false); }
  };

  return (
    <div className="bgl-editor" data-finish={finish ? "" : undefined}>
      <div className="bgl-editor-left">
        <ProfileLook layers={layers} size={380} label="Your picture" className="bgl-editor-look" />
        {handle && <b className="bgl-editor-name">@{handle}</b>}
        {line && <small className="bgl-editor-line">{line}</small>}
      </div>
      <div className="bgl-editor-right">
        {tabs.length > 1 && <SlideRow label="Layers" rowKey="tabs" className="bgl-tabs">
          {tabs.map((option) => <button type="button" key={option.value} className="bgl-tab" aria-pressed={option.value === tab}
            onClick={() => { setTab(option.value); setProblem(null); }}>{option.label}</button>)}
        </SlideRow>}
        <span className="bgo-label bgl-label">Yours</span>
        <SlideRow label="Yours" rowKey={tab}>
          {optional && <Thumb piece={null} on={!wearing(tab as LookSlot)} onPick={() => pick(tab as LookSlot, null)} />}
          {inTab.map((item: OwnedPiece) => {
            const on = wearing(item.slot) === item.id;
            return <Thumb key={item.id} piece={byId.get(item.id) ?? item} on={on} isNew={item.isNew}
              onPick={() => (single ? pick(item.slot, item) : pick(item.slot, on ? null : item))} />;
          })}
        </SlideRow>
        {me.locked.length > 0 && <>
          <span className="bgo-label bgl-label">Unlock</span>
          <SlideRow label="Unlock" rowKey="unlock">{me.locked.map((goal) => <Goal key={goal.milestoneId} goal={goal} />)}</SlideRow>
        </>}
        <InviteRow me={me} onCopied={onCopied} />
        {problem && <p className="bgo-error" role="alert">{problem}</p>}
        <div className="bgo-foot">
          {finish
            ? <Button variant="primary" size={48} disabled={busy} onClick={() => { void done(); }}>Go to profile</Button>
            : <Button variant="primary" size={48} disabled={busy || !changed} onClick={() => { void save(); }}>Save</Button>}
        </div>
      </div>
    </div>
  );
}
