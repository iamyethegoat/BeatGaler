import { useEffect, useRef, type RefObject } from "react";

/** While `active`, a press outside all of `inside` calls `onOutside`. */
export function usePressOutside(active: boolean, inside: readonly RefObject<HTMLElement | null>[], onOutside: () => void): void {
  const latest = useRef({ inside, onOutside });
  latest.current = { inside, onOutside };
  useEffect(() => {
    if (!active) return;
    const press = (event: MouseEvent) => {
      const { inside: parts, onOutside: outside } = latest.current;
      if (!parts.some((part) => part.current?.contains(event.target as Node))) outside();
    };
    document.addEventListener("mousedown", press);
    return () => document.removeEventListener("mousedown", press);
  }, [active]);
}
