// The window for a whole folder of beats: one thing at a time, few words. It is the size of «Add beat» and never grows.
// While it uploads it can be put away; a pill in the corner says how it goes and brings it back.
import { useEffect, useState, type ReactNode } from "react";
import { Button, Close, GlassObject, Icon, Row, Switch } from "../../../design-system/components";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { roomFor, type BulkImport, type BulkLimits, type BulkState } from "./bulkImport";
import "./bulk.css";

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const progress = (state: BulkState) => `${Math.min(state.settled + 1, state.beats.length).toLocaleString("en-US")} of ${state.beats.length.toLocaleString("en-US")}`;

type Shelf = "beats" | "leftOut" | "notes";

export function BulkWindow({ bulk, state, limits, lifted, onChooseFolder, onUpgrade }: {
  bulk: BulkImport; state: BulkState; limits: BulkLimits | null; /** The playbar or the selection bar is showing. */ lifted: boolean; onChooseFolder: () => void; onUpgrade: (() => void) | null;
}) {
  const [shelf, setShelf] = useState<Shelf | null>(null);
  useEffect(() => { setShelf(null); }, [state.phase]);
  // Closing the tab would cut the upload: the browser asks first.
  const uploading = state.phase === "uploading";
  useEffect(() => {
    if (!uploading) return;
    const ask = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [uploading]);

  if (state.phase === "idle") return null;
  if (!state.open) return (
    <div className="bg-root bgu-pill" data-lifted={lifted ? "" : undefined}>
      <Button float icon={uploading ? undefined : "check"} onClick={bulk.show}>
        {uploading ? <><i className="bgu-pill-dot" aria-hidden="true" />Uploading {progress(state)}</> : `${count(state.added, "beat")} added`}
      </Button>
    </div>
  );

  const { fits, free } = roomFor(state, limits);
  const total = state.beats.length;
  const silentProjects = limits?.projects === false && state.beats.some((beat) => beat.project || beat.stems.length);
  const choose = (primary: boolean) => <Button size={48} variant={primary ? "primary" : "normal"} onClick={state.picked ? bulk.hide : onChooseFolder}>{state.picked ? "Close" : "Choose another folder"}</Button>;
  const link = (to: Shelf, text: string) => <button type="button" className="bg-row bgu-link" data-hover="" onClick={() => setShelf(to)}><span className="bg-row-text"><b>{text}</b></span><Icon name="back" /></button>;

  let body;
  if (shelf) {
    const title = shelf === "beats" ? count(total, "beat") : shelf === "leftOut" ? "Left out" : "Good to know";
    body = <>
      <header className="bgu-head"><Button icon="back" size={36} label="Back" onClick={() => setShelf(null)} /><h2 id="bulk-title">{title}</h2></header>
      <div className="bg-list bgu-shelf">
        {shelf === "beats" && state.beats.map((beat) => <Row key={beat.id} title={beat.name} end={<Close variant="bare" size={36} label={`Leave out ${beat.name}`} onClick={() => bulk.remove(beat.id)} />} />)}
        {shelf === "leftOut" && state.leftOut.map((item) => <Row key={item.id} title={item.name} note={item.why} end={item.beat && <Button size={36} aria-label={`Add ${item.name}`} onClick={() => bulk.include(item.id)}>Add</Button>} />)}
        {shelf === "notes" && state.notes.map((note) => <Row key={`${note.id}\n${note.why}`} wrap title={note.name} note={note.why} />)}
      </div>
    </>;
  } else if (state.phase === "reading") {
    body = <Stage title="Looking for your beats…" busy />;
  } else if (state.error) {
    body = <Stage title="Something went wrong" text={state.error}>{choose(true)}</Stage>;
  } else if (state.phase === "ready") {
    const links = <div className="bg-list">
      {total > 0 && fits && !state.picked && <Row hover={false} title="Find BPM and key" end={<Switch label="Find BPM and key" checked={state.detect} onChange={bulk.setDetect} />} />}
      {total > 0 && link("beats", "See the beats")}
      {state.leftOut.length > 0 && link("leftOut", `We left out ${count(state.leftOut.length, "file")}`)}
    </div>;
    if (!total) body = <Stage title="No new beats here" text={state.picked ? "They’re already in your library." : "Choose a folder with MP3 or WAV files."} links={state.leftOut.length > 0 && links}>{choose(true)}</Stage>;
    else if (!fits) body = (
      <Stage title="Not enough space" text={`${state.picked ? "You chose" : "This folder has"} ${count(total, "beat")}. ${free ? `You have room for ${free.toLocaleString("en-US")}.` : "Your library is full."}`} links={links}>
        {onUpgrade && <Button size={48} variant="primary" onClick={onUpgrade}>Upgrade</Button>}{choose(!onUpgrade)}
      </Stage>
    );
    else body = (
      <Stage title={count(total, "beat")} text={silentProjects ? "Your plan doesn’t include projects, so only the audio will be added." : "Ready to add to your library."} links={links}>
        <Button size={48} variant="primary" onClick={() => void bulk.start()}>Add</Button>
      </Stage>
    );
  } else if (uploading) {
    // «Stop» is in the corner across the window: where «Add» was there is only something harmless, so a second click stops nothing.
    body = <>
      <Button className="bgu-stop" variant="danger" size={36} disabled={state.stopping} onClick={bulk.stop}>{state.stopping ? "Stopping…" : "Stop"}</Button>
      <Stage title={progress(state)} text={state.stopping ? "Finishing the beats on their way…" : "Don’t close BeatGaler or your browser."} bar={state.settled / total}>
        <Button size={48} variant="primary" onClick={bulk.hide}>Keep browsing</Button>
      </Stage>
    </>;
  } else {
    const missing = state.remaining.length;
    body = (
      <Stage title={state.full ? "Not enough space" : `${count(state.added, "beat")} added`} text={missing ? `${state.full ? `${count(state.added, "beat")} added. ` : ""}${count(missing, "beat")} not added.` : state.listening ? "Keep BeatGaler open while we find their BPM and key." : "They’re in your library."}
        links={state.notes.length > 0 && <div className="bg-list">{link("notes", missing ? "See why" : `Good to know: ${state.notes.length.toLocaleString("en-US")}`)}</div>}>
        {state.full && onUpgrade ? <Button size={48} variant="primary" onClick={onUpgrade}>Upgrade</Button> : null}
        {missing > 0 && <Button size={48} variant={state.full && onUpgrade ? "normal" : "primary"} onClick={() => void bulk.start()}>Try again</Button>}
        {!missing && <Button size={48} variant="primary" onClick={bulk.hide}>Done</Button>}
      </Stage>
    );
  }
  // A click outside never throws away what was found or stops anything by mistake: only the X closes.
  return (
    <ObjectLayer kind="add" onClose={bulk.hide} dismissable={uploading}>
      <GlassObject size="small" onClose={bulk.hide} labelledBy="bulk-title"><div className="bgu" data-testid="bulk-window">{body}</div></GlassObject>
    </ObjectLayer>
  );
}

/** Every step has the same skeleton: a big line, a small one, and what can be done, always in the same place. */
function Stage({ title, text, busy, bar, links, children }: { title: string; text?: string; busy?: boolean; bar?: number; links?: ReactNode; children?: ReactNode }) {
  return <>
    <div className="bgu-say" role="status">
      <h2 id="bulk-title">{title}</h2>
      {text && <p>{text}</p>}
      {(busy || bar !== undefined) && <div className="bgu-bar" data-busy={busy ? "" : undefined} role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={bar === undefined ? undefined : Math.round(bar * 100)}><i style={bar === undefined ? undefined : { width: `${bar * 100}%` }} /></div>}
    </div>
    {links}
    {children && <div className="bgu-do">{children}</div>}
  </>;
}
