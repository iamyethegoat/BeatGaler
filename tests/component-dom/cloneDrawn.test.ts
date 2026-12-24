import { expect, it, vi } from "vitest";
import { cloneDrawn } from "../../src/design-system/cloneDrawn";

it("the copy of a cover drawn on a canvas keeps its drawing (a beat without artwork was dragged as a black square)", () => {
  const drawImage = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) { return { drawImage: (from: unknown) => drawImage(this, from) } as never; });
  const card = document.createElement("div");
  card.innerHTML = '<canvas width="128" height="128"></canvas><canvas width="0"></canvas><b>Night Drive</b>';
  const copy = cloneDrawn(card);
  context.mockRestore();
  expect(copy.textContent).toBe("Night Drive");
  expect(drawImage.mock.calls).toEqual([[copy.querySelector("canvas"), card.querySelector("canvas")]]);
});
