import ReactDOM from "react-dom";
import type { Beat } from "../../../types";
import { Close, GlassObject, List } from "../../../design-system/components";
import { ObjectLayer } from "../../../components/ObjectLayer";


export type BeatDownloadKind = "MP3" | "WAV" | "STEMS" | "PROJECT" | "ALL";

export default function CloudFilesModal({
  beat, files, busyId, downloadedIds, onDownload, onClose,
}: {
  beat: Beat;
  files: Array<{ file_type: string }>;
  busyId: string | null;
  downloadedIds: Set<string>;
  onDownload: (kind: BeatDownloadKind) => void;
  onClose: () => void;
}) {
  // Available Offline is a complete local package, not just a playback hint.
  // Prefer the durable local paths when present so the Download UI keeps
  // working on a cold start with no Telegram connection at all.
  const hasMp3 = Boolean(beat.assets?.master) || Boolean(beat.telegram_file_id) || Boolean(beat.offline_available && beat.mp3_path);
  const hasWav = Boolean(beat.assets?.wav) || Boolean(beat.offline_available && beat.wav_path) || files.some(file => file.file_type === "WAV");
  const hasProject = Boolean(beat.assets?.project) || Boolean(beat.offline_available && (beat.flp_path || beat.als_path)) || files.some(file => file.file_type === "PROJECT");
  const hasStems = Boolean(beat.assets?.stems) || files.some(file => file.file_type === "STEMS");
  const availableCount = Number(hasMp3) + Number(hasWav) + Number(hasStems) + Number(hasProject);

  const option = (kind: BeatDownloadKind, title: string, sub: string, available: boolean) => {
    const busy = busyId === kind;
    const downloaded = downloadedIds.has(kind);
    return (
      <button type="button" key={kind} className="bg-row" data-hover={available && busyId === null ? "" : undefined} data-busy={busy ? "" : undefined}
        disabled={!available || busyId !== null} onClick={() => onDownload(kind)}>
        <span className="bg-row-text"><b>{title}</b><small>{sub}</small></span>
        <span className="bg-row-meta" data-tone={downloaded && !busy ? "done" : undefined}>{busy ? "Downloading..." : downloaded ? "Downloaded" : available ? "Download" : "Unavailable"}</span>
      </button>
    );
  };

  return ReactDOM.createPortal(
    <ObjectLayer kind="download" onClose={onClose}>
      <GlassObject size="small" title="Download">
        <Close className="bg-object-close" size={36} label="Close download window" onClick={onClose} />
        <p className="bgo-text">{beat.name}</p>
        <List>
          {option("MP3", "MP3", "Master audio", hasMp3)}
          {option("WAV", "WAV", "Original high-quality audio", hasWav)}
          {hasStems && option("STEMS", "Stems", "Every track, in one ZIP", true)}
          {option("PROJECT", "Full Project", "Project archive with included audio and samples", hasProject)}
          {option("ALL", "Download Everything", `${availableCount} available ${availableCount === 1 ? "asset" : "assets"} in a new folder`, availableCount > 0)}
        </List>
        <p className="bgo-note">Downloads are independent copies and are not used by Beat Galer for playback or synchronization.</p>
      </GlassObject>
    </ObjectLayer>, document.body
  );
}
