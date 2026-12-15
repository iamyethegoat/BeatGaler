// Utilidades comunes de las pruebas del catálogo Web.

/** Deja correr `n` vueltas del bucle de eventos (macrotareas): promesas, temporizadores a 0 y eventos de los dobles. */
export const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

/** `n` bytes deterministas; `salt` distinto → contenido (y hash) distinto. */
export const bytesOf = (n: number, salt = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + salt * 7) & 0xff; return b; };
