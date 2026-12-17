import { useEffect, useState } from "react";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import { createShareApi } from "../../share/shareApi";
import { createShareMedia } from "../../share/shareMedia";
import { createShareTransport } from "../../share/shareTransport";
import { WebTransportWorkerClient } from "../cloud/webTransportWorkerClient";
import VisitorReportObject from "./VisitorReportObject";

/** `/report#door=<doorToken>&beat=<beatId>`: the report opened from a share page. The fragment stays in the browser. */
export function readReportTarget(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const doorToken = params.get("door"), beatId = params.get("beat");
  return doorToken && beatId ? { kind: "BEAT" as const, doorToken, beatId } : null;
}

function useReportArtwork(doorToken: string | undefined, beatId: string | undefined) {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    if (!doorToken || !beatId) return;
    const request = new AbortController();
    const api = createShareApi({ token: doorToken });
    const transport = createShareTransport({ api, runtime: new WebTransportWorkerClient(undefined, { visitor: true }) });
    const media = createShareMedia({ api, transport });
    void media.artworkUrl(beatId, request.signal).then(url => {
      if (!request.signal.aborted) setImage(url);
    }).catch(() => {}).finally(() => transport.close());
    return () => { request.abort(); media.close(); void transport.close(); };
  }, [doorToken, beatId]);
  return image;
}

export default function ReportPage() {
  const target = readReportTarget(window.location.hash);
  const close = () => { window.location.assign("/"); };
  const params = new URLSearchParams(window.location.hash.slice(1));
  const cover = params.get("cover");
  const blob = cover?.startsWith(`blob:${window.location.origin}/`) ? cover : undefined;
  const pending = !blob && params.get("artwork") === "1";
  const loaded = useReportArtwork(pending ? target?.doorToken : undefined, target?.beatId);
  if (!target) return <main className="bg-root bg-public-note" data-public-page-ready="true">
    <h1>This link isn't available.</h1><a className="bg-btn" href="/">Back to BeatGaler</a>
  </main>;
  const title = params.get("title")?.trim().slice(0, 200);
  const image = blob ?? loaded ?? (title && getProceduralBeatBackgroundDataUrl(target.beatId));
  const subject = { title: title || "Report this beat", note: params.get("by")?.trim().slice(0, 100) || undefined, image };
  return <main data-public-page-ready="true"><VisitorReportObject target={target} subject={subject} onClose={close} /></main>;
}
