import { useEffect, useRef, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { hasPossibleWebSession } from "../auth/webSessionBootstrap";
import { readWebCsrfToken } from "../../lib/webCsrfToken";
import { ReportObject, type ReportSubject } from "./ReportObject";
import { createReportApi, type ReportTarget } from "./reportApi";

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
  const [signedIn, setSignedIn] = useState(hasPossibleWebSession);
  const loginPending = useRef(false);
  const [loginRevision, setLoginRevision] = useState(0);
  useEffect(() => {
    function update() {
      const possible = hasPossibleWebSession();
      setSignedIn(possible);
      if (loginPending.current && possible) {
        loginPending.current = false;
        setLoginRevision((value) => value + 1);
      }
    }
    window.addEventListener("storage", update);
    window.addEventListener("focus", update);
    return () => { window.removeEventListener("storage", update); window.removeEventListener("focus", update); };
  }, []);

  return <ObjectLayer kind="share" onClose={onClose}>
    <ReportObject key={loginRevision} api={api} target={target} subject={subject} signedIn={signedIn}
      onLogin={(method) => {
        loginPending.current = true;
        window.open(method === "email" ? "/login?method=email" : "/login", "_blank", "noopener");
      }} onClose={onClose} />
  </ObjectLayer>;
}
