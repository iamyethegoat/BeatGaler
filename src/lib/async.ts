// Ayudas asíncronas comunes: una sola definición de lo que antes se copiaba en cada módulo (esperas, cancelación, cachés acotadas).

/** Error de cancelación con la forma que esperan los llamadores (`name === "AbortError"`). */
export function abortError(message = "The operation was aborted."): Error {
  return Object.assign(new Error(message), { name: "AbortError" });
}

/** Espera `ms`. Con `signal`, una cancelación previa o durante la espera rechaza con `abortError()` y quita el temporizador. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Quita las entradas más antiguas (orden de inserción) hasta dejar como mucho `max`. */
export function trimOldest<K, V>(map: Map<K, V>, max: number): void {
  for (const key of map.keys()) { if (map.size <= max) return; map.delete(key); }
}
