import { ObjectLayer } from "../components/ObjectLayer";
import { ReportObject, type ReportSubject } from "../features/moderation/ReportObject";
import type { ReportTarget, SubmitReport } from "../features/moderation/reportForm";
import { useVisitorLogin } from "../features/moderation/useVisitorLogin";

/** Report on a shared link: without a session the visitor logs in first (as on a public profile), before filling the form. */
export default function ShareReport({ submit, target, subject, onClose }: {
  submit: SubmitReport; target: ReportTarget; subject: ReportSubject; onClose: () => void;
}) {
  const login = useVisitorLogin();
  return <ObjectLayer kind="share" onClose={onClose}>
    <ReportObject key={login.revision} api={{ report: submit }} target={target} subject={subject} signedIn={login.signedIn}
      onLogin={login.onLogin} onClose={onClose} />
  </ObjectLayer>;
}
