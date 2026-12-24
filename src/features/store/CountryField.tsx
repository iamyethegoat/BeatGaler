// The country of who buys or sells: the phone's own list, inside a field of the design system.
import { Icon } from "../../design-system/components";
import { countries } from "./countries";
import "./countryField.css";

export function CountryField({ value, onChange, codes, other, placeholder = "Country" }: {
  value: string; onChange: (code: string) => void; /** Only these; without it, every country. */ codes?: readonly string[];
  /** A last option for who does not find theirs: its value and its words. */ other?: { value: string; label: string }; placeholder?: string;
}) {
  return <label className="bg-field bg-country" data-empty={value ? undefined : ""}>
    <select name="country" aria-label="Country" autoComplete="country" required value={value} onChange={event => onChange(event.target.value)}>
      <option value="" disabled>{placeholder}</option>
      {countries(codes).map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
      {other && <option value={other.value}>{other.label}</option>}
    </select>
    <Icon name="down" />
  </label>;
}
