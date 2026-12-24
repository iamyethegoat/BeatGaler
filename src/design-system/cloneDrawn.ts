/** A copy of a node with its pictures: a canvas (the cover of a beat without artwork) loses its drawing in `cloneNode`. */
export function cloneDrawn(node: HTMLElement): HTMLElement {
  const copy = node.cloneNode(true) as HTMLElement;
  const drawn = node.querySelectorAll("canvas");
  copy.querySelectorAll("canvas").forEach((canvas, at) => { if (drawn[at].width) canvas.getContext("2d")?.drawImage(drawn[at], 0, 0); });
  return copy;
}
