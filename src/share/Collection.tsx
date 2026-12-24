// Beats shared together, as one quiet page: the cover large and with air, the title and whose it is with Play at the end of the line, then a
// clean list (beside it on a computer). A pack's link (SharePackPage) and a public folder (PublicProfilePage) are this same page; the frame
// around it says data-kind="pack". Styles: collection.css.
import type { ReactNode, Ref } from "react";
import { Button, shortKey } from "../design-system/components";
import "./collection.css";

/** A cover on its way: an empty picture over the dark square of collection.css. A valid 1×1 transparent GIF: Safari draws a broken-image
 *  icon for an invalid one (Chrome draws nothing). */
export const PENDING_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** What a beat's row says under its name. */
export const beatNote = ({ bpm, key }: { bpm: number | null; key: string | null }) => [bpm ? `${bpm} BPM` : "", key ? shortKey(key) : ""].filter(Boolean).join(" · ");

export function Collection({ body, covers, title, note, playing, onPlay, actions, children }: {
  body?: Ref<HTMLDivElement>; /** The pile, the top one last; undefined while it is on its way. */ covers: readonly { id: string; src: string | undefined }[];
  title: string; note: ReactNode; playing: boolean; /** Without it there is nothing to play. */ onPlay?: () => void; /** Beside Play. */ actions?: ReactNode; /** The list. */ children: ReactNode;
}) {
  return <div className="sm-body" ref={body}>
    <header className="sm-head">
      <div className="bg-pile">{covers.map(({ id, src }) => <img key={id} src={src ?? PENDING_COVER} alt="" draggable={false} />)}</div>
      <h1>{title}</h1>
      <p>{note}</p>
      <div className="sm-acts">
        <Button variant="primary" size={48} icon={playing ? "pause" : "play"} label={playing ? "Pause" : "Play"} disabled={!onPlay} onClick={onPlay} />
        {actions}
      </div>
    </header>
    {children}
  </div>;
}
