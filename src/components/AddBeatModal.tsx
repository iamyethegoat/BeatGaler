import { useEffect, useRef, useState } from "react";
import { Button, GlassObject, Icon, List, Row } from "../design-system/components";
import { ObjectLayer } from "./ObjectLayer";
import { appAlert } from "../lib/dialog";
import type { Beat } from "../types";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { platform } from "../platform";
import { beatNameLength } from "../lib/metadataValidation";
import type { PlatformImportCandidate } from "../platform/contracts";
import { pickAudioFiles } from "../platform/webImport";
import { usePhone } from "../lib/phone";

interface Props {
  onClose: () => void;
  /** `hydrated` (flujo web de un archivo): ID3 / WAV→MP3 listos; el catálogo los espera antes de importar. */
  onAdd: (beats: Beat[], hydrated?: Promise<Beat>[]) => void;
  onCandidateHydrated?: (beat: Beat) => void;
  existingBeats: Beat[];
  /** Si se define, el nombre del beat no puede superarlo (code points): se pide editarlo antes de subir. Sin definir = flujo actual sin cambios. */
  maxNameChars?: number;
  /** Archivo soltado (arrastrar y soltar): entra por el MISMO flujo que «Choose MP3 or WAV» (validación de nombre incluida). */
  initialFile?: File;
  /** Offers to add a whole folder. */
  onChooseFolder?: () => void;
}

export default function AddBeatModal({ onClose, onAdd, onCandidateHydrated, maxNameChars, initialFile, onChooseFolder }: Props) {
  const phone = usePhone();
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [pending, setPending] = useState<{ candidate: PlatformImportCandidate; draft: string } | null>(null);
  const handedOff = useRef(false);
  const acceptRef = useRef<((candidate: PlatformImportCandidate) => void) | null>(null);
  const initialStarted = useRef(false);
  useEffect(() => {
    if (!initialFile || initialStarted.current) return;
    initialStarted.current = true;
    setImporting(true);
    try { acceptRef.current?.(platform.importer.fromFile(initialFile)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setImporting(false); }
  }, [initialFile]);

  const finishCandidates = (candidates: PlatformImportCandidate[], beats = candidates.map(candidate => candidate.beat)) => {
    // Review opens while WAV conversion and metadata hydration run in the background.
    handedOff.current = true;
    onAdd(beats, candidates.map(candidate => candidate.hydrated));
    onClose();
    for (const candidate of candidates) void candidate.hydrated.then(onCandidateHydrated).catch(error => {
      if (platform.importer.fileForBeat(candidate.beat.id)) {
        void appAlert({ title: "Import failed", message: String(error), danger: true });
      }
    });
  };
  const finishCandidate = (candidate: PlatformImportCandidate, beat: Beat) => finishCandidates([candidate], [beat]);
  // Cancelar o cerrar con un candidato pendiente libera el archivo elegido (el original nunca se modifica).
  const closeModal = () => {
    if (pending && !handedOff.current) platform.importer.releaseBeat(pending.candidate.beat.id);
    onClose();
  };
  const nameOk = (value: string) => value.trim().length > 0 && maxNameChars !== undefined && beatNameLength(value.trim()) <= maxNameChars;
  const acceptCandidate = (candidate: PlatformImportCandidate) => {
    // Nombre derivado del archivo válido (o sin límite): flujo actual, sin pasos adicionales.
    if (maxNameChars === undefined || beatNameLength(candidate.beat.name.trim()) <= maxNameChars) { finishCandidate(candidate, candidate.beat); return; }
    setPending({ candidate, draft: candidate.beat.name });
  };
  acceptRef.current = acceptCandidate;
  const acceptFiles = (files: File[]) => {
    const candidates = files.map(file => platform.importer.fromFile(file));
    if (candidates.length === 1) { acceptCandidate(candidates[0]); return; }
    if (candidates.length) finishCandidates(candidates);
  };
  const handleBrowserPick = async () => {
    if (importing) return;
    setImporting(true);
    setError(null);
    try {
      // A phone picks several files; each one goes to the review queue, one after another.
      if (phone) { acceptFiles(await pickAudioFiles({ multiple: true })); return; }
      const candidate = await platform.importer.pickBeat();
      if (!candidate) return;
      acceptCandidate(candidate);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setImporting(false);
    }
  };

  if (pending && maxNameChars !== undefined) {
    const trimmed = pending.draft.trim();
    const length = beatNameLength(trimmed);
    const valid = nameOk(pending.draft);
    const hint = !trimmed ? "Enter a name." : length > maxNameChars ? `Maximum ${maxNameChars} characters (this one has ${length}).` : "";
    const originalFile = platform.importer.fileForBeat(pending.candidate.beat.id)?.name ?? pending.candidate.beat.name;
    const confirm = () => { if (valid) finishCandidate(pending.candidate, { ...pending.candidate.beat, name: trimmed }); };
    return (
      <ObjectLayer kind="add" onClose={closeModal}>
        <GlassObject size="small" title="Name your beat" onClose={closeModal}>
          <p className="bgo-text">The file name is longer than {maxNameChars} characters. Choose a shorter beat name; the file itself keeps its original name.</p>
          <List><Row hover={false} title="File" note={<span data-testid="add-beat-original-file">{originalFile}</span>} /></List>
          <label className="bgo-field-label" htmlFor="add-beat-name">Beat name</label>
          <span className="bg-field bgo-field" data-invalid={valid ? undefined : ""}>
            <input id="add-beat-name" autoFocus value={pending.draft} aria-invalid={!valid} aria-describedby="add-beat-name-hint"
              onChange={event => setPending({ ...pending, draft: event.target.value })}
              onKeyDown={event => { if (event.key === "Enter") confirm(); }} />
          </span>
          <div id="add-beat-name-hint" className="bgo-field-hint" role="status" data-invalid={valid ? undefined : ""}>
            <span data-testid="add-beat-name-hint">{hint}</span><span data-testid="add-beat-name-count">{length} / {maxNameChars}</span>
          </div>
          <div className="bgo-foot">
            <Button onClick={closeModal}>Cancel</Button>
            <Button variant="primary" data-testid="add-beat-confirm" disabled={!valid} onClick={confirm}>Add beat</Button>
          </div>
        </GlassObject>
      </ObjectLayer>
    );
  }

  return (
    <ObjectLayer kind="add" onClose={closeModal}>
      <GlassObject size="small" title="Add beat" onClose={onClose}>
        <List>
          <button type="button" className="bg-row" data-size="large" data-hover="" data-busy={importing ? "" : undefined} disabled={importing} onClick={() => void handleBrowserPick()}>
            <span className="bgo-addbox"><Icon name="plus" /></span>
            <span className="bg-row-text"><b>{importing ? "Preparing beat…" : "Choose MP3 or WAV"}</b><small>WAV imports include an automatic 320 kbps MP3 for playback.</small></span>
          </button>
          {onChooseFolder && <button type="button" className="bg-row" data-size="large" data-hover="" disabled={importing} onClick={onChooseFolder}>
            <span className="bgo-addbox"><Icon name="folder" /></span>
            <span className="bg-row-text"><b>Choose a folder</b><small>Add all your beats at once.</small></span>
          </button>}
        </List>
        {error && <p className="bgo-error" role="alert">{sanitizeUserVisibleText(error)}</p>}
        {!phone && <p className="bgo-note">{onChooseFolder ? "You can also drop them directly into your library." : "You can also drop one MP3 or WAV directly into your library."}</p>}
      </GlassObject>
    </ObjectLayer>
  );
}
