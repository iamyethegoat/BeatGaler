import { useId, useMemo } from "react";
import { rngFromSeed } from "../../lib/proceduralBeatBackground";

/** A soft light's fall, as a bell curve: no edge to see and no band where it ends. */
const FALL = [[0, 1], [.12, .95], [.25, .8], [.38, .59], [.5, .39], [.62, .22], [.74, .1], [.87, .03], [1, 0]] as const;
const VEILS = 9;

/** Long thin veils of light over a 100 × 100 square that covers the page, all flowing more or less one way: one after another across the flow, so the page has
 *  light everywhere and no single stain. The same `seed` always gives the same ones. */
function veilsOf(seed: string) {
  const rng = rngFromSeed(`aura:${seed}`), between = (min: number, max: number) => min + (max - min) * rng();
  const flow = between(18, 62) * (rng() < .5 ? -1 : 1), across = (flow + 90) * Math.PI / 180, first = Math.floor(rng() * 2);
  return Array.from({ length: VEILS }, (_, index) => {
    const step = (index - (VEILS - 1) / 2) * 13 + between(-4, 4), slide = between(-38, 38);
    return { x: 50 + Math.cos(across) * step + Math.sin(across) * slide, y: 50 + Math.sin(across) * step - Math.cos(across) * slide,
      long: between(55, 100), wide: between(14, 30), turn: flow + between(-13, 13), light: between(.35, .85), color: (index + first) % 2 };
  });
}

/** What is behind a public profile: the two colours of its picture as quiet lights, in a shape of its own (`seed`, its @). Gradients only:
 *  nothing is blurred, so there is no filter for a phone to cut, and nothing moves. */
export function ProfileAura({ colors, seed }: { colors: readonly string[]; seed: string }) {
  const id = `aura${useId().replace(/[^a-zA-Z0-9]/g, "")}-`;
  const veils = useMemo(() => veilsOf(seed), [seed]);
  if (!colors.length) return null;
  return <div className="bgp-aura" aria-hidden="true"><svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice">
    <defs>{veils.map((veil, index) => <radialGradient key={index} id={`${id}${index}`} gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1"
      gradientTransform={`translate(${veil.x} ${veil.y}) rotate(${veil.turn}) scale(${veil.long} ${veil.wide})`}>
      {FALL.map(([offset, opacity]) => <stop key={offset} offset={offset} stopColor={colors[veil.color] ?? colors[0]} stopOpacity={opacity * veil.light} />)}
    </radialGradient>)}</defs>
    {veils.map((_, index) => <rect key={index} width="100" height="100" fill={`url(#${id}${index})`} />)}
  </svg></div>;
}
