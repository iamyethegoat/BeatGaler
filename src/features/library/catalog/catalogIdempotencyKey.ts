/** Default idempotency key of the catalog mutation clients: a UUID, or a time-random fallback where `crypto.randomUUID` is absent. */
export const defaultIdempotencyKey = (): string => (globalThis.crypto && "randomUUID" in globalThis.crypto ? globalThis.crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`);
