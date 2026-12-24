// The five licenses, one line each: what the buyer gets, its price and whether it is sold. The same list in Settings (the producer's
// prices), on one beat and on many.
import { List, PriceField, Row, Switch } from "../../../design-system/components";
import { filesText, LICENSES, type LicenseTier } from "../licenses";
import type { Prices } from "./prices";

export function LicenseRows({ prices, onChange, project = false }: {
  prices: Prices; onChange: (prices: Prices) => void; /** Exclusive also brings this beat's project. */ project?: boolean;
}) {
  const set = (tier: LicenseTier, change: Partial<Prices[LicenseTier]>) => onChange({ ...prices, [tier]: { ...prices[tier], ...change } });
  return (
    <div className="bgsl-licenses" data-prevent-enter-save="true">
      <List>
        {LICENSES.map(({ tier, name, files, suggestedMinor }) => {
          const { on, priceMinor } = prices[tier];
          return <div key={tier} data-license={tier} data-off={on ? undefined : ""}>
            <Row hover={false} title={name} note={filesText(project && tier === "EXCLUSIVE" ? [...files, "PROJECT"] : files)}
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
