// The five licenses, one line each: what the buyer gets, its price and whether it is sold. The same list in Settings (the producer's
// prices), on one beat and on many. With beats in front, a license whose files are missing is off and can't be turned on.
import { Button, List, PriceField, Row, Switch } from "../../../design-system/components";
import { FILE_NAME, fileWord, LICENSES, missingFiles, type FileClass, type LicenseTier } from "../licenses";
import type { Prices } from "./prices";
import "./selling.css"; // the whole producer's side: every one of its screens has these rows or opens one that does

/** «the WAV and stems». */
const needed = (files: readonly FileClass[]) => files.map((file) => (file === "STEMS" ? "stems" : `the ${file}`)).join(" and ");

/** «MP3, WAV, stems», with the ones the license is sold without crossed out. */
const Files = ({ files, without }: { files: readonly FileClass[]; without: readonly FileClass[] }) => <>{files.map((file, index) => <span key={file}>
  {index > 0 && ", "}{without.includes(file) ? <s className="bgsl-without"><i>no </i>{fileWord(file)}</s> : fileWord(file)}
</span>)}</>;

export function LicenseRows({ prices, onChange, project = false, has, onAddFile }: {
  prices: Prices; onChange: (prices: Prices) => void; /** Exclusive also brings this beat's project. */ project?: boolean;
  /** The files there are to sell, in every beat; absent in Settings, where there is no beat. */ has?: readonly FileClass[]; /** One beat: each line says what it needs and adds it. */ onAddFile?: (file: FileClass) => void;
}) {
  const set = (tier: LicenseTier, change: Partial<Prices[LicenseTier]>) => onChange({ ...prices, [tier]: { ...prices[tier], ...change } });
  return (
    <div className="bgsl-licenses" data-prevent-enter-save="true">
      <List>
        {LICENSES.map((license) => {
          const { tier, name, needs, extras, suggestedMinor } = license;
          const missing = has ? missingFiles(license, has) : [];
          const blocked = missing.length > 0;
          const on = prices[tier].on && !blocked;
          const adds = blocked && onAddFile;
          return <div key={tier} data-license={tier} data-off={on ? undefined : ""} data-blocked={blocked ? "" : undefined}>
            <Row hover={false} title={name} note={adds ? `Needs ${needed(missing)}` : <Files files={[...needs, ...extras, ...(project && tier === "EXCLUSIVE" ? ["PROJECT"] as const : [])]} without={has ? extras.filter((file) => !has.includes(file)) : []} />}
              end={<>
                {adds ? <Button size={36} label={`Add ${FILE_NAME[missing[0]]} for ${name}`} onClick={() => onAddFile(missing[0])}>Add {fileWord(missing[0])}</Button>
                  /* An empty price goes back to the suggested one: a license always has a price. */
                  : <PriceField label={`${name} price`} disabled={blocked} value={prices[tier].priceMinor / 100} onChange={(dollars) => set(tier, { priceMinor: dollars ? dollars * 100 : suggestedMinor })} />}
                <Switch label={`Sell ${name}`} checked={on} disabled={blocked} onChange={(next) => set(tier, { on: next })} />
              </>} />
          </div>;
        })}
      </List>
    </div>
  );
}
