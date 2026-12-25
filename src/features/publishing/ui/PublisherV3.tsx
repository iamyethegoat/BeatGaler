import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import "./publisher-v3.css";
import { TokenEditor, DateParts, TimeParts, WheelPart, TagEditor, FloatingMenu, Icon } from "./PublisherV3Controls";
import type { IconName } from "./PublisherV3Controls";
import {
  chronological, dayAfter, followsInterval, initialJobs, jobProblem, localDay, publishTiming, spreadEvery, videoDetails, zoneLabel
} from "../publishPlan";
import type { BeatJob, BeatMetadata, PublisherBeat } from "../publishPlan";
import type { PublishItem, PublishQueueSnapshot } from "../publishQueue";

/** A beat as the Publisher shows it. */
export interface PublisherViewBeat extends PublisherBeat {
  /** The picture that stands for the beat in lists and in the calendar: its cover, or a generated one when it has none. */
  readonly cover: string;
  /** Whether the beat has a cover of its own, which is the only kind a video can be made from. */
  readonly hasCover: boolean;
}
type Job = BeatJob;
type Overlay = "selection" | "preview" | "description" | "calendar" | "save" | "rename" | "run" | null;
const steps = ["Beats", "Visual", "Metadata", "Publish"];
const intervalOptions = Array.from({ length: 365 }, (_, i) => String(i + 1));
const dateLabel = (date: string) => new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const timeLabel = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return (h % 12 || 12) + ":" + String(m).padStart(2, "0") + (h < 12 ? " AM" : " PM");
};
const tempo = (beat: PublisherBeat) => beat.bpm ? beat.bpm + " BPM" : "";
const facts = (beat: PublisherBeat) => [tempo(beat), beat.key].filter(Boolean).join(" · ");
type Drag = { id: number; from: number; to: number };
function Round({ label, icon, onClick, disabled, compact }: {
  label: string; icon: IconName; onClick: () => void; disabled?: boolean; compact?: boolean
}) {
  return <button className={"pv3-round" + (compact ? " is-compact" : "")} type="button" aria-label={label} title={label}
    onClick={onClick} disabled={disabled}>
    <Icon name={icon} size={compact ? 16 : 20} />
  </button>;
}
function Menu({ value, options, onChange, label, actions }: {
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
function Layer({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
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

function CoverFlow({ beats, ids, choose, cover }: {
  beats: readonly PublisherViewBeat[]; ids: number[]; choose: (i: number) => void; cover: (i: number) => string
}) {
  const row = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<number, HTMLButtonElement>());
  const pos = useRef<{ x: number; y: number } | null>(null);
  const requestPaint = useRef<() => void>(() => {});
  useEffect(() => {
    const found = row.current;
    if (!found) return;
    const el: HTMLDivElement = found;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    type Slot = { node: HTMLButtonElement; img: HTMLElement; left: number; top: number; width: number };
    let geometry: Slot[] = [];
    let painted = new Map<HTMLButtonElement, { img: HTMLElement; transform: string; z: string }>();
    let frame = 0, settleTimer = 0, target = el.scrollLeft, pitch = 0, max = 0, lastFrame = 0, position = el.scrollLeft, delta = 0, unit = 0, lastWheel = 0, driving = false;
    let edgeLeft = false, edgeRight = false;
    const updateEdges = (x: number) => {
      const left = x > 2, right = x < max - 2;
      if (left !== edgeLeft) { edgeLeft = left; el.dataset.fadeLeft = String(left); }
      if (right !== edgeRight) { edgeRight = right; el.dataset.fadeRight = String(right); }
    };
    const paint = (bounds: DOMRect, x: number) => {
      const pointer = pos.current;
      const next = new Map<HTMLButtonElement, { img: HTMLElement; transform: string; z: string }>();
      if (pointer && !reduced.matches) {
        for (const { node, img, left, top, width } of geometry) {
          const screenLeft = bounds.left + left - x, screenRight = screenLeft + width;
          if (screenRight <= bounds.left || screenLeft >= bounds.right) continue;
          const dx = screenLeft + width / 2 - pointer.x, dy = bounds.top + top + width / 2 - pointer.y;
          const raw = Math.exp(-Math.pow(Math.hypot(dx, dy * .8) / (width * .94), 2));
          const room = Math.min(screenLeft - bounds.left, bounds.right - screenRight);
          const weight = raw * Math.max(0, Math.min(1, (room - 5) / (width * .19 + 12)));
          if (weight < .015) continue;
          // Same magnification at rest and during scroll; cached slots avoid per-cover layout reads.
          const transform = "translate3d(" + (Math.max(-12, Math.min(12, dx * .15)) * weight).toFixed(2) + "px," + (-12 * weight).toFixed(2) + "px,0) scale(" + (1 + .25 * weight).toFixed(4) + ") rotate(" + (Math.max(-3, Math.min(3, dx * .03)) * weight).toFixed(2) + "deg)";
          const z = String(Math.round(weight * 100));
          const old = painted.get(node);
          if (old?.transform !== transform) img.style.transform = transform;
          if (old?.z !== z) node.style.zIndex = z;
          next.set(node, { img, transform, z });
        }
      }
      for (const [node, old] of painted) { if (!next.has(node)) { old.img.style.transform = ""; node.style.zIndex = ""; } }
      painted = next;
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(tick); };
    const moving = () => {
      window.clearTimeout(settleTimer);
      el.dataset.scrolling = "true";
    };
    const finish = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        if (driving) return;
        delete el.dataset.scrolling;
        queue();
      }, 100);
    };
    function tick(now: number) {
      frame = 0;
      // Read the strip once before writes; cover positions are derived from cached local geometry.
      const bounds = el.getBoundingClientRect();
      if (driving) {
        const dt = lastFrame ? Math.min(40, now - lastFrame) : 16.7;
        lastFrame = now;
        const distance = target - position;
        const alpha = 1 - Math.exp(-dt / 48);
        position += distance * alpha;
        if (Math.abs(distance) < .65) {
          position = target;
          driving = false;
          lastFrame = 0;
        }
        el.scrollLeft = position;
      } else { position = el.scrollLeft; }
      updateEdges(position);
      paint(bounds, position);
      if (driving) queue(); else if (el.dataset.scrolling === "true") finish();
    }
    const measure = () => {
      const bounds = el.getBoundingClientRect(), x = el.scrollLeft;
      geometry = [...slots.current.values()].map(node => {
        const r = node.getBoundingClientRect();
        return {
          node, img: node.firstElementChild as HTMLElement, left: r.left - bounds.left + x, top: r.top - bounds.top, width: r.width
        };
      });
      const first = geometry[0];
      pitch = first ? first.width + parseFloat(getComputedStyle(el).columnGap || "0") : 0;
      max = Math.max(0, el.scrollWidth - el.clientWidth);
      target = Math.max(0, Math.min(max, driving ? target : x));
      position = x;
      updateEdges(x);
      queue();
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY) || max < 2 || pitch <= 0) return;
      const amount = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1);
      if (!amount) return;
      const now = performance.now(), direction = Math.sign(amount), half = pitch / 2;
      if (!driving && ((direction < 0 && el.scrollLeft <= 1) || (direction > 0 && el.scrollLeft >= max - 1))) return;
      e.preventDefault();
      if (now - lastWheel > 240) { delta = 0; unit = Math.max(24, Math.min(120, Math.abs(amount))); }
      else if (delta && Math.sign(delta) !== direction) delta = 0;
      lastWheel = now;
      delta += amount;
      const steps = Math.trunc(delta / unit);
      if (!steps) return;
      delta -= steps * unit;
      if (!driving) {
        position = el.scrollLeft;
        target = Math.round(position / half) * half;
      }
      target = Math.max(0, Math.min(max, target + steps * half));
      moving();
      if (reduced.matches) {
        el.scrollLeft = target;
        position = target;
        driving = false;
        queue();
        return;
      }
      if (!driving) { lastFrame = 0; driving = true; }
      queue();
    };
    const nativeScroll = () => {
      if (!driving) {
        position = el.scrollLeft;
        target = position;
        moving();
        queue();
      }
    };
    const interrupt = () => {
      if (driving) {
        driving = false;
        lastFrame = 0;
        position = el.scrollLeft;
        target = position;
        queue();
      }
    };
    requestPaint.current = queue;
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", nativeScroll, { passive: true });
    el.addEventListener("touchstart", interrupt, { passive: true });
    return () => {
      requestPaint.current = () => {};
      resize.disconnect();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", nativeScroll);
      el.removeEventListener("touchstart", interrupt);
      cancelAnimationFrame(frame);
      window.clearTimeout(settleTimer);
      for (const [node, old] of painted) { old.img.style.transform = ""; node.style.zIndex = ""; }
      delete el.dataset.scrolling;
      delete el.dataset.fadeLeft;
      delete el.dataset.fadeRight;
    };
  }, [ids]);
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    pos.current = { x: e.clientX, y: e.clientY };
    requestPaint.current();
  };
  const leave = () => { pos.current = null; requestPaint.current(); };
  return <div className="pv3-flow">
    <div className="pv3-flow-row" ref={row} data-short={ids.length <= 5} onPointerMove={move} onPointerLeave={leave}
      onPointerCancel={leave} aria-label="Scroll selected beats">
      {ids.map(i => <button key={i} className="pv3-cover-slot" type="button" aria-label={"Open Visual for " + beats[i].title}
        onClick={() => choose(i)} ref={el => { if (el) slots.current.set(i, el); else slots.current.delete(i); }}>
        <img src={cover(i)} alt="" draggable={false} />
        <span className="pv3-flow-info"><strong>{beats[i].title}</strong><small>{facts(beats[i])}</small></span>
      </button>)}
    </div>
  </div>;
}

