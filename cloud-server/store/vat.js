'use strict';
// Ola 7 · el impuesto de una venta según el país del comprador. Puro: sin SQL, sin red, sin reloj.
// La tasa es la NORMAL de cada país: es la que lleva una licencia de música digital para un particular.
//  - Fuentes, comprobadas el CHECKED_ON: UE, base de datos TEDB de la Comisión Europea (servicio VatRetrievalService, categoría STANDARD, los 27
//    países) y la tabla de europa.eu/youreurope; Reino Unido, gov.uk/vat-rates. Un cambio de tasa es un cambio de esta tabla.
//  - BEATGALER_STORE_TAX_COUNTRIES vacía: no hay impuestos y manda la lista de compradores, tal cual. Con algún país, todo falla cerrado: uno de la
//    tabla solo se abre si está en las dos listas; vaciar la de compradores cierra la tienda entera. Uno sin tasa comprobada (WAITING) o con régimen propio
//    (OWN_REGIME) no se abre de ninguna manera.
//  - Los importes, en centavos y solo aquí: la Web enseña lo que dice el servidor.
const { CatalogQueryError } = require('../catalog/cursor');

const CHECKED_ON = '2026-12-24';
const TAX_NAME = 'VAT';
// ISO (Grecia es GR, aunque la UE la llame EL) → puntos básicos.
const RATES = Object.freeze({
  AT: 2000, BE: 2100, BG: 2000, CY: 1900, CZ: 2100, DE: 1900, DK: 2500, EE: 2400, ES: 2100, FI: 2550, FR: 2000, GR: 2400, HR: 2500, HU: 2700,
  IE: 2300, IT: 2200, LT: 2100, LU: 1700, LV: 2100, MT: 1800, NL: 2100, PL: 2300, PT: 2300, RO: 2100, SE: 2500, SI: 2200, SK: 2300,
  GB: 2000,
});
// Cobran impuesto al comprador, pero aún sin registro ni tasa comprobada. Abrir uno: comprobar su tasa y su nombre y pasarlo a RATES.
const WAITING = Object.freeze(['KR', 'CL', 'TR', 'IN', 'BR']);
// Territorios con código propio donde no vale sin más la tasa de su país (fuera del IVA de la UE, o dentro con reglas suyas): Canarias, Ceuta y
// Melilla, Åland, los franceses de ultramar, Mónaco y la isla de Man. Cerrados. Los que no tienen código (Livigno, Büsingen…) no se distinguen de
// su país: lo dicen las condiciones de la tienda. Irlanda del Norte es GB: en servicios digitales lleva el IVA británico.
const OWN_REGIME = Object.freeze(['IC', 'EA', 'AX', 'GP', 'MQ', 'GF', 'RE', 'YT', 'MF', 'MC', 'IM']);
// El impuesto es un cobro aparte, con sus mínimos: el más alto es el de Stripe, que no acepta cobros menores que 10 MXN en una plataforma que liquida en pesos (unos 0,55 US$; el mínimo en
// dólares es 0,50). Con margen para el cambio, 1 US$: por debajo, esa licencia no se vende en ese país.
const TAX_MIN_MINOR = 100;

const isBase = (minor) => Number.isSafeInteger(minor) && minor > 0;
// Al centavo más cercano; justo en la mitad, hacia abajo (a favor del comprador).
const taxOf = (baseMinor, rateBps) => Math.floor((baseMinor * rateBps + 4_999) / 10_000);

// buyers, taxed: Set de ISO (BEATGALER_STORE_BUYER_COUNTRIES y BEATGALER_STORE_TAX_COUNTRIES). payable: false si hoy no se puede cobrar el
// impuesto; esos países quedan cerrados.
// → { active, open: Set de países de compradores donde se puede comprar, taxes: [{ country, name, rateBps }], carriesTax, quote, countryAllowed }
function createTaxRules({ buyers = new Set(), taxed = new Set(), payable = true, log = () => {} } = {}) {
  const active = taxed.size > 0;
  const known = (c) => active && (Object.hasOwn(RATES, c) || WAITING.includes(c) || OWN_REGIME.includes(c));
  const untaxed = [...buyers].filter((c) => !known(c));
  const withTax = [...taxed].filter((c) => payable && buyers.has(c) && Object.hasOwn(RATES, c)).sort();
  const open = new Set([...untaxed, ...withTax]);
  const closed = [...new Set([...buyers, ...taxed])].filter((c) => !open.has(c));
  if (closed.length) log(`[store] countries kept closed (not in both lists, or they need a tax we can't charge): ${closed.sort().join(',')}`);
  const carriesTax = (country) => withTax.includes(country);

  // El impuesto de una licencia de ese precio para ese país; null si el país no lleva. Un país cerrado no llega aquí: es un error.
  function quote(country, baseMinor) {
    if (!open.has(country)) throw new CatalogQueryError('COUNTRY_NOT_AVAILABLE', 409, "the store isn't available in your country yet", { role: 'BUYER' });
    if (!isBase(baseMinor)) throw new TypeError('quote: baseMinor must be a positive number of cents');
    if (!carriesTax(country)) return null;
    const rateBps = RATES[country];
    const taxMinor = taxOf(baseMinor, rateBps);
    if (taxMinor < TAX_MIN_MINOR) throw new CatalogQueryError('PRICE_TOO_LOW', 409, 'this license costs too little to sell in this country', {});
    return { country, name: TAX_NAME, rateBps, baseMinor, taxMinor, totalMinor: baseMinor + taxMinor };
  }
  // ¿Vale una compra declarada en ese país si paga desde payerCountry (el de su tarjeta, su dirección o su cuenta; null: no se sabe)? Si ya paga
  // impuesto, solo desde el mismo o desde uno abierto sin impuesto. Si no lo paga, desde cualquiera que no lo lleve.
  const countryAllowed = (payerCountry, declared) => payerCountry === declared
    || (carriesTax(declared) ? open.has(payerCountry) && !carriesTax(payerCountry) : !known(payerCountry));
  const taxes = withTax.map((country) => ({ country, name: TAX_NAME, rateBps: RATES[country] }));
  return Object.freeze({ active, open, taxes, carriesTax, quote, countryAllowed });
}

module.exports = { CHECKED_ON, RATES, WAITING, OWN_REGIME, TAX_MIN_MINOR, createTaxRules };
