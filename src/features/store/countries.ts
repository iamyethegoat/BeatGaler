// Los países para elegir al comprar y al vender. Cuáles están abiertos lo dice el servidor; al comprar se enseñan todos, para que quien vive en
// uno cerrado encuentre el suyo y lea que aún no se vende allí, en vez de pensar que falta.
/** Con las palabras del texto legal. */
export const COUNTRY_CLOSED = "The store isn't available in your country yet.";
/** Al comprar: puede ser el país o solo este beat. */
export const NOT_SOLD_HERE = "This beat isn't sold in your country yet.";
const CODES = "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(" ");

/** Todos los países, o los que se piden, con su nombre en inglés y en orden. */
export function countries(codes: readonly string[] = CODES): { code: string; name: string }[] {
  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames(["en"], { type: "region" }); } catch { /* un navegador sin nombres enseña los códigos */ }
  return codes.map(code => ({ code, name: names?.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/** Zonas horarias de un país; vacío si el navegador no las sabe. `getTimeZones()` es la forma nueva de `timeZones`. */
function zonesOf(code: string): readonly string[] {
  try {
    const locale = new Intl.Locale("und", { region: code }) as Intl.Locale & { getTimeZones?: () => string[]; timeZones?: string[] };
    return locale.getTimeZones?.() ?? locale.timeZones ?? [];
  } catch { return []; }
}

/** El país que propone el teléfono: el de su zona horaria y, si no se sabe, el de su idioma cuando está abierto. Se ve y se cambia. */
export function guessCountry(open: readonly string[], zone = Intl.DateTimeFormat().resolvedOptions().timeZone, language = navigator.language): string {
  const byZone = zone && CODES.find(code => zonesOf(code).includes(zone));
  if (byZone) return byZone;
  try {
    const region = new Intl.Locale(language).region;
    return region && open.includes(region) ? region : "";
  } catch { return ""; }
}
