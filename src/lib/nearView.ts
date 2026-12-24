/** Covers are read when their place comes near the screen. `seen` gets the positions in `elements` that have just come near, at least once
 *  (the first time, also when none is); all of them at once where nothing can tell. `root`: the page's own scroller, when it is not the window.
 *  Returns how to stop. */
export function whenNear(elements: readonly Element[], seen: (positions: number[]) => void, root: Element | null = null): () => void {
  if (typeof IntersectionObserver !== "function" || !elements.length) { seen(elements.map((_, at) => at)); return () => {}; }
  const observer = new IntersectionObserver((entries) => seen(entries.filter((entry) => entry.isIntersecting).map((entry) => elements.indexOf(entry.target))), { root, rootMargin: "400px 0px" });
  elements.forEach((element) => observer.observe(element));
  return () => observer.disconnect();
}
