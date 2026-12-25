// A menu on a phone: the system's Menu inside a sheet that rises from the bottom (☰, the selection's «···»). Choosing closes it.
import { ObjectLayer } from "../../components/ObjectLayer";
import { GlassObject, Menu, type MenuItem } from "../../design-system/components";
import "./phone-menu-sheet.css";

export function PhoneMenuSheet({ title, items, onPick, onClose }: { title: string; items: readonly MenuItem[]; onPick: (id: string) => void; onClose: () => void }) {
  return <ObjectLayer kind="over" onClose={onClose}>
    <GlassObject size="small" title={title}>
      <div className="bgp-sheet-menu"><Menu label={title} items={items} onPick={(id) => { onClose(); onPick(id); }} /></div>
    </GlassObject>
  </ObjectLayer>;
}
