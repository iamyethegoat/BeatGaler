import { useRef, useState } from "react";

type Actions = Record<string, ((...args: never[]) => unknown) | undefined>;

/** One object of fixed identity whose functions always run their latest version: memoized consumers (cards, a header) do not
 *  draw again because an action was rebuilt. Its keys are fixed on the first render (an action absent then stays absent). */
export function useStableActions<T extends Actions>(impl: T): T {
  const latest = useRef(impl);
  latest.current = impl;
  return useState(() => Object.fromEntries(Object.entries(impl).map(([key, run]) =>
    [key, run && ((...args: never[]) => (latest.current[key] as (...a: never[]) => unknown)(...args))])) as T)[0];
}
