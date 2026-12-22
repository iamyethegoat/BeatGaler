// The Quick Pack object, ported as it is from Studio (Visual.tsx `QuickPack`, approved p22): a name, the beats with an X
// (while more than two are left: a pack has at least PACK_BEATS_MIN), Link expires and Create link; once created, the address with Copy, Open page and a note.
// A pack made from the server selection (Select All) takes the beats selected at that moment: its rows are the ones
// this page knows and they cannot be taken out here.
import { useRef, useState } from "react";
import { Button, Field, GlassObject, List, Row, Segmented, shortKey } from "../../design-system/components";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";
import type { Beat } from "../../types";
import { PACK_BEATS_MIN, type NewPack, type Pack, type PackExpiry, type PackSource, type SharesApi } from "./sharesApi";
import { packExpiryLine } from "./PacksRow";

const EXPIRES: Record<string, PackExpiry> = { "7 days": "7d", "30 days": "30d", Never: "never" };
type Problem = { text: string; plans: boolean };

function problemOf(error: unknown, planName: string | null): Problem {
  const plan = planName ?? "Your plan";
  if (error instanceof CatalogApiError && error.code === "PACK_LIMIT") return { text: `${plan} includes ${Number(error.detail.max)} Quick Packs.`, plans: true };
  if (error instanceof CatalogApiError && error.code === "PACK_BEATS_LIMIT") return { text: `${plan} includes ${Number(error.detail.max)} beats in a Quick Pack.`, plans: true };
  if (error instanceof CatalogApiError && error.code === "PACK_TOO_SMALL") return { text: `A Quick Pack needs at least ${PACK_BEATS_MIN} beats.`, plans: false };
  if (error instanceof CatalogApiError && error.code === "SELECTION_CONFLICT") return { text: "Your selection changed. Select the beats again.", plans: false };
  return { text: "Couldn't create the link. Try again.", plans: false };
}

export function QuickPackObject({ api, beats, selection, planName, onCreated, onCopy, onOpen, onSeePlans, onClose }: {
  api: SharesApi; beats: readonly Beat[]; /** Present when the pack is made from the server selection. */ selection?: { selectionId: string; selectionVersion: string } | null;
  planName: string | null; onCreated: (pack: Pack) => void; onCopy: (path: string) => void; onOpen: (pack: Pack) => void; onSeePlans: () => void; onClose: () => void;
}) {
  const [expires, setExpires] = useState("7 days");
  const [name, setName] = useState("Quick Pack");
  const [ids, setIds] = useState(() => beats.map((beat) => beat.id));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [pack, setPack] = useState<Pack | null>(null);
  // A retry of the same pack repeats its key: the server answers with the pack it already made.
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const title = name.trim();

  const create = async () => {
    const source: PackSource = selection ? { selection } : { beatIds: ids };
    const request: NewPack = { title, source, expires: EXPIRES[expires] };
    const body = JSON.stringify(request);
    if (attempt.current?.body !== body) attempt.current = { body, key: defaultIdempotencyKey() };
    setBusy(true); setProblem(null);
    try {
      const created = (await api.createPack({ ...request, idempotencyKey: attempt.current.key })).pack;
      setPack(created); onCreated(created);
    } catch (error) {
      setProblem(problemOf(error, planName));
    } finally {
      setBusy(false);
    }
  };

  if (pack) return (
    <GlassObject size="small" title={pack.title} onClose={onClose}>
      <div className="bgo-url"><span>{window.location.host}{pack.path}</span><Button size={36} onClick={() => onCopy(pack.path)}>Copy</Button></div>
      <Button className="bgo-wide" size={48} onClick={() => onOpen(pack)}>Open page</Button>
      <p className="bgo-note">Link ready · {packExpiryLine(pack)}. Find it later in Quick Packs.</p>
    </GlassObject>
  );
  const rows = beats.filter((beat) => selection || ids.includes(beat.id));
  return (
    <GlassObject size="small" title="Quick Pack" onClose={onClose}>
      <Field label="Pack name" value={name} onChange={setName} placeholder="Pack name" maxLength={80} style={{ width: "100%", marginBottom: 12 }} />
      <List style={{ maxHeight: 248, overflow: "auto" }}>{rows.map((beat) => <Row key={beat.id} image={beat.image_preview_base64 || beat.image_base64} title={beat.name} note={`${beat.bpm} BPM · ${shortKey(beat.key)}`}
        onRemove={!selection && ids.length > PACK_BEATS_MIN ? () => setIds((list) => list.filter((id) => id !== beat.id)) : undefined} />)}</List>
      <List style={{ marginTop: 12 }}>
        <Row hover={false} title="Link expires" end={<Segmented size={36} label="Link expires" options={Object.keys(EXPIRES)} value={expires} onChange={setExpires} />} />
      </List>
      {problem?.plans
        ? <Button className="bgo-wide" variant="primary" size={48} onClick={onSeePlans}>See plans</Button>
        : <Button className="bgo-wide" variant="primary" size={48} icon="link" disabled={busy || !title} onClick={() => { void create(); }}>Create link</Button>}
      <p className="bgo-note" role={problem ? "alert" : undefined}>{problem ? problem.text : "Private beats stay private. Only this link opens them."}</p>
    </GlassObject>
  );
}
