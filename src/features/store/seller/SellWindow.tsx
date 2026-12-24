// «Sell»: the one window that puts beats on sale, whether it is the beat open in Edit or a whole selection. Its licenses come filled in,
// so most of the time it is one press.
import { useState, type ReactNode } from "react";
import { Button, GlassObject, List, Row, Switch } from "../../../design-system/components";
import { LicenseRows } from "./LicenseRows";
import type { FileClass, LicenseTier } from "../licenses";
import { anyOn, type Prices } from "./prices";
import "./selling.css";

export const RIGHTS = "I made this beat or have all the rights to sell it, including any samples.";
export const RIGHTS_MANY = "I made these beats or have all the rights to sell them, including any samples.";

/** Said while the producer is not ready: prices can be set already. */
export const ConnectLine = ({ onConnect }: { onConnect: () => void }) => (
  <div className="bgsl-connect"><span>Connect Stripe to get paid. Until then, buyers don't see your prices.</span><Button size={36} onClick={onConnect}>Connect Stripe</Button></div>
);

export function SellOne({ name, initial, onSale, isPublic, address, project, connect, busy, error, missingOf, onSell, onClose }: {
  name: string; initial: Prices; /** Already on sale: its prices are being changed. */ onSale: boolean; isPublic: boolean; /** Where it shows once public. */ address: string;
  /** The beat has a project: whether Exclusive includes it. Absent without one. */ project?: boolean;
  connect?: () => void; busy: boolean; error: string | null; /** How a file the beat lacks is shown; nothing if it has it. */ missingOf: (file: FileClass) => ReactNode;
  onSell: (prices: Prices, includeProject: boolean) => void; onClose: () => void;
}) {
  const [prices, setPrices] = useState(initial);
  const [includeProject, setIncludeProject] = useState(project ?? false);
  return (
    <GlassObject size="small" title={onSale ? "Prices" : "Sell this beat"} onClose={busy ? undefined : onClose}>
      <div className="bgsl-window">
        <LicenseRows prices={prices} onChange={setPrices} fileOf={missingOf} project={includeProject} />
        {project !== undefined && prices.EXCLUSIVE.on && <List><Row hover={false} title="Project with Exclusive" note="The buyer also gets your project file" end={<Switch label="Include the project with Exclusive" checked={includeProject} onChange={setIncludeProject} />} /></List>}
        {connect && <ConnectLine onConnect={connect} />}
        {!isPublic && <p className="bgo-text">Only public beats are sold. <b>{name}</b> will show on <b>{address}</b>.</p>}
        <p className="bgo-text">{RIGHTS}</p>
        {error && <p className="bgo-error" role="alert">{error}</p>}
        <Button className="bgo-wide" variant="primary" size={48} disabled={busy || !anyOn(prices)} onClick={() => onSell(prices, project !== undefined && includeProject)}>
          {busy ? "Saving…" : !isPublic ? "Make public and sell" : onSale ? "Save" : "Put on sale"}</Button>
      </div>
    </GlassObject>
  );
}

export type Lacking = Partial<Record<FileClass, number>>;
export function SellMany({ initial, count, privateCount, copies, lacking, address, connect, progress, error, onSell, onClose }: {
  initial: Prices; /** The producer's own beats of the selection; null while they are read. */ count: number | null; privateCount: number; /** Saved copies of other people's beats, never sold. */ copies: number;
  /** How many beats lack each file. */ lacking: Lacking; address: string; connect?: () => void; /** Beats done, while they are being put on sale. */ progress: number | null; error: string | null;
  onSell: (prices: Prices, makePublic: boolean) => void; onClose: () => void;
}) {
  const [prices, setPrices] = useState(initial);
  const [makePublic, setMakePublic] = useState(true);
  const going = count === null ? 0 : makePublic ? count : count - privateCount;
  const beats = (n: number) => `${n} beat${n === 1 ? "" : "s"}`;
  const busy = progress !== null;
  const lackingOf = (tier: LicenseTier) => {
    const need = tier === "BASIC" ? 0 : Math.max(lacking.WAV ?? 0, tier === "PREMIUM" ? 0 : lacking.STEMS ?? 0);
    const file = tier === "PREMIUM" || (lacking.STEMS ?? 0) < (lacking.WAV ?? 0) ? "WAV" : "stems";
    return need ? <span className="bgsl-missing">{need === count ? `no ${file} yet` : `${need} without ${file}`}</span> : null;
  };
  return (
    <GlassObject size="small" title={count === null ? "Sell" : `Sell ${beats(count)}`} onClose={onClose}>
      <div className="bgsl-window">
        <LicenseRows prices={prices} onChange={setPrices} noteOf={lackingOf} />
        {Boolean(lacking.WAV || lacking.STEMS) && <p className="bgo-text">A license goes on sale by itself when you add its missing file in Edit.</p>}
        {privateCount > 0 && <List><Row hover={false} wrap title={`Make ${beats(privateCount)} public`} note={<>Only public beats are sold. They will show on {address}</>}
          end={<Switch label="Make the private beats public" checked={makePublic} disabled={busy} onChange={setMakePublic} />} /></List>}
        {connect && <ConnectLine onConnect={connect} />}
        <p className="bgo-text">{RIGHTS_MANY}{copies > 0 && ` ${copies === 1 ? "1 saved copy is" : `${copies} saved copies are`} left out.`}</p>
        {error && <p className="bgo-error" role="alert">{error}</p>}
        <Button className="bgo-wide" variant="primary" size={48} disabled={busy || !going || !anyOn(prices)} onClick={() => onSell(prices, makePublic)}>
          {busy ? `${progress} of ${going} on sale…` : count === null ? "Reading your selection…" : going ? `Put ${beats(going)} on sale` : "No public beats to sell"}</Button>
      </div>
    </GlassObject>
  );
}
