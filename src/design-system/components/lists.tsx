// Lists and their rows.
import type { CSSProperties, ReactNode } from "react";
import { Close } from "./buttons";

export const List = ({ children, style }: { children: ReactNode; style?: CSSProperties }) => <div className="bg-list" style={style}>{children}</div>;
/** Row: picture · text · end. `onRemove` gives it the X, which shows under the pointer. */
export function Row({ image, round, title, note, meta, metaTone, end, unread, large, hover = true, current, wrap, onRemove, onClick }: {
  /** The address of an image, or the picture itself (a person's face). */ image?: ReactNode; round?: boolean; title: ReactNode; note?: ReactNode; meta?: ReactNode; metaTone?: "money"; end?: ReactNode;
  unread?: boolean; large?: boolean; hover?: boolean; current?: boolean;
  /** Title and note take up to two lines each instead of one. */ wrap?: boolean; onRemove?: () => void; onClick?: () => void;
}) {
  return (
    <div className="bg-row" data-size={large ? "large" : undefined} data-hover={hover ? "" : undefined} data-wrap={wrap ? "" : undefined}
      aria-current={current ? "true" : undefined} onClick={onClick}>
      {unread && <i className="bg-row-dot" aria-label="Unread" />}
      {typeof image === "string" && image ? <img src={image} alt="" data-round={round ? "" : undefined} /> : image}
      <div className="bg-row-text"><b>{title}</b>{note !== undefined && <small>{note}</small>}</div>
      {meta !== undefined && <span className="bg-row-meta" data-tone={metaTone}>{meta}</span>}
      {end}
      {onRemove && <Close className="bg-row-remove" variant="bare" size={36} label="Remove" onClick={(event) => { event.stopPropagation(); onRemove(); }} />}
    </div>
  );
}
