// /copyright, always; and /store-terms, only where the store is on: until then the visit finds nothing there, and no other page links to it. The Store
// Terms are the very text the producer signs (the server keeps its hash), read from there and not copied.
import { useEffect, useState } from "react";
import { MarkdownText } from "../../../components/MarkdownText";
import { PublicProfileUnavailable } from "../../../app/PublicProfileUnavailable";
import { storeClient } from "../../store/storeClient";
import storeTerms from "../../../../cloud-server/store/store-terms-v3.en.md?raw";
import copyrightPolicy from "./copyright.en.md?raw";
import { LegalLayout } from "./LegalPage";

/** A text as its page needs it: without the notes of its draft nor the lines meant for other screens. */
function LegalText({ source }: { source: string }) {
  const text = source.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n## Texts for the screens")[0].replace(/\n---\s*$/, "")
    .replace("{{publication_date}}", "December 24, 2026").trim();
  const [, title, updated, body] = /^# (.+)\n+(Last updated: .+)\n([\s\S]*)$/.exec(text)!;
  return <LegalLayout title={title} updated={updated}><MarkdownText text={body} titles={1} /></LegalLayout>;
}

export const CopyrightPage = () => <LegalText source={copyrightPolicy} />;

export function StoreTermsPage() {
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => { let here = true; void storeClient.isOpen().then(is => { if (here) setOpen(is); }); return () => { here = false; }; }, []);
  if (open === null) return <main aria-busy="true" aria-label="Loading BeatGaler" />;
  return open ? <LegalText source={storeTerms} /> : <PublicProfileUnavailable />;
}
