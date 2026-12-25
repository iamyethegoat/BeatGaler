'use strict';
// El fallo de una petición a un proveedor de pago (Stripe o PayPal): solo su código. Nunca el mensaje del proveedor, que puede citar datos
// del productor o del comprador, ni nada de la petición. retryable: repetir más tarde puede salir bien.
class PaymentError extends Error {
  constructor(provider, code, { status = null, retryable = false } = {}) {
    super(`${provider} request failed (${code})`);
    this.name = 'PaymentError';
    this.provider = provider;
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

module.exports = { PaymentError };
