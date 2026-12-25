// What every piece of the Publisher uses: a beat as it is shown, its labels, the round button, the menu and the layer over the panel.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PublisherBeat } from "../publishPlan";
import { FloatingMenu, Icon, type IconName } from "./PublisherV3Controls";

/** A beat as the Publisher shows it. */
export interface PublisherViewBeat extends PublisherBeat {
  /** The picture that stands for the beat in lists and in the calendar: its cover, or a generated one when it has none. */
  readonly cover: string;
  /** Whether the beat has a cover of its own, which is the only kind a video can be made from. */
  readonly hasCover: boolean;
}

/** The place of «Publish», the step where the list is ordered, among the four. */
export const SCHEDULE_STEP = 3;
export const dateLabel = (date: string) =>
  new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const timeLabel = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return (h % 12 || 12) + ":" + String(m).padStart(2, "0") + (h < 12 ? " AM" : " PM");
};
export const tempo = (beat: PublisherBeat) => beat.bpm ? beat.bpm + " BPM" : "";
export const facts = (beat: PublisherBeat) => [tempo(beat), beat.key].filter(Boolean).join(" · ");
/** «A», «A and B», or «A, B and 3 more». */
export const namesOf = (beats: readonly PublisherBeat[], list: readonly number[]) => list.length < 3
  ? list.map(i => beats[i].title).join(" and ")
  : beats[list[0]].title + ", " + beats[list[1]].title + " and " + (list.length - 2) + " more";

export function Round({ label, icon, onClick, disabled, compact }: {
  label: string; icon: IconName; onClick: () => void; disabled?: boolean; compact?: boolean
}) {
  return <button className={"pv3-round" + (compact ? " is-compact" : "")} type="button" aria-label={label} title={label}
    onClick={onClick} disabled={disabled}>
    <Icon name={icon} size={compact ? 16 : 20} />
  </button>;
}
export function Menu({ value, options, onChange, label, actions }: {
  value: string; options: readonly string[]; onChange: (v: string) => void; label: string;
  actions?: { label: string; run: () => void }[]
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="pv3-menu">
    <button ref={trigger} type="button" className="pv3-menu-trigger" aria-label={label} aria-expanded={open}
      onClick={() => setOpen(v => !v)}>
      <span>{value}</span>
      <Icon name="down" size={16} />
    </button>
    {open && trigger.current
      && <FloatingMenu anchor={trigger.current} close={() => setOpen(false)} label={label}>
        {options.map(o => <button type="button" key={o} aria-pressed={o === value}
          onClick={() => {
            onChange(o);
            setOpen(false);
            trigger.current?.focus();
          }}>
          {o}
          {o === value && <Icon name="check" size={16} />}
        </button>)}
        {actions && actions.length > 0
          && <>
            <hr />
            {actions.map(a => <button type="button" key={a.label} className="is-action" onClick={() => { setOpen(false); a.run(); }}>
              {a.label}
            </button>)}
          </>}
      </FloatingMenu>}
  </div>;
}
export function Layer({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => { if (el?.open) el.close(); };
  }, []);
  return <dialog ref={ref} className="pv3-layer" onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="pv3-layer-inner"><header><h2>{title}</h2><Round label="Close" icon="close" onClick={close} /></header>{children}</div>
  </dialog>;
}
