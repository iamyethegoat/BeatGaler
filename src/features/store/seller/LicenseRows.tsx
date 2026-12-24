// The five licenses, one line each: what the buyer gets, its price and whether it is sold. The same list in Settings (the producer's
// prices), on one beat and on many.
import type { ReactNode } from "react";
import { List, PriceField, Row, Switch } from "../../../design-system/components";
import { fileWord, LICENSES, type LicenseTier, type Prices } from "./licenses";

export function LicenseRows({ prices, onChange, noteOf }: { prices: Prices; onChange: (prices: Prices) => void; /** What else a license's line says (a missing file). */ noteOf?: (tier: LicenseTier) => ReactNode }) {
  const set = (tier: LicenseTier, change: Partial<Prices[LicenseTier]>) => onChange({ ...prices, [tier]: { ...prices[tier], ...change } });
  return (
    <div className="bgsl-licenses" data-prevent-enter-save="true">
      <List>
        {LICENSES.map(({ tier, name, files, suggestedMinor }) => {
          const { on, priceMinor } = prices[tier];
          const more = on && noteOf?.(tier);
          return <div key={tier} data-license={tier} data-off={on ? undefined : ""}>
            <Row hover={false} title={name} note={<>{files.map(fileWord).join(", ")}{more && <> · {more}</>}</>}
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
