import { ObjectLayer } from "../components/ObjectLayer";
import { ReportObject, type ReportSubject } from "../features/moderation/ReportObject";
import type { ReportTarget, SubmitReport } from "../features/moderation/reportForm";

export default function ShareReport({ submit, target, subject, onClose }: {
  submit: SubmitReport; target: ReportTarget; subject: ReportSubject; onClose: () => void;
}) {
  return <ObjectLayer kind="share" onClose={onClose}>
    <ReportObject api={{ report: submit }} target={target} subject={subject} signedIn
      onLogin={method => window.open(method === "email" ? "/login?method=email" : "/login", "_blank", "noopener,noreferrer")}
      onClose={onClose} />
  </ObjectLayer>;
}
