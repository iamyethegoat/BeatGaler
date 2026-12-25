'use strict';
// Las listas de países de la tienda, tal como se escriben en el entorno.

// «AA,bb , cc» → Set de países ISO en mayúsculas. Vacío o ausente → ninguno (la tienda queda cerrada).
function countrySet(raw) {
  return new Set(String(raw ?? '').split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)));
}
// «ana:MX, @bo:ar» → Map de @ → Set de países: productores concretos que pueden vender desde un país que seguimos teniendo cerrado.
function sellerExceptions(raw) {
  const out = new Map();
  for (const item of String(raw ?? '').split(',')) {
    const [handle, country] = item.trim().replace(/^@/, '').toLowerCase().split(':');
    if (handle && /^[a-z]{2}$/.test(country || '')) out.set(handle, (out.get(handle) || new Set()).add(country.toUpperCase()));
  }
  return out;
}

module.exports = { countrySet, sellerExceptions };
