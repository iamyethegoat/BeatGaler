// T08 / V03-C — Geometría pura (plan B §4): filas/columnas/top/rango/overscan/DOM máximo/ancla; coste independiente de N.
import { describe, expect, it } from "vitest";
import {
  assertGeometry, captureAnchor, estimateColumnsForViewportWidth, ordinalsOfRow, overscanRows, readColumnsFromTemplate,
  rowOf, rowPitch, rowTop, scrollTopForAnchor, visibleRowRange, type RowGeometry,
} from "../../src/features/library/catalog/catalogRowGeometry";

const G = (columns: number, rowHeight = 223, rowGap = 16, padTop = 34): RowGeometry => ({ columns, rowHeight, rowGap, padTop });

describe("catalogRowGeometry", () => {
  it("fila floor(i/C) y última fila parcial alineada para N = 0/1/239/240/241/100k/1M y C = 1..7", () => {
    for (const N of [0, 1, 239, 240, 241, 100_000, 1_000_000]) {
      for (let C = 1; C <= 7; C++) {
        const rows = Math.ceil(N / C);
        if (N > 0) {
          const last = N - 1;
          expect(rowOf(last, C)).toBe(rows - 1);
          const lastRow = ordinalsOfRow(rows - 1, C, N);
          expect(lastRow[0]).toBe((rows - 1) * C);
          expect(lastRow.length).toBe(N - (rows - 1) * C);
          expect(lastRow.length).toBeLessThanOrEqual(C);
          expect(ordinalsOfRow(0, C, N).length).toBe(Math.min(C, N));
        }
      }
    }
    expect(rowOf(240, 7)).toBe(34);
    expect(ordinalsOfRow(34, 7, 241)).toEqual([238, 239, 240]);
  });

  it("pitch, top relativo al originRow móvil, overscan min(8,max(2,ceil(ceil(V/P)/2)))", () => {
    const g = G(7);
    expect(rowPitch(g)).toBe(239);
    expect(rowTop(10, 10, g)).toBe(34);
    expect(rowTop(12, 10, g)).toBe(34 + 2 * 239);
    expect(overscanRows(800, 239)).toBe(2);   // ceil(800/239)=4 → 2
    expect(overscanRows(2000, 239)).toBe(5);  // 9 filas → 5
    expect(overscanRows(10_000, 239)).toBe(8); // tope 8
    expect(overscanRows(0, 239)).toBe(2);
    expect(() => assertGeometry(G(0))).toThrow(/STOP-LAYOUT/);
    expect(() => assertGeometry(G(3, NaN))).toThrow(/STOP-LAYOUT/);
  });

  it("rango de filas: viewport + overscan recortado al intervalo residente; mismo número de objetos para N = 1.000 y N = 1.000.000", () => {
    const g = G(5);
    const small = visibleRowRange({ scrollTop: 0, viewportHeight: 800, originRow: 0, geometry: g, firstResidentRow: 0, lastResidentRow: 200 - 1 });
    const huge = visibleRowRange({ scrollTop: 0, viewportHeight: 800, originRow: 0, geometry: g, firstResidentRow: 0, lastResidentRow: 200_000 - 1 });
    expect(small).toEqual(huge);
    expect(small.end - small.start).toBeLessThanOrEqual(Math.ceil(800 / 239) + 2 * 2 + 1);
    // scroll profundo con origen móvil: el rango cae dentro del residente [originRow, lastResidentRow]
    const deep = visibleRowRange({ scrollTop: 34 + 239 * 10, viewportHeight: 800, originRow: 1000, geometry: g, firstResidentRow: 1000, lastResidentRow: 1047 });
    expect(deep.start).toBeGreaterThanOrEqual(1000); expect(deep.end).toBeLessThanOrEqual(1048);
    expect(deep.start).toBe(1008); // fila visible 1010 − overscan 2
    const empty = visibleRowRange({ scrollTop: 0, viewportHeight: 800, originRow: 0, geometry: g, firstResidentRow: 0, lastResidentRow: -1 });
    expect(empty).toEqual({ start: 0, end: 0 });
  });

  it("ancla: captura la primera tarjeta visible y conserva su offset tras prepend/evict/resize/cambio de columnas (deriva 0 px en aritmética)", () => {
    const g = G(6);
    const ids = (i: number) => (i >= 600 && i < 1800 ? `w${i}` : null);
    const scrollTop = 34 + 239 * 120 + 100; // fila 120 visible parcialmente
    const anchor = captureAnchor({ scrollTop, originRow: 100, geometry: g, ordinalAt: ids, firstResidentOrdinal: 600, lastResidentOrdinal: 1799 });
    expect(anchor).toMatchObject({ ordinal: 220 * 6, beatId: "w1320", columns: 6 });
    expect(anchor!.viewportOffsetPx).toBe(-100);
    // prepend de 240 DTO (40 filas): el origen baja 40 filas → scrollTop sube exactamente 40 × P
    expect(scrollTopForAnchor(anchor!, 60, g) - scrollTop).toBe(40 * rowPitch(g));
    // evict por arriba de 240: origen sube 40 filas → scrollTop baja 40 × P
    expect(scrollTopForAnchor(anchor!, 140, g) - scrollTop).toBe(-40 * rowPitch(g));
    // cambio de columnas 6 → 4: mismo beat, misma posición relativa; nueva fila floor(1320/4)
    const g4 = G(4);
    const expected = rowTop(rowOf(1320, 4), 150, g4) - anchor!.viewportOffsetPx;
    expect(scrollTopForAnchor(anchor!, 150, g4)).toBe(expected);
    // foco de teclado activo manda sobre la primera visible
    expect(captureAnchor({ scrollTop, originRow: 100, geometry: g, ordinalAt: ids, firstResidentOrdinal: 600, lastResidentOrdinal: 1799, focusedOrdinal: 700 })!.ordinal).toBe(700);
    expect(captureAnchor({ scrollTop, originRow: 100, geometry: g, ordinalAt: () => null, firstResidentOrdinal: 600, lastResidentOrdinal: 1799 })).toBeNull();
  });

  it("columnas desde grid-template-columns resuelto (repeat o tracks), nunca duplicando breakpoints; fallback declarado solo si no es medible", () => {
    expect(readColumnsFromTemplate("repeat(7, minmax(0px, 150px))")).toBe(7);
    expect(readColumnsFromTemplate("150px 150px 150px 150px")).toBe(4);
    expect(readColumnsFromTemplate("minmax(0px, 150px) minmax(0px, 150px)")).toBe(2);
    expect(readColumnsFromTemplate("none")).toBeNull();
    expect(readColumnsFromTemplate("")).toBeNull();
    // Página = min(1326, ancho − 48), un número entero de portadas de 150 con 46 entre ellas: n columnas caben desde ancho = 196n + 2.
    expect([1920, 1440, 1374, 1373, 1178, 1177, 1100, 786, 785, 394, 393, 320].map(estimateColumnsForViewportWidth)).toEqual([7, 7, 7, 6, 6, 5, 5, 4, 3, 2, 1, 1]);
    for (let n = 1; n <= 7; n++) { expect(estimateColumnsForViewportWidth(196 * n + 2)).toBe(n); expect(estimateColumnsForViewportWidth(196 * n + 1)).toBe(Math.max(1, n - 1)); }
  });
});
