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
  if (!target) { close(); return null; }
  return <VisitorReportObject target={target} subject={{ title: "Report this beat" }} onClose={close} />;
}
