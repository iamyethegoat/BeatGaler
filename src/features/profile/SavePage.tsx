import { useState } from "react";
import AuthExperienceGate from "../auth/AuthExperienceGate";
import { Button, GlassObject, Overlay } from "../../design-system/components";
import { publicCopy } from "./publicCopy";
import { ClaimOrder } from "../store/orders/ClaimOrder";

function close() { window.location.replace("/gallery"); }

function SavePrompt() {
  const [save] = useState(publicCopy);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const params = new URLSearchParams(window.location.hash.slice(1));
  const doorToken = params.get("door"), ownerId = params.get("owner"), beatId = params.get("beat");
  const order = params.get("order");
  if (order) return <ClaimOrder token={order} onClose={close} />;
  if (!doorToken || !ownerId || !beatId) return <main className="bg-root bg-public-note" data-public-page-ready="true">This link isn't available.</main>;

  // Opening a URL alone must never mutate the signed-in account.
  return <div className="bg-root" data-public-page-ready="true"><Overlay onClose={close}>
    <GlassObject labelledBy="save-heading" onClose={close}>
      <h2 id="save-heading">Save a copy</h2>
      <p role="status">{notice || "Add this beat to your gallery?"}</p>
      {saved ? <Button variant="primary" onClick={close}>Open gallery</Button> :
        <Button variant="primary" icon="plus" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            const result = await save({ doorToken, ownerId, beatId }, next => setNotice(next?.text ?? ""));
            setSaved(result.status === "saved" || result.status === "already");
          } finally { setBusy(false); }
        }}>{busy ? "Saving…" : "Save a copy"}</Button>}
    </GlassObject>
  </Overlay></div>;
}

export default function SavePage() {
  return <AuthExperienceGate onClose={close}><SavePrompt /></AuthExperienceGate>;
}
