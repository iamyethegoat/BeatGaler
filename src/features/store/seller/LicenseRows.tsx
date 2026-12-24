// The five licenses, one line each: what the buyer gets, its price and whether it is sold. The same list in Settings (the producer's
// prices), on one beat and on many.
import { Fragment, type ReactNode } from "react";
import { List, PriceField, Row, Switch } from "../../../design-system/components";
import { fileWord, LICENSES, type FileClass, type LicenseTier } from "../licenses";
import type { Prices } from "./prices";

export function LicenseRows({ prices, onChange, fileOf, noteOf, project = false }: {
  prices: Prices; onChange: (prices: Prices) => void; /** A file of a license that is sold, when it is not just its name (it is missing). */ fileOf?: (file: FileClass) => ReactNode;
  /** What else a license's line says. */ noteOf?: (tier: LicenseTier) => ReactNode; /** Exclusive also brings this beat's project. */ project?: boolean;
}) {
  const set = (tier: LicenseTier, change: Partial<Prices[LicenseTier]>) => onChange({ ...prices, [tier]: { ...prices[tier], ...change } });
  return (
    <div className="bgsl-licenses" data-prevent-enter-save="true">
      <List>
        {LICENSES.map(({ tier, name, files, suggestedMinor }) => {
          const { on, priceMinor } = prices[tier];
          const more = on && noteOf?.(tier);
          return <div key={tier} data-license={tier} data-off={on ? undefined : ""}>
            <Row hover={false} title={name} note={<>{(project && tier === "EXCLUSIVE" ? [...files, "PROJECT" as const] : files).map((file, i) => <Fragment key={file}>{i > 0 && ", "}{(on && fileOf?.(file)) || fileWord(file)}</Fragment>)}{more && <span className="bgsl-more"><i> · </i>{more}</span>}</>}
              end={<>
                {/* An empty price goes back to the suggested one: a license always has a price. */}
                <PriceField label={`${name} price`} value={priceMinor / 100} onChange={(dollars) => set(tier, { priceMinor: dollars ? dollars * 100 : suggestedMinor })} />
                <Switch label={`Sell ${name}`} checked={on} onChange={(next) => set(tier, { on: next })} />
              </>} />
          </div>;
        })}
      </List>
    </div>
  );
}
