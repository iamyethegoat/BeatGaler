import ReactDOM from "react-dom";
import type { Beat } from "../../types";
import { Close, GlassObject, List } from "../../design-system/components";
import { ObjectLayer } from "../../components/ObjectLayer";
import { beatsOf } from "../../lib/words";
import { hasKind } from "../library/catalog/catalogBulkDownload";

type BeatDownloadKind = "MP3" | "WAV" | "STEMS" | "PROJECT" | "ALL";
interface Option { kind: BeatDownloadKind; title: string; sub: string; available: boolean }

/** The window both share: what it downloads, and one row per kind of file. */
function DownloadChoices({ name, options, note, busyId, busyText = "Downloading...", downloadedIds, onDownload, onClose }: {
  name: string; options: Option[]; note: string; busyId: string | null; busyText?: string; downloadedIds: ReadonlySet<string>;
  onDownload: (kind: BeatDownloadKind) => void; onClose: () => void;
}) {
  return ReactDOM.createPortal(
    <ObjectLayer kind="download" onClose={onClose}>
      <GlassObject size="small" title="Download">
        <Close className="bg-object-close" size={36} label="Close download window" onClick={onClose} />
        <p className="bgo-text">{name}</p>
        <List>
          {options.map(({ kind, title, sub, available }) => {
            const busy = busyId === kind;
            const downloaded = downloadedIds.has(kind);
            return (
              <button type="button" key={kind} className="bg-row" data-hover={available && busyId === null ? "" : undefined} data-busy={busy ? "" : undefined}
                disabled={!available || busyId !== null} onClick={() => onDownload(kind)}>
                <span className="bg-row-text"><b>{title}</b><small>{sub}</small></span>
                <span className="bg-row-meta" data-tone={downloaded && !busy ? "done" : undefined}>{busy ? busyText : downloaded ? "Downloaded" : available ? "Download" : "Unavailable"}</span>
              </button>
            );
          })}
        </List>
        <p className="bgo-note">{note}</p>
      </GlassObject>
    </ObjectLayer>, document.body
  );
}

/** Several selected beats: each row says how many of them have that file. */
export function BulkDownloadWindow({ beats, busy, ...rest }: {
  beats: readonly Beat[]; busy: { kind: BeatDownloadKind; done: number; total: number } | null; downloadedIds: ReadonlySet<string>;
  onDownload: (kind: BeatDownloadKind) => void; onClose: () => void;
}) {
  const option = (kind: BeatDownloadKind, title: string): Option => {
    const count = beats.filter((beat) => hasKind(beat, kind)).length;
    return { kind, title, sub: count === beats.length ? "All of them have it" : count ? `${count} of ${beats.length} have it` : "None of them has it", available: count > 0 };
  };
  const everything = option("ALL", "Download Everything");
  return <DownloadChoices {...rest} name={beatsOf(beats.length)} busyId={busy?.kind ?? null} busyText={busy ? `${busy.done + 1} of ${busy.total}` : undefined}
    options={[option("MP3", "MP3"), option("WAV", "WAV"), option("STEMS", "Stems"), option("PROJECT", "Full Project"), { ...everything, sub: "One folder for each beat" }]}
    note="Saved as a ZIP. You can close this window while it downloads." />;
}

export default function DownloadWindow({
  beat, files, busyId, downloadedIds, onDownload, onClose,
}: {
  beat: Beat;
  files: Array<{ file_type: string }>;
  busyId: string | null;
  downloadedIds: Set<string>;
  onDownload: (kind: BeatDownloadKind) => void;
  onClose: () => void;
}) {
  const hasMp3 = Boolean(beat.assets?.master);
  const hasWav = Boolean(beat.assets?.wav) || files.some(file => file.file_type === "WAV");
  const hasProject = Boolean(beat.assets?.project) || files.some(file => file.file_type === "PROJECT");
  const hasStems = Boolean(beat.assets?.stems) || files.some(file => file.file_type === "STEMS");
  const availableCount = Number(hasMp3) + Number(hasWav) + Number(hasStems) + Number(hasProject);

  const options: Option[] = [
    { kind: "MP3", title: "MP3", sub: "Master audio", available: hasMp3 },
    { kind: "WAV", title: "WAV", sub: "Original high-quality audio", available: hasWav },
    ...(hasStems ? [{ kind: "STEMS", title: "Stems", sub: "Every track, in one ZIP", available: true } as const] : []),
    { kind: "PROJECT", title: "Full Project", sub: "Project archive with included audio and samples", available: hasProject },
    { kind: "ALL", title: "Download Everything", sub: `${availableCount} available ${availableCount === 1 ? "asset" : "assets"} in a new folder`, available: availableCount > 0 },
  ];
  return <DownloadChoices name={beat.name} options={options} busyId={busyId} downloadedIds={downloadedIds} onDownload={onDownload} onClose={onClose}
    note="Downloads are independent copies and are not used by Beat Galer for playback or synchronization." />;
}
