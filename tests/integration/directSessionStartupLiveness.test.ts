import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

// M10: el orden restore→start, el timeout de control y la invalidación tras inicializar el plano de datos
// ahora se prueban por comportamiento en tests/component-dom/webTransportSession.test.ts y
// webTransportWorkerClient.test.ts. Queda solo la parte de cloud-server (tanda de cloud-server de M10).
// Ola 1: el envoltorio de las rutas legacy /transport/session|operation/* (y su plazo propio) se retiró con ellas;
// la sesión Direct del catálogo pasa por transformSession, cuyos pasos de preparación siguen acotados.
describe("Direct session startup liveness", () => {
  it("bounds the formerly unbounded temporary-auth setup steps", () => {
    const boundary = source("cloud-server/productive-temp-auth-boundary.js");

    expect(boundary).toContain('timeout(loadMtcuteInternals(), "mtcute internals load")');
    expect(boundary).toContain('timeout(makeCrypto(m), "temporary auth crypto initialization")');
  });
});
