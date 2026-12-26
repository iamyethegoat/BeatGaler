// The plan being prepared: which beats, in what order, what each video says, when it goes out and which image it is made from.
import { useEffect, useRef, useState } from "react";
import { chronological, followsInterval, initialJobs, localDay, spreadEvery, type BeatJob } from "../publishPlan";
import type { PublisherViewBeat } from "./publisherParts";

export function usePublishPlan(beats: readonly PublisherViewBeat[], today: string) {
  const [ids, setIds] = useState(() => beats.map((_, i) => i));
  const [active, setActive] = useState(0);
  const [jobs, setJobs] = useState(() => initialJobs(beats, localDay(new Date())));
  /** Days between one beat and the next; null: each beat has its own date. */
  const [interval, setIntervalDays] = useState<number | null>(1);
  const lastInterval = useRef(1);
  // The image chosen for a beat instead of its cover, with the address that shows it.
  const [images, setImages] = useState<Record<number, { file: Blob; url: string }>>({});
  const imagesRef = useRef(images);
  imagesRef.current = images;
  useEffect(() => () => { for (const image of Object.values(imagesRef.current)) URL.revokeObjectURL(image.url); }, []);

  const current = jobs[active];
  const patch = (value: Partial<BeatJob>) => setJobs(prev => prev.map((job, i) => i === active ? { ...job, ...value } : job));
  /** Every beat `days` after the one before (what is written in the wheel; anything else is ignored). */
  const repeatEvery = (days: string) => {
    const n = Number(days);
    if (!Number.isFinite(n) || n < 1 || !ids.length) return;
    const safe = Math.max(1, Math.min(365, Math.trunc(n)));
    if (interval === safe) return;
    lastInterval.current = safe;
    setIntervalDays(safe);
    setJobs(prev => spreadEvery(prev, ids, safe));
  };
  useEffect(() => {
    if (interval !== null && ids.length >= 2 && !followsInterval(jobs, ids, interval)) setIntervalDays(null);
  }, [ids, jobs, interval]);
  /** The active beat goes out on that day or at that time. */
  const moveTo = (value: Partial<Pick<BeatJob, "date" | "time">>) => {
    // No day before today can be chosen.
    if (value.date !== undefined && value.date < today) value = { ...value, date: today };
    if ((value.date === undefined || value.date === current.date) && (value.time === undefined || value.time === current.time)) return;
    const next = jobs.map((job, i) => i === active ? { ...job, ...value } : job);
    setJobs(next);
    setIds(chronological(ids, next));
    setIntervalDays(null);
  };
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
  /** What the video of a beat is made from: the image chosen for it, or its own cover. Null while it has neither. */
  const visual = (i: number) => images[i]?.url ?? (beats[i].hasCover ? beats[i].cover : null);

  return {
    ids, setIds, active, setActive, jobs, setJobs, current, patch, moveTo, images, setImage, visual,
    interval, repeatEvery, repeatAgain: () => repeatEvery(String(lastInterval.current)), useOwnDates: () => setIntervalDays(null),
  };
}
export type PublishPlan = ReturnType<typeof usePublishPlan>;
