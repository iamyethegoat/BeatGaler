// The Publisher: a fixed layer over the Gallery with four steps (Beats, Visual, Metadata, Publish). It presents and edits the plan;
// generating and uploading happen outside. The plan is in usePublishPlan, each step in its own file, and the windows over it at the end.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { beatsOf } from "../../../lib/words";
import "./publisher-v3.css";
import { localDay, publishTiming, videoDetails, type BeatJob, type BeatMetadata } from "../publishPlan";
import type { PublishItem, PublishQueueSnapshot } from "../publishQueue";
import { BeatList } from "./BeatList";
import { BeatPicker } from "./BeatPicker";
import { CoverFlow } from "./CoverFlow";
import { MetadataStep } from "./MetadataStep";
import { facts, Layer, Round, SCHEDULE_STEP, type PublisherViewBeat } from "./publisherParts";
import { Icon, TokenEditor } from "./PublisherV3Controls";
import { PublishRun } from "./PublishRun";
import { publishStatus } from "./publishStatus";
import { ReleaseCalendar } from "./ReleaseCalendar";
import { ScheduleStep } from "./ScheduleStep";
import { usePublishPlan } from "./usePublishPlan";
import { useScheduleDrag } from "./useScheduleDrag";
import { VisualStep } from "./VisualStep";

type Overlay = "selection" | "preview" | "description" | "calendar" | "save" | "rename" | "run";
const STEPS = ["Beats", "Visual", "Metadata", "Publish"];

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

/** The clock the dates are judged by. It keeps moving while the Publisher stays open. */
function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 20000);
    return () => window.clearInterval(t);
  }, []);
  return [now, setNow] as const;
}
/** The page behind does not scroll while the Publisher is open. */
function useStillPage() {
  useEffect(() => {
    const root = document.documentElement, before = root.style.overflow;
    root.style.overflow = "hidden";
    return () => { root.style.overflow = before; };
  }, []);
}
function PresetNameForm({ initial, submit, onSubmit }: { initial: string; submit: string; onSubmit: (name: string) => void }) {
  const [name, setName] = useState(initial);
  return <>
    <label className="pv3-input-label">
      Preset name
      <input autoFocus value={name} onChange={e => setName(e.target.value)} />
    </label>
    <button type="button" className="pv3-primary" disabled={!name.trim()} onClick={() => onSubmit(name.trim())}>{submit}</button>
  </>;
}