function Calendar({ beats, ids, jobs, active, today, cover, assign, select, large = false }: {
  beats: readonly PublisherViewBeat[]; ids: number[]; jobs: Job[]; active: number; today: string; cover: (i: number) => string;
  assign: (date: string) => void; select: (id: number) => void; large?: boolean
}) {
  const [pick, setPick] = useState<{ anchor: HTMLElement; ids: number[] } | null>(null);
  const [month, setMonth] = useState(() => jobs[active].date.slice(0, 7));
  useEffect(() => setMonth(jobs[active].date.slice(0, 7)), [active, jobs[active].date]);
  const [year, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(year, m - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const stepMonth = (n: number) => setMonth(new Date(Date.UTC(year, m - 1 + n, 1)).toISOString().slice(0, 7));
  return <div className={"pv3-calendar " + (large ? "pv3-calendar-large" : "")}>
    <div className="pv3-calendar-heading">
      <Round compact label="Previous month" icon="prev" disabled={month <= today.slice(0, 7)} onClick={() => stepMonth(-1)} />
      <strong>{first.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</strong>
      <Round compact label="Next month" icon="next" onClick={() => stepMonth(1)} />
    </div>
    <div className="pv3-calendar-grid">{[
      "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"
    ].map(d => <span className="pv3-weekday" key={d}>{d}</span>)}
      {Array.from({ length: offset }, (_, i) => <span key={"empty" + i} />)}
      {Array.from({ length: days }, (_, i) => {
        const day = month + "-" + String(i + 1).padStart(2, "0");
        const assigned = ids.filter(id => jobs[id].date === day);
        const index = assigned.includes(active) ? active : assigned[0];
        return <button className={"pv3-day " + (index === undefined ? "pv3-day-empty" : "pv3-day-art")} type="button" key={day}
          disabled={day < today} aria-pressed={jobs[active].date === day} onClick={() => assign(day)}
          onContextMenu={e => {
            e.preventDefault();
            if (assigned.length === 1) select(assigned[0]); else if (assigned.length > 1) setPick({ anchor: e.currentTarget, ids: assigned });
          }}
          title={dateLabel(day) + " · " + (assigned.length
            ? assigned.map(id => beats[id].title + " (" + jobs[id].visibility + ")").join(", ") + " · Click moves " + beats[active].title + " here · Right-click selects"
            : "Click moves " + beats[active].title + " here")}
          aria-label={"Move " + beats[active].title + " to " + dateLabel(day) + (assigned.length
            ? ". Scheduled: " + assigned.map(id => beats[id].title).join(", ")
            : "")}>
          {index === undefined
            ? <span className="pv3-day-number">{i + 1}</span>
            : <>
              <img src={cover(index)} alt="" />
              <span className="pv3-day-badges">
                {jobs[index].visibility !== "Public"
                  && <span className="pv3-day-clock" title={jobs[index].visibility}><Icon name="clock" size={large ? 16 : 12} /></span>}
                <span className="pv3-day-number">{i + 1}</span>
              </span>
              {assigned.length > 1 && <span className="pv3-day-count">+{assigned.length - 1}</span>}
            </>}
        </button>;
      })}
    </div>
    {pick
      && <FloatingMenu anchor={pick.anchor} close={() => setPick(null)} label="Select a beat scheduled this day" wide>
        {pick.ids.map(id => <button type="button" key={id} aria-pressed={id === active} onClick={() => { setPick(null); select(id); }}>
          <strong>{beats[id].title}</strong>
          <small>{timeLabel(jobs[id].time)}</small>
        </button>)}
      </FloatingMenu>}
  </div>;
}

export interface PublisherV3Props {
  /** The beats brought from the gallery, in the order they are published by default. */
  beats: readonly PublisherViewBeat[];
  username: string;
  presets: Readonly<Record<string, BeatMetadata>>;
  /** Why the presets could not be loaded or saved, if they could not. */
  presetError: string | null;
  onPresets: (presets: Record<string, BeatMetadata>) => void;
  /** When each beat was last published, by beat id: publishing one again is confirmed first. */
  publishedBefore: Readonly<Record<string, string>>;
  /** Why the plan gives no more videos now, after trying to publish. */
  planRefusal: string | null;
  onSeePlans: () => void;
  /** Kept alive but out of sight. */
  hidden: boolean;
  /** The channel and the progress of what is being published. */
  queue: PublishQueueSnapshot;
  onConnect: () => void;
  onDisconnect: () => void;
  onPublish: (items: PublishItem[]) => void;
  onCancel: () => void;
  onClose: () => void;
}
// A fixed layer over the gallery. It presents and edits the plan; generating and uploading happen outside.
export default function PublisherV3({ beats, username, presets, presetError, onPresets, publishedBefore, planRefusal, onSeePlans, hidden, queue, onConnect, onDisconnect, onPublish, onCancel, onClose }: PublisherV3Props) {
  const [step, setStep] = useState(0);
  const [ids, setIds] = useState(() => beats.map((_, i) => i));
  const [active, setActive] = useState(0);
  useEffect(() => {
    const root = document.documentElement, before = root.style.overflow;
    root.style.overflow = "hidden";
    return () => { root.style.overflow = before; };
  }, []);
  const [jobs, setJobs] = useState(() => initialJobs(beats, localDay(new Date())));
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [search, setSearch] = useState("");
  const [interval, setIntervalDays] = useState<number | null>(1);
  const lastInterval = useRef(1);
  const listRef = useRef<HTMLDivElement>(null);
  const undo = useRef<Job[] | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const press = useRef<{
    id: number; pointerId: number; startY: number; x: number; y: number; grab: number; mouse: boolean; live: boolean;
    timer: number; frame: number; el: HTMLElement; off: () => void
  } | null>(null);
  const swallowClick = useRef(false);
  const rowTops = useRef(new Map<number, number>());
  const [presetName, setPresetName] = useState("");
  const [message, setMessage] = useState("");
  // The image chosen for a beat instead of its cover, with the address that shows it.
  const [images, setImages] = useState<Record<number, { file: Blob; url: string }>>({});
  const imagesRef = useRef(images);
  imagesRef.current = images;
  useEffect(() => () => { for (const image of Object.values(imagesRef.current)) URL.revokeObjectURL(image.url); }, []);
  const imageInput = useRef<HTMLInputElement>(null);
  const channelButton = useRef<HTMLButtonElement>(null);
  const [channelMenu, setChannelMenu] = useState(false);
  const connected = queue.channel !== null;
  const current = jobs[active];
  // The clock the dates are judged by. It keeps moving while the Publisher stays open.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 20000);
    return () => window.clearInterval(t);
  }, []);
  const today = localDay(now);
  // What the video of a beat is made from: the image chosen for it, or its own cover. Null while it has neither.
  const visual = (i: number) => images[i]?.url ?? (beats[i].hasCover ? beats[i].cover : null);
  const missing = ids.filter(i => visual(i) === null);
  const [coverAlert, setCoverAlert] = useState(false);
  const names = (list: number[]) => list.length < 3
    ? list.map(i => beats[i].title).join(" and ")
    : beats[list[0]].title + ", " + beats[list[1]].title + " and " + (list.length - 2) + " more";
  const coverNotice = missing.length === 1
    ? "Choose an image for " + names(missing) + " to continue"
    : missing.length + " beats need an image: " + names(missing);
  const variableExamples = {
    title: beats[active].title, bpm: beats[active].bpm, key: beats[active].key, username: username ? "@" + username : ""
  };
  // The picture that stands for a beat. It is not what its video is made from: that is `visual`.
  const cover = (i: number) => beats[i].cover;
  const setImage = (i: number, file: Blob | null) => {
    const old = images[i];
    if (old) URL.revokeObjectURL(old.url);
    const url = file ? URL.createObjectURL(file) : "";
    setImages(prev => {
      const next = { ...prev };
      delete next[i];
      return file ? { ...next, [i]: { file, url } } : next;
    });
  };
  const closeLayer = () => setOverlay(null);
  const patch = (value: Partial<Job>) => setJobs(prev => prev.map((j, i) => i === active ? { ...j, ...value } : j));
  const choose = (i: number) => { setActive(i); setMessage(""); };
  const toggle = (i: number) => {
    const next = ids.includes(i) ? ids.filter(x => x !== i) : [...ids, i];
    setIds(next);
    if (!next.includes(active) && next.length) choose(next[0]);
  };
  const go = (n: number) => {
    if (n > 0 && !ids.length) return;
    const to = Math.max(0, Math.min(steps.length - 1, n));
    setMessage("");
    // Nothing goes past Visual while a beat has nothing to make its video from: the first such beat is shown, with what it needs.
    if (to > 1 && missing.length) {
      setStep(1);
      setActive(missing[0]);
      setCoverAlert(true);
      return;
    }
    setStep(to);
  };
  const schedule = (raw: string) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1 || !ids.length) return;
    const safe = Math.max(1, Math.min(365, Math.trunc(n)));
    if (interval === safe) return;
    lastInterval.current = safe;
    setIntervalDays(safe);
    setJobs(prev => spreadEvery(prev, ids, safe));
  };
  useEffect(() => {
    if (interval === null || ids.length < 2) return;
    if (!followsInterval(jobs, ids, interval)) setIntervalDays(null);
  }, [ids, jobs, interval]);
  const customSchedule = (value: Partial<Pick<Job, "date" | "time">>) => {
    // No day before today can be chosen.
    if (value.date !== undefined && value.date < today) value = { ...value, date: today };
    if ((value.date === undefined || value.date === current.date) && (value.time === undefined || value.time === current.time)) return;
    const next = jobs.map((j, i) => i === active ? { ...j, ...value } : j);
    setJobs(next);
    setIds(chronological(ids, next));
    setIntervalDays(null);
  };
  // What the list and calendar show: the committed schedule, or the result of the drag in progress.
  const view = useMemo(() => {
    if (!drag || drag.to === drag.from) return { ids, jobs };
    const order = ids.filter(x => x !== drag.id);
    order.splice(drag.to, 0, drag.id);
    if (interval !== null) {
      // Interval: the order is the schedule. Keep the first date and time, redistribute everything.
      const first = jobs[ids[0]];
      return {
        ids: order,
        jobs: jobs.map((j, i) => {
          const k = order.indexOf(i);
          return k < 0 ? j : { ...j, date: dayAfter(first.date, k * interval), time: first.time };
        })
      };
    }
    // Custom: only the dragged beat changes; it takes the date of the beat it is dropped on.
    const date = jobs[ids[drag.to]].date;
    const js = jobs.map((j, i) => i === drag.id ? { ...j, date } : j);
    return { ids: chronological(order, js), jobs: js };
  }, [drag, ids, jobs, interval]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const orderKey = view.ids.join(",");
  const settleRow = (el: HTMLElement) => {
    // The released row eases from wherever the pointer left it into its slot.
    if (!el.style.transform) return;
    el.style.transition = "transform 220ms cubic-bezier(.2,.7,.2,1),box-shadow 220ms ease,background-color 120ms ease";
    el.getBoundingClientRect();
    el.style.transform = "";
    el.addEventListener("transitionend", () => { el.style.transition = ""; }, { once: true });
  };
  const stopPress = () => {
    const p = press.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    cancelAnimationFrame(p.frame);
    p.off();
    press.current = null;
  };
  // The dragged row follows the pointer continuously; its slot in the list is only where it will land.
  const placeDragged = () => {
    const p = press.current, root = listRef.current;
    if (!p || !p.live || !root) return null;
    const box = root.getBoundingClientRect(), height = p.el.offsetHeight;
    const natural = box.top + p.el.offsetTop - root.scrollTop;
    const top = Math.max(box.top + 1, Math.min(box.bottom - height - 1, p.y - p.grab));
    p.el.style.transform = "translateY(" + (top - natural).toFixed(1) + "px) scale(1.015)";
    return { box, root, centre: top + height / 2 };
  };
  const aimDrag = () => {
    const p = press.current, at = placeDragged();
    if (!p || !at) return;
    const first = at.root.querySelector<HTMLElement>("[data-beat]");
    if (!first) return;
    const pitch = first.offsetHeight + parseFloat(getComputedStyle(first).marginBottom || "0");
    const to = Math.max(0, Math.min(ids.length - 1, Math.floor((at.centre - at.box.top + at.root.scrollTop) / pitch)));
    setDrag(prev => prev && prev.to !== to ? { ...prev, to } : prev);
  };
  const endDrag = (commit: boolean) => {
    const p = press.current;
    if (!p) return;
    const live = p.live, el = p.el;
    stopPress();
    if (!live) return;
    swallowClick.current = true;
    window.setTimeout(() => { swallowClick.current = false; }, 0);
    const result = viewRef.current;
    if (commit && result.ids !== ids) { setIds(result.ids); setJobs(result.jobs); }
    setDrag(null);
    settleRow(el);
  };
  const beginDrag = () => {
    const p = press.current;
    if (!p || p.live) return;
    p.live = true;
    window.clearTimeout(p.timer);
    p.grab = p.startY - p.el.getBoundingClientRect().top;
    // Dragging a beat selects it: its date, time and visibility are the ones on screen.
    choose(p.id);
    const from = ids.indexOf(p.id);
    setDrag({ id: p.id, from, to: from });
    const edge = () => {
      const q = press.current, root = listRef.current;
      if (!q || !q.live || !root) return;
      const box = root.getBoundingClientRect(), zone = 44;
      const push = q.y < box.top + zone ? -(box.top + zone - q.y) : q.y > box.bottom - zone ? q.y - (box.bottom - zone) : 0;
      if (push) {
        root.scrollTop += Math.max(-14, Math.min(14, push * .3));
        aimDrag();
      }
      q.frame = requestAnimationFrame(edge);
    };
    p.frame = requestAnimationFrame(edge);
  };
  const rowDown = (e: ReactPointerEvent<HTMLButtonElement>, id: number) => {
    if (step !== 3 || e.button !== 0 || ids.length < 2) return;
    stopPress();
    const mouse = e.pointerType === "mouse", pointerId = e.pointerId;
    // Window-level tracking: React moves the row in the DOM while previewing, which would drop element pointer capture.
    const move = (ev: PointerEvent) => {
      const p = press.current;
      if (!p || ev.pointerId !== pointerId) return;
      p.x = ev.clientX;
      p.y = ev.clientY;
      if (!p.live) {
        // A mouse may start dragging by moving; touch must hold first so the list can still scroll.
        if (Math.abs(ev.clientY - p.startY) > 6) { if (p.mouse) beginDrag(); else stopPress(); }
        return;
      }
      // Leaving the list, or a button released where we could not see it, counts as dropping.
      const zone = listRef.current?.parentElement?.getBoundingClientRect();
      if ((p.mouse && ev.buttons === 0)
        || (zone && (p.x < zone.left - 28 || p.x > zone.right + 28 || p.y < zone.top - 28 || p.y > zone.bottom + 28))) {
        endDrag(true);
        return;
      }
      aimDrag();
    };
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) endDrag(true); };
    const cancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) endDrag(false); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    const off = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    press.current = {
      id, pointerId, startY: e.clientY, x: e.clientX, y: e.clientY, grab: 0, mouse, live: false,
      timer: window.setTimeout(beginDrag, mouse ? 320 : 260), frame: 0, el: e.currentTarget, off
    };
  };
  useEffect(() => {
    if (!drag) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); endDrag(false); } };
    const touch = (e: TouchEvent) => { e.preventDefault(); };
    const drop = () => endDrag(true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("touchmove", touch, { passive: false });
    window.addEventListener("blur", drop);
    document.documentElement.addEventListener("mouseleave", drop);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("touchmove", touch);
      window.removeEventListener("blur", drop);
      document.documentElement.removeEventListener("mouseleave", drop);
    };
  });
  useEffect(() => () => stopPress(), []);
  // The list's scrollbar shows more while the list moves.
  useEffect(() => {
    const root = listRef.current;
    if (!root) return;
    let timer = 0;
    const moved = () => {
      root.dataset.scrolling = "true";
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { delete root.dataset.scrolling; }, 700);
    };
    root.addEventListener("scroll", moved, { passive: true });
    return () => {
      root.removeEventListener("scroll", moved);
      window.clearTimeout(timer);
    };
  }, [step === 0]);
  useEffect(() => { if (step !== 3) endDrag(false); }, [step]);
  // Rows glide to their new slot whenever the order changes (drag preview, drop, or a date edit).
  useLayoutEffect(() => {
    const root = listRef.current;
    if (!root) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<number, number>();
    root.querySelectorAll<HTMLElement>("[data-beat]").forEach(el => {
      const id = Number(el.dataset.beat), top = el.offsetTop, prev = rowTops.current.get(id);
      next.set(id, top);
      if (id === drag?.id) { placeDragged(); return; }
      if (still || prev === undefined || prev === top) return;
      el.style.transition = "none";
      el.style.transform = "translateY(" + (prev - top) + "px)";
      el.getBoundingClientRect();
      requestAnimationFrame(() => {
        el.style.transition = "transform 200ms cubic-bezier(.2,.7,.2,1)";
        el.style.transform = "";
        el.addEventListener("transitionend", () => { el.style.transition = ""; }, { once: true });
      });
    });
    rowTops.current = next;
  }, [orderKey, step]);
  useEffect(() => {
    if (drag) return;
    const root = listRef.current;
    const row = root?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!root || !row) return;
    const top = row.offsetTop, bottom = top + row.offsetHeight;
    const target = top < root.scrollTop ? top : bottom > root.scrollTop + root.clientHeight ? bottom - root.clientHeight : null;
    if (target !== null) root.scrollTo({
      top: target, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
    });
  }, [active, step, orderKey, drag === null]);
  const applyMeta = () => {
    const { title, description, tags, preset } = current;
    undo.current = jobs;
    setJobs(prev => prev.map((j, i) => ids.includes(i) ? { ...j, title, description, tags, preset } : j));
    setMessage("Applied to " + ids.length + " beats");
  };
  const usePreset = (name: string) => {
    if (name === "Empty preset") {
      patch({ title: "", description: "", tags: "", preset: "" });
      return;
    }
    const p = presets[name];
    if (p) patch(p);
  };
  const savePreset = () => {
    const name = presetName.trim();
    if (!name) return;
    const data = { title: current.title, description: current.description, tags: current.tags, preset: name };
    onPresets({ ...presets, [name]: data });
    patch(data);
    closeLayer();
    setMessage("Preset saved");
  };
  const renamePreset = () => {
    const previous = current.preset, name = presetName.trim();
    if (!previous || !presets[previous] || !name || name === previous) { closeLayer(); return; }
    if (presets[name]) { setMessage("Preset name already exists"); return; }
    {
      const next = { ...presets };
      next[name] = { ...next[previous], preset: name };
      delete next[previous];
      onPresets(next);
    }
    setJobs(prev => prev.map(j => j.preset === previous ? { ...j, preset: name } : j));
    closeLayer();
    setMessage("Preset renamed");
  };
  useEffect(() => {
    if (!message) return;
    const t = window.setTimeout(() => { setMessage(""); undo.current = null; }, message.startsWith("Applied") ? 6000 : 2000);
    return () => window.clearTimeout(t);
  }, [message]);
  const picker = <div className="pv3-picker">
    <div className="pv3-picker-toolbar">
      <input aria-label="Search beats" placeholder="Search beats…" value={search} onChange={e => setSearch(e.target.value)} />
      <button type="button" onClick={() => { setIds(beats.map((_, i) => i)); }}>Select all</button>
      <button type="button" onClick={() => setIds([])}>Clear</button>
    </div>
    <div className="pv3-picker-grid">
      {beats.map((b, i) => ({ b, i })).filter(({ b }) => b.title.toLowerCase().includes(search.toLowerCase())).map(({ b, i }) => <button
        type="button"
        key={b.id}
        className="pv3-pick-beat"
        aria-pressed={ids.includes(i)}
        onClick={() => toggle(i)}>
        <img src={cover(i)} alt="" />
        <span>{b.title}<small>{tempo(b)}</small></span>
        {ids.includes(i) && <Icon name="check" size={16} />}
      </button>)}
    </div>
  </div>;
  const isSchedule = step === 3;
  // The first thing that stops the publication, in words for the user.
  const expired = ids.filter(i => publishTiming(jobs[i], now) === "expired");
  // Beats already published once: the first press says so, the second publishes them anyway.
  const repeats = ids.filter(i => publishedBefore[beats[i].id]);
  const [repeatAsked, setRepeatAsked] = useState(false);
  useEffect(() => setRepeatAsked(false), [ids]);
  const repeatNotice = names(repeats) + (repeats.length === 1
    ? " was already published on " + dateLabel(localDay(new Date(publishedBefore[beats[repeats[0]].id])))
    : " were already published") + ". Press again to publish anyway.";
  const problem = (missing.length ? coverNotice : null) ?? (expired.length
    ? "The date of " + names(expired) + " has passed. Choose a new date."
    : null) ?? ids.map(i => jobProblem(jobs[i], beats[i], username)).find(Boolean) ?? null;
  // A public beat whose time today has already gone by is published as soon as it is uploaded; the user is told before.
  const immediate = ids.filter(i => jobs[i].visibility === "Public" && publishTiming(jobs[i], now) === "now");
  const ready = ids.length + (ids.length === 1 ? " beat ready" : " beats ready") + (immediate.length
    ? " · " + (immediate.length === ids.length
      ? (ids.length === 1 ? "publishes" : "all publish")
      : names(immediate) + (immediate.length === 1 ? " publishes" : " publish")) + " right away"
    : "");
  const scheduleStatus = queue.error ?? problem ?? (!connected
    ? (queue.remembered ? "Reconnect your channel to upload" : "Add a channel to upload")
    : repeatAsked && repeats.length ? repeatNotice : ready);
  const publish = () => {
    // Judged again at the moment of publishing: a date may have passed since the last look at the clock.
    const moment = new Date();
    if (ids.some(i => publishTiming(jobs[i], moment) === "expired")) { setNow(moment); return; }
    if (repeats.length && !repeatAsked) { setRepeatAsked(true); return; }
    onPublish(ids.map(i => ({
      beatId: beats[i].id, image: images[i]?.file ?? null, details: videoDetails(jobs[i], beats[i], username, moment.getTime())
    })));
    setOverlay("run");
  };
  const allPublished = queue.items.length > 0 && queue.items.every(item => item.stage === "published");
  const run = <>
    <div className="pv3-run-list">
      {queue.items.map(item => {
        const i = beats.findIndex(b => b.id === item.beatId);
        if (i < 0) return null;
        const working = item.stage === "generating" || item.stage === "uploading";
        return <div className="pv3-run-row" key={item.beatId} data-stage={item.stage}>
          <img src={visual(i) ?? cover(i)} alt="" />
          <span>
            <strong>{beats[i].title}</strong>
            <small>
              {item.stage === "waiting"
                ? "Waiting"
                : item.stage === "generating"
                  ? "Generating video · " + item.progress + "%"
                  : item.stage === "uploading"
                    ? "Uploading · " + item.progress + "%"
                    : item.stage === "published"
                      ? (publishTiming(jobs[i], now) === "scheduled"
                        ? "Scheduled for " + dateLabel(jobs[i].date) + " · " + timeLabel(jobs[i].time)
                        : jobs[i].visibility === "Public" ? "Published" : "Uploaded as " + jobs[i].visibility.toLowerCase())
                      : item.error}
            </small>
            {working && <span className="pv3-run-bar" aria-hidden="true"><span style={{ width: item.progress + "%" }} /></span>}
          </span>
          {item.url && <a href={item.url} target="_blank" rel="noreferrer">Open</a>}
        </div>;
      })}
    </div>
    {(planRefusal ?? queue.error) && <p className="pv3-run-error" role="alert">{planRefusal ?? queue.error}</p>}
    <div className="pv3-run-actions">
      {queue.running
        ? <button type="button" onClick={onCancel}>Cancel</button>
        : allPublished
          ? <button type="button" className="pv3-primary" onClick={onClose}>Done</button>
          : planRefusal
            ? <>
              <button type="button" onClick={closeLayer}>Close</button>
              <button type="button" className="pv3-primary" onClick={() => { closeLayer(); onSeePlans(); }}>See plans</button>
            </>
            : <>
              {!connected
                && <button type="button" disabled={queue.connecting} onClick={onConnect}>
                  {queue.remembered ? "Reconnect YouTube" : "Connect YouTube"}
                </button>}
              <button type="button" className="pv3-primary" disabled={!connected || problem !== null} onClick={publish}>Try again</button>
            </>}
    </div>
  </>;
  const list = <aside className="pv3-beat-list" aria-label="Selected beats">
    <div className="pv3-list-heading">
      {ids.length} {ids.length === 1 ? "beat" : "beats"}
      {isSchedule && ids.length > 1 && <small>Drag to reorder</small>}
    </div>
    <div className="pv3-list-scroll" data-single={ids.length === 1} data-sortable={isSchedule && ids.length > 1 || undefined}
      data-dragging={drag ? true : undefined} ref={listRef}>
      {(isSchedule ? view.ids : ids).map(i => {
        const job = isSchedule ? view.jobs[i] : jobs[i];
        return <button key={i} type="button" data-beat={i} data-dragging={drag?.id === i || undefined}
          aria-current={i === active ? "true" : undefined} className="pv3-beat-row"
          onClick={() => { if (!swallowClick.current) choose(i); }} onPointerDown={e => rowDown(e, i)}
          onContextMenu={e => { if (press.current) e.preventDefault(); }}>
          <img src={cover(i)} alt="" draggable={false} />
          <span>
            <strong>{beats[i].title}</strong>
            <small data-changed={isSchedule && drag && (job.date !== jobs[i].date || job.time !== jobs[i].time) || undefined}>
              {isSchedule ? dateLabel(job.date) + " · " + timeLabel(job.time) : tempo(beats[i])}
            </small>
          </span>
          <span className="pv3-source-icon" data-custom={images[i] ? true : undefined} data-missing={visual(i) === null || undefined}
            title={images[i] ? "Custom image" : beats[i].hasCover ? "Original artwork" : "Needs an image"}
            aria-label={images[i] ? "Custom image" : beats[i].hasCover ? "Original artwork" : "Needs an image"}>
            <Icon name="image" size={16} />
          </span>
        </button>;
      })}
    </div>
  </aside>;
  const header = <div className="pv3-active-beat">
    <img src={cover(active)} alt="" />
    <div>
      <h2>{beats[active].title}</h2>
      <p>{[facts(beats[active]), (ids.indexOf(active) + 1) + " of " + ids.length].filter(Boolean).join(" · ")}</p>
    </div>
  </div>;
  const shownVisual = visual(active);
  const preview = <div className={"pv3-preview " + (overlay === "preview" ? "pv3-preview-big" : "")}>
    {shownVisual
      ? <>
        <img src={shownVisual} alt={"Visual for " + beats[active].title} />
        <button type="button" className="pv3-preview-expand" aria-label="Expand preview" onClick={() => setOverlay("preview")}>
          <Icon name="expand" size={16} />
        </button>
      </>
      : <div className="pv3-preview-empty">
        <Icon name="image" size={20} />
        <strong>This beat has no cover</strong>
        <span>Choose an image to make its video.</span>
        <button type="button" onClick={() => imageInput.current?.click()}>Choose image</button>
      </div>}
  </div>;
  const sources = <div className="pv3-source-options"><span className="pv3-label">Video source</span>
    <button type="button" className="pv3-source-option" aria-pressed={!images[active] && beats[active].hasCover}
      disabled={!beats[active].hasCover} onClick={() => setImage(active, null)}>
      <span className="pv3-radio" />
      <span className="pv3-source-label">{beats[active].hasCover ? "Original artwork" : "No original artwork"}</span>
      <span className="pv3-source-chevron" />
    </button>
    <button type="button" className="pv3-source-option" aria-pressed={!!images[active]} onClick={() => imageInput.current?.click()}>
      <span className="pv3-radio" />
      <span className="pv3-source-label">Custom image</span>
      <span className="pv3-source-chevron"><Icon name="chevron" size={14} /></span>
    </button>
    <input ref={imageInput} type="file" accept="image/*" hidden
      onChange={e => {
        const chosen = e.target.files?.[0];
        e.target.value = "";
        if (chosen) setImage(active, chosen);
      }} />
  </div>;
  const metadata = <div className="pv3-metadata">
    <div className="pv3-preset-row">
      <Menu label="Select preset" value={current.preset || "Select preset"} options={["Empty preset", ...Object.keys(presets)]}
        onChange={usePreset}
        actions={[{
          label: "Save as preset…", run: () => { setPresetName(current.preset); setOverlay("save"); }
        }, ...(current.preset && presets[current.preset] ? [{
          label: "Rename “" + current.preset + "”…", run: () => {
            setPresetName(current.preset);
            setOverlay("rename");
          }
        }] : [])]} />
      <button type="button" onClick={applyMeta}>Apply to all</button>
    </div>
    <TokenEditor examples={variableExamples} key={"title-" + active} label="Title" value={current.title}
      onChange={title => patch({ title })} />
    <TokenEditor examples={variableExamples} key={"description-" + active} label="Description" value={current.description}
      onChange={description => patch({ description })} multiline expand={() => setOverlay("description")} />
    <TagEditor key={"tags-" + active} value={current.tags} onChange={tags => patch({ tags })} />
  </div>;
  // While none is connected, the channel of the last visit is the one offered.
  const shownChannel = queue.channel ?? queue.remembered;
  const scheduling = <div className="pv3-publish-grid"><div className="pv3-schedule-controls">
    <div className="pv3-input-label">
      Channel
      <button ref={channelButton} className="pv3-channel" type="button" disabled={queue.connecting}
        aria-expanded={connected ? channelMenu : undefined} onClick={() => { if (connected) setChannelMenu(v => !v); else onConnect(); }}>
        <span className="pv3-channel-avatar">
          {shownChannel?.avatarUrl
            ? <img src={shownChannel.avatarUrl} alt="" referrerPolicy="no-referrer" />
            : shownChannel ? <span aria-hidden="true">{shownChannel.name.slice(0, 1).toUpperCase()}</span> : <Icon name="plus" size={16} />}
        </span>
        <span>
          {queue.channel?.name ?? (queue.connecting
            ? "Connecting…"
            : queue.remembered ? "Reconnect " + queue.remembered.name : "Add channel")}
        </span>
      </button>
      {channelMenu && channelButton.current
        && <FloatingMenu anchor={channelButton.current} close={() => setChannelMenu(false)} label="Channel">
          <button type="button" className="is-action" onClick={() => { setChannelMenu(false); onDisconnect(); }}>Disconnect</button>
        </FloatingMenu>}
    </div>
    <div className="pv3-input-label">
      Visibility
      <div className="pv3-segment pv3-visibility" role="group" aria-label="Visibility">
        <span aria-hidden="true" className="pv3-visibility-indicator"
          style={{ transform: "translateX(" + ["Public", "Unlisted", "Private"].indexOf(current.visibility) * 100 + "%)" }} />
        {([
          "Public", "Unlisted", "Private"
        ] as const).map(v => <button type="button" key={v} aria-pressed={current.visibility === v} onClick={() => patch({ visibility: v })}>
          {v}
        </button>)}
      </div>
    </div>
    <div className="pv3-when"><div className="pv3-input-label">
      Publish date
      <DateParts value={view.jobs[active].date} onChange={date => customSchedule({ date })} />
    </div>
      <div className="pv3-input-label">
        <span>Time <small>· {zoneLabel(view.jobs[active])}</small></span>
        <TimeParts value={view.jobs[active].time} onChange={time => customSchedule({ time })} />
      </div></div>
    <div className="pv3-input-label pv3-scope-all">
      <span>Interval <small>· all {ids.length} {ids.length === 1 ? "beat" : "beats"}</small></span>
      <div className="pv3-interval-mode" role="group" aria-label="Interval mode">
        <span className="pv3-interval-indicator" aria-hidden="true"
          style={{ transform: "translateX(" + (interval === null ? 0 : 100) + "%)" }} />
        <button type="button" aria-pressed={interval === null} onClick={() => setIntervalDays(null)}>Custom</button>
        <div className="pv3-interval-every" data-on={interval !== null || undefined}>
          {interval === null
            ? <button type="button" onClick={() => schedule(String(lastInterval.current))}>Set interval</button>
            : <>
              <span>Every</span>
              <WheelPart label="Interval days" value={String(interval)} options={intervalOptions} onChange={schedule} wrap={false} />
              <span className="pv3-interval-unit">{interval === 1 ? "day" : "days"}</span>
            </>}
        </div>
      </div>
    </div>
  </div><div className="pv3-calendar-area">
      <Calendar beats={beats} ids={view.ids} jobs={view.jobs} active={active} today={today} cover={cover}
        assign={date => customSchedule({ date })} select={choose} />
      <div className="pv3-calendar-foot">
        <span className="pv3-calendar-hint">Click moves the active beat · Right-click selects</span>
        <button type="button" className="pv3-ghost pv3-expand-calendar" onClick={() => setOverlay("calendar")}>
          Expand calendar
          <Icon name="expand" size={16} />
        </button>
      </div>
    </div></div>;
  return <div className="pv3-specimen" data-variant="v3" data-embedded hidden={hidden} role="dialog" aria-modal
    aria-label="Upload to YouTube">
    <div className="pv3-stack">
      <nav className="pv3-step-pill" aria-label="Publisher steps">
        <span className="pv3-step-indicator" style={{ transform: "translateX(" + step * 100 + "%)" }} />
        {steps.map((s, i) => <button type="button" key={s} aria-current={step === i ? "step" : undefined}
          disabled={i > 0 && !ids.length} onClick={() => go(i)}>
          {s}
        </button>)}
      </nav>
      <section className="pv3-panel" aria-label="YouTube Publisher">
        <div className="pv3-close"><Round label="Close Publisher" icon="close" onClick={onClose} /></div>
        {step === 0 ? <div className="pv3-selection-stage">
          <h1>
            {ids.length} {ids.length === 1 ? "beat" : "beats"} selected
          </h1>{ids.length > 0 ? <CoverFlow beats={beats} ids={ids} choose={i => {
            choose(i);
            go(1);
          }} cover={cover} /> : <p>Select some beats to continue.</p>}
          <div className="pv3-selection-footer">
            <button type="button" onClick={() => { setSearch(""); setOverlay("selection"); }}>Edit selection</button>
            <button type="button" className="pv3-primary" disabled={!ids.length} onClick={() => go(1)}>
              <span>Continue</span>
              <Icon name="chevron" size={16} />
            </button>
          </div>
        </div> : <div className="pv3-content">
          {list}<div className="pv3-work"><div className="pv3-work-header">
            {header}
          </div><div key={step} className="pv3-step-content">
              {step === 1 ? <div className="pv3-visual-grid">{sources}{preview}</div> : step === 2 ? metadata : scheduling}
            </div>
            <footer className="pv3-footer">
              <Round label="Back" icon="back" onClick={() => go(step - 1)} />
              <span className="pv3-footer-message" role="status"
                data-alert={step === 1 && coverAlert && missing.length > 0
                  || isSchedule && connected && !problem && repeatAsked && repeats.length > 0
                  || undefined}>
                {presetError || message || (step === 1 && coverAlert && missing.length ? coverNotice : isSchedule ? scheduleStatus : "")}
                {!presetError && message.startsWith("Applied") && undo.current
                  && <button type="button" className="pv3-ghost pv3-undo"
                    onClick={() => {
                      if (undo.current) setJobs(undo.current);
                      undo.current = null;
                      setMessage("Reverted");
                    }}>
                    Undo
                  </button>}
              </span>
              <button type="button" className="pv3-primary" disabled={isSchedule && (!connected || problem !== null)}
                onClick={() => isSchedule ? publish() : go(step + 1)}>
                <span>{isSchedule ? "Generate & Upload" : "Continue"}</span>
                {!isSchedule && <Icon name="chevron" size={16} />}
              </button>
            </footer></div>
        </div>}
      </section>
    </div>
    {overlay && <Layer
      title={overlay === "selection"
        ? "Edit selection"
        : overlay === "description"
          ? "Description · " + beats[active].title
          : overlay === "calendar"
            ? "Release calendar"
            : overlay === "save"
              ? "Save preset"
              : overlay === "rename" ? "Rename preset" : overlay === "run" ? "Publishing" : "Preview · " + beats[active].title}
      close={overlay === "run" && queue.running ? onCancel : closeLayer}>
      {overlay === "selection"
        ? <>{picker}<button className="pv3-primary" type="button" onClick={closeLayer}>Done · {ids.length} selected</button></>
        : overlay === "description"
          ? <>
            <TokenEditor examples={variableExamples} label="Video description" value={current.description}
              onChange={description => patch({ description })} multiline expanded />
            <button type="button" className="pv3-primary" onClick={closeLayer}>Done</button>
          </>
          : overlay === "calendar"
            ? <>
              <Calendar beats={beats} ids={ids} jobs={jobs} active={active} today={today} cover={cover}
                assign={date => customSchedule({ date })} select={choose} large />
              <button type="button" className="pv3-primary" onClick={closeLayer}>Done</button>
            </>
            : (overlay === "save" || overlay === "rename")
              ? <>
                <label className="pv3-input-label">
                  Preset name
                  <input autoFocus value={presetName} onChange={e => setPresetName(e.target.value)} />
                </label>
                <button type="button" className="pv3-primary" disabled={!presetName.trim()}
                  onClick={overlay === "rename" ? renamePreset : savePreset}>
                  {overlay === "rename" ? "Rename" : "Save"}
                </button>
              </>
              : overlay === "run"
                ? run
                : <div className="pv3-expanded-preview"><img src={shownVisual ?? cover(active)} alt={beats[active].title} /></div>}
    </Layer>}
  </div>;
}
