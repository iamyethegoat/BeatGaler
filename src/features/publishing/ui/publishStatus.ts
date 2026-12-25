// What the Publisher says before publishing: what stops it, which beats were already published and which go out at once.
import { jobProblem, localDay, publishTiming } from "../publishPlan";
import { dateLabel, namesOf, type PublisherViewBeat } from "./publisherParts";
import type { PublishPlan } from "./usePublishPlan";

export function publishStatus({ beats, plan, now, publishedBefore, username }: {
  beats: readonly PublisherViewBeat[]; plan: PublishPlan; now: Date; publishedBefore: Readonly<Record<string, string>>; username: string;
}) {
  const { ids, jobs, visual } = plan;
  const names = (list: readonly number[]) => namesOf(beats, list);

  const missing = ids.filter(i => visual(i) === null);
  const coverNotice = missing.length === 1
    ? "Choose an image for " + names(missing) + " to continue"
    : missing.length + " beats need an image: " + names(missing);

  const expired = ids.filter(i => publishTiming(jobs[i], now) === "expired");
  const expiredNotice = expired.length ? "The date of " + names(expired) + " has passed. Choose a new date." : null;

  const repeats = ids.filter(i => publishedBefore[beats[i].id]);
  const repeated = repeats.length === 1
    ? " was already published on " + dateLabel(localDay(new Date(publishedBefore[beats[repeats[0]].id])))
    : " were already published";

  // A public beat whose time today has already gone by is published as soon as it is uploaded; the user is told before.
  const immediate = ids.filter(i => jobs[i].visibility === "Public" && publishTiming(jobs[i], now) === "now");
  const publishes = immediate.length === ids.length
    ? (ids.length === 1 ? "publishes" : "all publish")
    : names(immediate) + (immediate.length === 1 ? " publishes" : " publish");

  return {
    /** The beats with nothing to make their video from. */ missing, coverNotice,
    /** The first thing that stops the publication, in words for the user. */
    problem: (missing.length ? coverNotice : null) ?? expiredNotice
      ?? ids.map(i => jobProblem(jobs[i], beats[i], username)).find(Boolean) ?? null,
    /** The beats already published once. */ repeats,
    repeatNotice: names(repeats) + repeated + ". Press again to publish anyway.",
    ready: ids.length + (ids.length === 1 ? " beat ready" : " beats ready") + (immediate.length ? " · " + publishes + " right away" : ""),
  };
}