export default function PublisherV3(props: PublisherV3Props) {
  const { beats, username, presets, presetError, onPresets, publishedBefore, hidden, queue, onClose } = props;
  useStillPage();
  const [now, setNow] = useClock();
  const today = localDay(now);
  const [step, setStep] = useState(0);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [message, setMessage] = useState("");
  /** The jobs before «Apply to all», while it can be undone. */
  const undo = useRef<BeatJob[] | null>(null);
  const plan = usePublishPlan(beats, today);
  const { ids, active, setActive, jobs, setJobs, current, patch } = plan;
  const choose = (i: number) => { setActive(i); setMessage(""); };
  const sorting = useScheduleDrag({ plan, step, onGrab: choose });
  const beat = beats[active];
  const examples = { title: beat.title, bpm: beat.bpm, key: beat.key, username: username ? "@" + username : "" };
  useEffect(() => {
    if (!message) return;
    const t = window.setTimeout(() => { setMessage(""); undo.current = null; }, message.startsWith("Applied") ? 6000 : 2000);
    return () => window.clearTimeout(t);
  }, [message]);

  const { missing, coverNotice, problem, repeats, repeatNotice, ready } = publishStatus({ beats, plan, now, publishedBefore, username });
  /** «Continue» was pressed in Visual with beats that have nothing to make their video from. */
  const [coverAlert, setCoverAlert] = useState(false);
  // Beats already published once: the first press says so, the second publishes them anyway.
  const [repeatAsked, setRepeatAsked] = useState(false);
  useEffect(() => setRepeatAsked(false), [ids]);
  const connected = queue.channel !== null;
  const scheduling = step === SCHEDULE_STEP;
  const askingRepeat = repeatAsked && repeats.length > 0;
  const askingCover = step === 1 && coverAlert && missing.length > 0;
  const connectFirst = queue.remembered ? "Reconnect your channel to upload" : "Add a channel to upload";
  const scheduleStatus = queue.error ?? problem ?? (!connected ? connectFirst : askingRepeat ? repeatNotice : ready);
  const stepStatus = askingCover ? coverNotice : scheduling ? scheduleStatus : "";

  const closeLayer = () => setOverlay(null);
  const go = (n: number) => {
    if (n > 0 && !ids.length) return;
    const to = Math.max(0, Math.min(STEPS.length - 1, n));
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
  const publish = () => {
    // Judged again at the moment of publishing: a date may have passed since the last look at the clock.
    const moment = new Date();
    if (ids.some(i => publishTiming(jobs[i], moment) === "expired")) { setNow(moment); return; }
    if (repeats.length && !repeatAsked) { setRepeatAsked(true); return; }
    props.onPublish(ids.map(i => ({
      beatId: beats[i].id, image: plan.images[i]?.file ?? null, details: videoDetails(jobs[i], beats[i], username, moment.getTime())
    })));
    setOverlay("run");
  };
  const applyToAll = () => {
    const { title, description, tags, preset } = current;
    undo.current = jobs;
    setJobs(prev => prev.map((job, i) => ids.includes(i) ? { ...job, title, description, tags, preset } : job));
    setMessage("Applied to " + ids.length + " beats");
  };
  const undoApply = () => {
    if (undo.current) setJobs(undo.current);
    undo.current = null;
    setMessage("Reverted");
  };
  const savePreset = (name: string) => {
    const data = { title: current.title, description: current.description, tags: current.tags, preset: name };
    onPresets({ ...presets, [name]: data });
    patch(data);
    closeLayer();
    setMessage("Preset saved");
  };
  const renamePreset = (name: string) => {
    const previous = current.preset;
    if (!previous || !presets[previous] || name === previous) { closeLayer(); return; }
    if (presets[name]) { setMessage("Preset name already exists"); return; }
    const next = { ...presets, [name]: { ...presets[previous], preset: name } };
    delete next[previous];
    onPresets(next);
    setJobs(prev => prev.map(job => job.preset === previous ? { ...job, preset: name } : job));
    closeLayer();
    setMessage("Preset renamed");
  };

  const windows: Record<Overlay, () => { title: string; body: ReactNode }> = {
    selection: () => ({
      title: "Edit selection",
      body: <>
        <BeatPicker beats={beats} plan={plan} choose={choose} />
        <button className="pv3-primary" type="button" onClick={closeLayer}>Done · {ids.length} selected</button>
      </>,
    }),
    description: () => ({
      title: "Description · " + beat.title,
      body: <>
        <TokenEditor examples={examples} label="Video description" value={current.description}
          onChange={description => patch({ description })} multiline expanded />
        <button type="button" className="pv3-primary" onClick={closeLayer}>Done</button>
      </>,
    }),
    calendar: () => ({
      title: "Release calendar",
      body: <>
        <ReleaseCalendar beats={beats} ids={ids} jobs={jobs} active={active} today={today}
          assign={date => plan.moveTo({ date })} select={choose} large />
        <button type="button" className="pv3-primary" onClick={closeLayer}>Done</button>
      </>,
    }),
    save: () => ({ title: "Save preset", body: <PresetNameForm initial={current.preset} submit="Save" onSubmit={savePreset} /> }),
    rename: () => ({ title: "Rename preset", body: <PresetNameForm initial={current.preset} submit="Rename" onSubmit={renamePreset} /> }),
    run: () => ({
      title: "Publishing",
      body: <PublishRun beats={beats} plan={plan} queue={queue} now={now} planRefusal={props.planRefusal} problem={problem}
        onCancel={props.onCancel} onConnect={props.onConnect} onRetry={publish} onSeePlans={props.onSeePlans}
        onHide={closeLayer} onDone={onClose} />,
    }),
    preview: () => ({
      title: "Preview · " + beat.title,
      body: <div className="pv3-expanded-preview"><img src={plan.visual(active) ?? beat.cover} alt={beat.title} /></div>,
    }),
  };
  const open = overlay && windows[overlay]();

  return <div className="pv3-specimen" data-variant="v3" data-embedded hidden={hidden} role="dialog" aria-modal
    aria-label="Upload to YouTube">
    <div className="pv3-stack">
      <nav className="pv3-step-pill" aria-label="Publisher steps">
        <span className="pv3-step-indicator" style={{ transform: `translateX(${step * 100}%)` }} />
        {STEPS.map((name, i) => (
          <button type="button" key={name} aria-current={step === i ? "step" : undefined} disabled={i > 0 && !ids.length}
            onClick={() => go(i)}>{name}</button>
        ))}
      </nav>
      <section className="pv3-panel" aria-label="YouTube Publisher">
        <div className="pv3-close"><Round label="Close Publisher" icon="close" onClick={onClose} /></div>
        {step === 0 ? <div className="pv3-selection-stage">
          <h1>{beatsOf(ids.length)} selected</h1>
          {ids.length > 0
            ? <CoverFlow beats={beats} ids={ids} choose={i => { choose(i); go(1); }} />
            : <p>Select some beats to continue.</p>}
          <div className="pv3-selection-footer">
            <button type="button" onClick={() => setOverlay("selection")}>Edit selection</button>
            <button type="button" className="pv3-primary" disabled={!ids.length} onClick={() => go(1)}>
              <span>Continue</span>
              <Icon name="chevron" size={16} />
            </button>
          </div>
        </div> : <div className="pv3-content">
          <BeatList beats={beats} plan={plan} sorting={sorting} step={step} choose={choose} />
          <div className="pv3-work">
            <div className="pv3-work-header">
              <div className="pv3-active-beat">
                <img src={beat.cover} alt="" />
                <div>
                  <h2>{beat.title}</h2>
                  <p>{[facts(beat), ids.indexOf(active) + 1 + " of " + ids.length].filter(Boolean).join(" · ")}</p>
                </div>
              </div>
            </div>
            <div key={step} className="pv3-step-content">
              {step === 1 && <VisualStep beat={beat} plan={plan} expanded={overlay === "preview"} onExpand={() => setOverlay("preview")} />}
              {step === 2 && <MetadataStep plan={plan} presets={presets} examples={examples} onApplyToAll={applyToAll}
                onSavePreset={() => setOverlay("save")} onRenamePreset={() => setOverlay("rename")}
                onExpandDescription={() => setOverlay("description")} />}
              {scheduling && <ScheduleStep beats={beats} plan={plan} view={sorting.view} today={today} queue={queue}
                onConnect={props.onConnect} onDisconnect={props.onDisconnect} choose={choose}
                onExpandCalendar={() => setOverlay("calendar")} />}
            </div>
            <footer className="pv3-footer">
              <Round label="Back" icon="back" onClick={() => go(step - 1)} />
              <span className="pv3-footer-message" role="status"
                data-alert={askingCover || scheduling && connected && !problem && askingRepeat || undefined}>
                {presetError || message || stepStatus}
                {!presetError && message.startsWith("Applied") && undo.current && (
                  <button type="button" className="pv3-ghost pv3-undo" onClick={undoApply}>Undo</button>
                )}
              </span>
              <button type="button" className="pv3-primary" disabled={scheduling && (!connected || problem !== null)}
                onClick={() => scheduling ? publish() : go(step + 1)}>
                <span>{scheduling ? "Generate & Upload" : "Continue"}</span>
                {!scheduling && <Icon name="chevron" size={16} />}
              </button>
            </footer>
          </div>
        </div>}
      </section>
    </div>
    {open && <Layer title={open.title} close={overlay === "run" && queue.running ? props.onCancel : closeLayer}>{open.body}</Layer>}
  </div>;
}
