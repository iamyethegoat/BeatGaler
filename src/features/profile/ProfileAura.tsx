export function ProfileAura({ colors }: { colors: readonly string[] }) {
  return <div className="vx-aura" aria-hidden="true">{colors.slice(0, 2).map((color, index) =>
    <i key={index} style={{ background: color }} />)}
  </div>;
}
