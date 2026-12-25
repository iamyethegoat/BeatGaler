// Header tools of the Gallery: search (a button that turns into the field), sort and Select / Done.
import { Button, Icon, MenuButton } from "../../../design-system/components";
import { SearchToggle } from "./SearchToggle";
import type { CatalogOrder } from "../catalog/catalogApi";

/** How the Gallery is ordered. */
export type SortKey = "name" | "bpm" | "rating" | "manual";
const SORTS: readonly (readonly [SortKey, string])[] = [["manual", "Manual"], ["name", "Name"], ["bpm", "BPM"], ["rating", "Stars"]];

/** The sort button and its menu: the current sort carries the arrow; choosing it again flips the direction, another sort starts in
 *  its own order. The same one in the computer's header and the phone's. */
export function SortMenu({ sort, order, onSortChange }: { sort: SortKey; order: CatalogOrder; onSortChange: (value: SortKey, order: CatalogOrder) => void }) {
  return (
    <MenuButton label="Sort" align="right" stay onPick={(id) => onSortChange(id as SortKey, id === sort && order === "asc" ? "desc" : "asc")}
      items={SORTS.map(([id, label]) => ({ id, label, current: sort === id, trail: sort === id ? <Icon name="down" /> : undefined, flip: order === "desc" }))}>
      {(open, toggle) => <Button float icon="sort" label="Sort beats" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
    </MenuButton>
  );
}

export function GalleryTools({ search, onSearchChange, sort, order, onSortChange, selecting, onToggleSelect }: {
  search: string; onSearchChange: (value: string) => void; sort: SortKey; order: CatalogOrder; onSortChange: (value: SortKey, order: CatalogOrder) => void; selecting: boolean; onToggleSelect: () => void;
}) {
  return (
    <div className="bgs-tools" role="group" aria-label="Gallery tools">
      <SearchToggle value={search} onChange={onSearchChange} />
      <SortMenu sort={sort} order={order} onSortChange={onSortChange} />
      <Button float={!selecting} variant={selecting ? "primary" : "normal"} aria-pressed={selecting} onClick={onToggleSelect}>{selecting ? "Done" : "Select"}</Button>
    </div>
  );
}
