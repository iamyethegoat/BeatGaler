// Ola 6 · Cowork — the page of an invite link (/collab#<token>; GLOSSARY «Enlace para colaborar»). Signing in comes first: the link
// serves the first account that accepts it. Then what it opens: whose, which beat or folder and what you can do there; «Accept» makes the
// two of you friends, starts the collaboration and lands in the Gallery, where the item now is. A link that is unknown, used, expired,
// cancelled, your own or blocked is one neutral state. The token stays in the fragment and travels only in request bodies.
import "./cowork.css";
import "../../../components/objects.css";
import { useEffect, useMemo, useState } from "react";
import AuthExperienceGate from "../../auth/AuthExperienceGate";
import { Button, GlassObject, Icon, List, Overlay, Row } from "../../../design-system/components";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { createCatalogCoworkApi, type CatalogCoworkApi, type CoworkLinkPreview } from "../../library/catalog/catalogCoworkApi";
import { userAvatar } from "../userAvatar";
import { coworkGalleryLocation } from "./coworkOpen";
import { codeOf } from "../../../lib/errorCode";
import { COWORK_CAN, COWORK_FOLDER_LATER, coworkErrorText } from "./coworkText";

const toGallery = (path = "/gallery") => window.location.replace(path);
const tokenOf = (hash: string) => { try { return decodeURIComponent(hash.replace(/^#/, "")).trim(); } catch { return ""; } };
/** The guest never sends a command of their own library here: accepting names the owner's (from the preview). */
const guestApi = () => createCatalogCoworkApi({ headers: () => { throw new Error("no own library on the link page"); } });

type View = { kind: "loading" } | { kind: "unavailable" } | { kind: "failed"; text: string } | { kind: "preview"; preview: CoworkLinkPreview };

export function CollabPrompt({ api: given, token = tokenOf(window.location.hash), go = toGallery }: { api?: CatalogCoworkApi; token?: string; go?: (path?: string) => void }) {
  const api = useMemo(() => given ?? guestApi(), [given]);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [reads, setReads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [key] = useState(defaultIdempotencyKey);
  useEffect(() => {
    if (!token) { setView({ kind: "unavailable" }); return; }
    const controller = new AbortController();
    setView({ kind: "loading" });
    api.previewLink(token, controller.signal).then((preview) => setView({ kind: "preview", preview }), (e) => {
      if (controller.signal.aborted) return;
      setView(codeOf(e) === "NOT_FOUND" ? { kind: "unavailable" } : { kind: "failed", text: coworkErrorText(e) });
    });
    return () => controller.abort();
  }, [api, token, reads]);

  const accept = async (preview: CoworkLinkPreview) => {
    if (preview.grantId) { go(coworkGalleryLocation(preview.grantId)); return; }
    setBusy(true);
    setError("");
    try {
      const done = await api.acceptLink(preview, token, key);
      go(coworkGalleryLocation(done.grantId));
    } catch (e) {
      if (codeOf(e) === "NOT_FOUND") setView({ kind: "unavailable" });
      else setError(coworkErrorText(e));
      setBusy(false);
    }
  };

  const close = () => go();
  if (view.kind === "loading") return <GlassObject size="small" title="Invite to collaborate" onClose={close}><p className="bgo-note" role="status">Opening the invitation…</p></GlassObject>;
  if (view.kind === "unavailable") return <GlassObject size="small" title="This link isn't available" onClose={close}>
    <p className="bgo-note" data-align="left">It may have expired, been used by someone else or been cancelled. Ask for a new invite link.</p>
    <Button className="bgo-wide" variant="primary" size={48} onClick={close}>Open your gallery</Button>
  </GlassObject>;
  if (view.kind === "failed") return <GlassObject size="small" title="Invite to collaborate" onClose={close}>
    <div className="bgc-alert" role="alert">{view.text}</div>
    <Button className="bgo-wide" size={48} onClick={() => setReads((n) => n + 1)}>Try again</Button>
  </GlassObject>;
  const { preview } = view;
  const owner = preview.owner ?? null;
  const ownerName = owner ? owner.displayName || owner.handle : "A producer";
  const folder = preview.target === "FOLDER";
  return (
    <GlassObject size="small" title="Invite to collaborate" onClose={close}>
      <List style={{ marginBottom: 12 }}>
        <Row hover={false} image={owner ? userAvatar(owner) : null} round title={<span style={{ fontWeight: 500 }}><b>{ownerName}</b> invited you to <b>{preview.name}</b></span>}
          note={folder ? "A folder · everything in it, now and later" : "A beat"} />
      </List>
      <div className="bgc-can">
        <span>You'll be able to</span>
        <ul>
          {COWORK_CAN.map((line) => <li key={line}><Icon name="check" />{line}</li>)}
          {folder && <li><Icon name="check" /><b>{COWORK_FOLDER_LATER}</b></li>}
        </ul>
      </div>
      {error && <div className="bgc-alert" role="alert">{error}</div>}
      <Button className="bgo-wide" variant="primary" size={48} disabled={busy} onClick={() => void accept(preview)}>
        {preview.grantId ? "Open in your gallery" : busy ? "Accepting…" : "Accept"}
      </Button>
      <p className="bgo-note">{preview.grantId ? "You're already collaborating on it."
        : `${preview.alreadyFriends ? "" : `Accepting makes you and ${ownerName} friends. `}It stays in ${ownerName}'s library and shows up in your gallery.`}</p>
    </GlassObject>
  );
}

export default function CollabPage() {
  return <AuthExperienceGate onClose={() => toGallery()}>
    <div className="bg-root" data-public-page-ready="true"><Overlay onClose={() => toGallery()}><CollabPrompt /></Overlay></div>
  </AuthExperienceGate>;
}
