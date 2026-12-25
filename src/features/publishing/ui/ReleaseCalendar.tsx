// The month with the cover of each beat on its day: a click moves the active beat there, a right-click makes the beat of that day active.
import { useEffect, useState } from "react";
import type { BeatJob } from "../publishPlan";
import { dateLabel, Round, timeLabel, type PublisherViewBeat } from "./publisherParts";
import { FloatingMenu, Icon } from "./PublisherV3Controls";

const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

/** `assign`: puts the active beat on that day; `select`: makes another beat the active one. */
export function ReleaseCalendar({ beats, ids, jobs, active, today, assign, select, large = false }: {
  beats: readonly PublisherViewBeat[]; ids: number[]; jobs: BeatJob[]; active: number; today: string;
  assign: (date: string) => void; select: (id: number) => void; large?: boolean;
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
    <div className="pv3-calendar-grid">
      {WEEKDAYS.map(d => <span className="pv3-weekday" key={d}>{d}</span>)}
      {Array.from({ length: offset }, (_, i) => <span key={"empty" + i} />)}
      {Array.from({ length: days }, (_, i) => {
        const day = month + "-" + String(i + 1).padStart(2, "0");
        const assigned = ids.filter(id => jobs[id].date === day);
        const index = assigned.includes(active) ? active : assigned[0];
        const title = beats[active].title;
        const scheduled = assigned.map(id => beats[id].title + " (" + jobs[id].visibility + ")").join(", ");
        return <button className={"pv3-day " + (index === undefined ? "pv3-day-empty" : "pv3-day-art")} type="button" key={day}
          disabled={day < today} aria-pressed={jobs[active].date === day} onClick={() => assign(day)}
          onContextMenu={e => {
            e.preventDefault();
            if (assigned.length === 1) select(assigned[0]); else if (assigned.length > 1) setPick({ anchor: e.currentTarget, ids: assigned });
          }}
          title={dateLabel(day) + " · " + (scheduled ? scheduled + " · " : "") + "Click moves " + title + " here"
            + (scheduled ? " · Right-click selects" : "")}
          aria-label={"Move " + title + " to " + dateLabel(day)
            + (scheduled ? ". Scheduled: " + assigned.map(id => beats[id].title).join(", ") : "")}>
          {index === undefined
            ? <span className="pv3-day-number">{i + 1}</span>
            : <>
              <img src={beats[index].cover} alt="" />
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
