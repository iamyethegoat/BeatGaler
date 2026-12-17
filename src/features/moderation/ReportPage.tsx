import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import VisitorReportObject from "./VisitorReportObject";

/** `/report#door=<doorToken>&beat=<beatId>`: the report opened from a share page. The fragment stays in the browser. */
export function readReportTarget(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const doorToken = params.get("door"), beatId = params.get("beat");
  return doorToken && beatId ? { kind: "BEAT" as const, doorToken, beatId } : null;
}

export default function ReportPage() {
  const target = readReportTarget(window.location.hash);
  const close = () => { window.location.assign("/"); };
  if (!target) return <main className="bg-root bg-public-note" data-public-page-ready="true">
    <h1>This link isn't available.</h1><a className="bg-btn" href="/">Back to BeatGaler</a>
  </main>;
  const params = new URLSearchParams(window.location.hash.slice(1));
  const cover = params.get("cover");
  const title = params.get("title")?.trim().slice(0, 200);
  const image = cover?.startsWith(`blob:${window.location.origin}/`) ? cover : title && getProceduralBeatBackgroundDataUrl(target.beatId);
  const subject = { title: title || "Report this beat", note: params.get("by")?.trim().slice(0, 100) || undefined, image };
  return <main data-public-page-ready="true"><VisitorReportObject target={target} subject={subject} onClose={close} /></main>;
}
