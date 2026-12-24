'use strict';
// El fallo de un proveedor de pagos, el mismo para los dos (stripe.js, whop.js): solo su código. Nunca su mensaje, que puede citar datos
// del productor o del comprador, ni la clave. retryable: puede arreglarse solo si se repite.
class PaymentError extends Error {
  constructor(provider, code, { status = null, retryable = false } = {}) {
    super(`${provider.toLowerCase()} request failed (${code})`);
    this.name = 'PaymentError';
    this.provider = provider;
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

module.exports = { PaymentError };
