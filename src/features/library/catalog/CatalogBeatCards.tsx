// Las BeatCards del catálogo: la viva (la tarjeta misma, interactiva por defecto) y la de una subida en curso.
import BeatCard from "../../../components/BeatCard";
import type { Beat } from "../../../types";

const noop = () => {};

/** BeatCard viva de la Gallery del catalogo (interactiva). */
export const CatalogBeatCard = BeatCard;

/** BeatCard original de una subida en curso (E83): sin interaccion ni reproduccion; ocupa el primer hueco de la rejilla. */
export function ProvisionalBeatCard({ beat }: { beat: Beat }) {
  return (
    <BeatCard beat={beat} interactive={false} playing={false} selected={false} selectedCount={0} selectMode={false}
      onBulkEdit={noop} onBulkDelete={noop} onPlay={noop} onDetail={noop} onEdit={noop} onDelete={noop} onAddToQueue={noop} onCloudFiles={noop} onToggleSelect={noop} />
  );
}
