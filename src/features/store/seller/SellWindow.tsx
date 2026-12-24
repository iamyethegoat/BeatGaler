// «Sell»: the one window that puts beats on sale, whether it is the beat open in Edit or a whole selection. Its licenses come filled in,
// so most of the time it is one press.
import { useState, type ReactNode } from "react";
import { Button, GlassObject, List, Row, Switch } from "../../../design-system/components";
import { LicenseRows } from "./LicenseRows";
import { fileWord, LICENSES, missingFiles, type FileClass } from "../licenses";
import { anyOn, sellable, type Prices } from "./prices";
import type { SaleBeat } from "./selectedBeats";
import "./selling.css";

const beatsWord = (n: number) => `${n} beat${n === 1 ? "" : "s"}`;

function SellWindow({ title, prices, onChange, has, onAddFile, project, connect, rows, fine, error, busy, ready, action, onSell, onClose }: {
  title: string; prices: Prices; onChange: (prices: Prices) => void; has: readonly FileClass[]; onAddFile?: (file: FileClass) => void; project?: boolean; /** Only while the producer can't be paid yet. */ connect?: () => void;
  rows: ReactNode[]; fine: string; error: string | null; busy: boolean; ready: boolean; action: string; /** With the licenses that can be sold. */ onSell: (prices: Prices) => void; onClose?: () => void;
}) {
  const sold = sellable(prices, has);
  if (connect) rows = [...rows, <Row key="connect" hover={false} title="Connect Stripe" note="Nobody can buy until you do" end={<Button size={36} disabled={busy} onClick={connect}>Connect</Button>} />];
  return <GlassObject size="small" title={title} onClose={onClose}>
    <div className="bgsl-window">
      <LicenseRows prices={prices} onChange={onChange} project={project} has={has} onAddFile={onAddFile} />
      {rows.some(Boolean) && <List>{rows}</List>}
      {error && <p className="bgo-error" role="alert">{error}</p>}
      <Button className="bgo-wide" variant="primary" size={48} disabled={busy || !ready || !anyOn(sold)} onClick={() => onSell(sold)}>{action}</Button>
      <p className="bgsl-fine">{fine}</p>
    </div>
  </GlassObject>;
}

export function SellOne({ initial, onSale, isPublic, address, project, connect, busy, error, files, onAddFile, onSell, onClose }: {
  initial: Prices; /** Already on sale: its prices are being changed. */ onSale: boolean; isPublic: boolean; /** Where it shows once public. */ address: string;
  /** The beat has a project: whether Exclusive includes it. Absent without one. */ project?: boolean;
  connect?: () => void; busy: boolean; error: string | null; /** Whether the beat has each file, or gets it with Edit's Save. */ files: Record<FileClass, boolean | "on Save">; onAddFile: (file: FileClass) => void;
  onSell: (prices: Prices, includeProject: boolean) => void; onClose: () => void;
}) {
  const [prices, setPrices] = useState(initial);
  const [includeProject, setIncludeProject] = useState(project ?? false);
  const has = (Object.keys(files) as FileClass[]).filter((file) => files[file]);
  const onSave = has.filter((file) => files[file] === "on Save").map(fileWord).join(" and ");
  return <SellWindow title={onSale ? "Prices" : "Sell this beat"} prices={prices} onChange={setPrices} has={has} onAddFile={onAddFile} project={includeProject} connect={connect} error={error} busy={busy} ready onClose={busy ? undefined : onClose}
    rows={[
      project !== undefined && sellable(prices, has).EXCLUSIVE.on && <Row key="project" hover={false} title="Project" note="Include it with Exclusive" end={<Switch label="Include the project with Exclusive" checked={includeProject} onChange={setIncludeProject} />} />,
    ]}
    action={busy ? "Saving…" : !isPublic ? "Make public and sell" : onSale ? "Save" : "Put on sale"} onSell={(sold) => onSell(sold, project !== undefined && includeProject)}
    fine={`${onSave ? `Save the beat to add the ${onSave}. ` : ""}${isPublic ? "" : `It will show on ${address}. `}I made this beat or have all the rights to sell it, including any samples.`} />;
}

export function SellMany({ initial, beats, copies, connect, progress, error, onSell, onClose }: {
  initial: Prices; /** The producer's own beats of the selection; null while they are read. */ beats: readonly SaleBeat[] | null; /** Saved copies of other people's beats, never sold. */ copies: number;
  connect?: () => void; /** Beats done, while they are being put on sale. */ progress: number | null; error: string | null;
  onSell: (prices: Prices, makePublic: boolean) => void; onClose: () => void;
}) {
  const [prices, setPrices] = useState(initial);
  const [makePublic, setMakePublic] = useState(true);
  const hidden = beats?.filter((beat) => !beat.public).length ?? 0;
  const busy = progress !== null;
  // A license is sold only if every beat that goes on sale can be sold with it.
  const chosen = beats?.filter((beat) => beat.public || makePublic) ?? [];
  const going = chosen.length;
  const noWav = chosen.filter((beat) => !beat.hasWav).length, noStems = chosen.filter((beat) => !beat.hasStems).length;
  const has: FileClass[] = ["MP3", ...(noWav ? [] : ["WAV"] as const), ...(noStems ? [] : ["STEMS"] as const)];
  const blocked = LICENSES.filter((license) => missingFiles(license, has).length);
  const need = [noWav && `${beatsWord(noWav)} without WAV`, noStems && `${noWav ? noStems : beatsWord(noStems)} without stems`].filter(Boolean).join(", ");
  return <SellWindow title={beats ? `Sell ${beatsWord(beats.length)}` : "Sell"} prices={prices} onChange={setPrices} has={has} connect={connect} error={error} busy={busy} ready={going > 0} onClose={onClose}
    rows={[
      hidden > 0 && <Row key="public" hover={false} title={`Make ${beatsWord(hidden)} public`} note="Only public beats are sold"
        end={<Switch label="Make the private beats public" checked={makePublic} disabled={busy} onChange={setMakePublic} />} />,
      need && <Row key="files" hover={false} wrap title={need} note={blocked.length === 1 ? `${blocked[0].name} stays off without them` : "Some licenses stay off without them"} />,
    ]}
    action={busy ? `${progress} of ${going} on sale…` : !beats ? "Reading your selection…" : going ? `Put ${beatsWord(going)} on sale` : "No public beats to sell"} onSell={(sold) => onSell(sold, makePublic)}
    fine={`I made these beats or have all the rights to sell them, including any samples.${copies ? ` ${copies === 1 ? "1 saved copy is" : `${copies} saved copies are`} left out.` : ""}`} />;
}
