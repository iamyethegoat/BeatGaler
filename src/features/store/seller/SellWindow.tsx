// «Sell»: the one window that puts beats on sale, whether it is the beat open in Edit or a whole selection. Its licenses come filled in,
// so most of the time it is one press. What is still missing goes under them, a row each with what solves it.
import { useState, type ReactNode } from "react";
import { Button, GlassObject, List, Row, Switch } from "../../../design-system/components";
import { LicenseRows } from "./LicenseRows";
import { FILE_NAME, LICENSES, type FileClass } from "../licenses";
import { anyOn, type Prices } from "./prices";
import type { SaleBeat } from "./selectedBeats";
import "./selling.css";

const beatsWord = (n: number) => `${n} beat${n === 1 ? "" : "s"}`;
/** The licenses for sale that bring this file. */
const sellersOf = (prices: Prices, file: FileClass) => LICENSES.filter(({ tier, files }) => prices[tier].on && files.includes(file));

function SellWindow({ title, prices, onChange, project, connect, rows, fine, error, busy, ready, action, onSell, onClose }: {
  title: string; prices: Prices; onChange: (prices: Prices) => void; project?: boolean; /** Only while the producer can't be paid yet. */ connect?: () => void;
  rows: ReactNode[]; fine: string; error: string | null; busy: boolean; ready: boolean; action: string; onSell: () => void; onClose?: () => void;
}) {
  if (connect) rows = [...rows, <Row key="connect" hover={false} title="Connect Stripe" note="Nobody can buy until you do" end={<Button size={36} disabled={busy} onClick={connect}>Connect</Button>} />];
  return <GlassObject size="small" title={title} onClose={onClose}>
    <div className="bgsl-window">
      <LicenseRows prices={prices} onChange={onChange} project={project} />
      {rows.some(Boolean) && <List>{rows}</List>}
      {error && <p className="bgo-error" role="alert">{error}</p>}
      <Button className="bgo-wide" variant="primary" size={48} disabled={busy || !ready || !anyOn(prices)} onClick={onSell}>{action}</Button>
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
  const missing = (["MP3", "WAV", "STEMS"] as const).filter((file) => files[file] !== true && sellersOf(prices, file).length);
  const needs = (file: FileClass) => { const [first, ...more] = sellersOf(prices, file); return more.length ? `${first.name} and up need it` : `${first.name} needs it`; };
  return <SellWindow title={onSale ? "Prices" : "Sell this beat"} prices={prices} onChange={setPrices} project={includeProject} connect={connect} error={error} busy={busy} ready onClose={busy ? undefined : onClose}
    rows={[
      ...missing.map((file) => <Row key={file} hover={false} title={FILE_NAME[file]} note={files[file] ? "Added when you save the beat" : needs(file)}
        end={files[file] ? undefined : <Button size={36} label={`Add ${FILE_NAME[file]}`} onClick={() => onAddFile(file)}>Add</Button>} />),
      project !== undefined && prices.EXCLUSIVE.on && <Row key="project" hover={false} title="Project" note="Include it with Exclusive" end={<Switch label="Include the project with Exclusive" checked={includeProject} onChange={setIncludeProject} />} />,
    ]}
    action={busy ? "Saving…" : !isPublic ? "Make public and sell" : onSale ? "Save" : "Put on sale"} onSell={() => onSell(prices, project !== undefined && includeProject)}
    fine={`${isPublic ? "" : `It will show on ${address}. `}I made this beat or have all the rights to sell it, including any samples.`} />;
}

export function SellMany({ initial, beats, copies, connect, progress, error, onSell, onClose }: {
  initial: Prices; /** The producer's own beats of the selection; null while they are read. */ beats: readonly SaleBeat[] | null; /** Saved copies of other people's beats, never sold. */ copies: number;
  connect?: () => void; /** Beats done, while they are being put on sale. */ progress: number | null; error: string | null;
  onSell: (prices: Prices, makePublic: boolean) => void; onClose: () => void;
}) {
  const [prices, setPrices] = useState(initial);
  const [makePublic, setMakePublic] = useState(true);
  const hidden = beats?.filter((beat) => !beat.public).length ?? 0;
  const going = beats ? beats.length - (makePublic ? 0 : hidden) : 0;
  const busy = progress !== null;
  const lacks = (file: FileClass, has: (beat: SaleBeat) => boolean) => (sellersOf(prices, file).length ? beats?.filter((beat) => !has(beat)).length ?? 0 : 0);
  const without = [[lacks("WAV", (beat) => beat.hasWav), "WAV"], [lacks("STEMS", (beat) => beat.hasStems), "stems"]].flatMap(([n, file]) => (n ? [`${n} without ${file}`] : [])).join(", ");
  return <SellWindow title={beats ? `Sell ${beatsWord(beats.length)}` : "Sell"} prices={prices} onChange={setPrices} connect={connect} error={error} busy={busy} ready={going > 0} onClose={onClose}
    rows={[
      hidden > 0 && <Row key="public" hover={false} title={`Make ${beatsWord(hidden)} public`} note="Only public beats are sold"
        end={<Switch label="Make the private beats public" checked={makePublic} disabled={busy} onChange={setMakePublic} />} />,
      without && <Row key="files" hover={false} wrap title={without} note="Those licenses start when you add the files" />,
    ]}
    action={busy ? `${progress} of ${going} on sale…` : !beats ? "Reading your selection…" : going ? `Put ${beatsWord(going)} on sale` : "No public beats to sell"} onSell={() => onSell(prices, makePublic)}
    fine={`I made these beats or have all the rights to sell them, including any samples.${copies ? ` ${copies === 1 ? "1 saved copy is" : `${copies} saved copies are`} left out.` : ""}`} />;
}
