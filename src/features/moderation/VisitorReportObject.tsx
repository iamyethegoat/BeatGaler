import { useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { readWebCsrfToken } from "../../lib/webCsrfToken";
import { ReportObject, type ReportSubject } from "./ReportObject";
import { createReportApi, type ReportTarget } from "./reportApi";
import { useVisitorLogin } from "./useVisitorLogin";

/** Loaded on demand from a public profile or share page. The target's door stays in the report body. */
export default function VisitorReportObject({ target, subject, onClose, fetchImpl }: {
  target: ReportTarget;
  subject: ReportSubject;
  onClose: () => void;
  fetchImpl?: typeof fetch;
}) {
  const [api] = useState(() => createReportApi({
    fetchImpl, token: () => null, csrf: readWebCsrfToken, baseUrl: () => "/beatgaler-api",
  }));
  const login = useVisitorLogin();

  return <ObjectLayer kind="share" onClose={onClose}>
    <ReportObject key={login.revision} api={api} target={target} subject={subject} signedIn={login.signedIn}
      onLogin={login.onLogin} onClose={onClose} />
  </ObjectLayer>;
}
